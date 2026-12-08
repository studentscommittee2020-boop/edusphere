/**
 * Staff reissue operations (contract v5.11): resend a student's access
 * code, regenerate a personal access code, and reset a council
 * password from the owner account.
 *
 * Plain codes and the generated council password are returned exactly
 * once in the JSON response (Cache-Control: no-store via json()) and
 * are never stored in plain text, never logged, and never written to
 * activity detail. Sessions are not revoked by a code resend or
 * regenerate: getCaller re-derives access from the linked code row on
 * every request, and the replacement lookup is swapped in atomically
 * with DB.batch, so the student is never left without a valid code.
 * A council password reset revokes every session of that member in
 * the same batch that stores the new PBKDF2 hash.
 *
 * Concurrency discipline: every in-place code swap is a compare-and-swap
 * on the lookup (plus active flag and expiry read earlier), so two
 * concurrent resend/regenerate calls cannot both issue live codes --
 * the loser gets 409 and the staff member retries sequentially. A new
 * personal code is inserted only while the student row still points at
 * the code observed at read time and is still active; if that guard
 * fails in the batch, no orphan live code is left behind.
 */

import type { Env, RouteHandler } from '../env';
import { assertSameSiteWrite, fail, handleError, HttpError, json, readJson } from '../http';
import { registerAttempt, requireCaller } from '../auth';
import { logActivity } from '../activity';
import { deviceFromRequest } from '../device';
import { accessCodeLookup, generateAccessCode, hashPassword, randomBytes, uuid } from '../crypto';
import { isUuid } from '../validate';

type RouteCtx = Parameters<RouteHandler>[0];

const RATE_LIMIT_PER_HOUR = 30;
const RATE_LIMIT_WINDOW_SECONDS = 3600;
const MIN_PEPPER_LENGTH = 16;
const MAX_CODE_GENERATION_ATTEMPTS = 3;

interface StudentForResend {
  user_id: string;
  full_name: string;
  email: string;
  status: string;
  access_code_id: string | null;
}

interface AccessCodeRowDb {
  id: string;
  label: string;
  code_lookup: string;
  active: number;
  expires_at: string | null;
  max_students: number | null;
  bound_email: string | null;
}

interface CouncilUserRow {
  id: string;
  email: string;
  role: string;
  disabled_at: string | null;
}

interface ParsedExpiresAt {
  provided: boolean;
  value: string | null;
}

interface GeneratedCodeCandidate {
  plainCode: string;
  lookup: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function isUniqueError(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes('unique');
}

function pepperConfigured(env: Env): boolean {
  return (
    typeof env.ACCESS_CODE_PEPPER === 'string' &&
    env.ACCESS_CODE_PEPPER.trim().length >= MIN_PEPPER_LENGTH
  );
}

/** Normalizes a D1 integer-ish value (0/1, true/false, '0'/'1') to an integer or null. */
function integerOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'boolean' ? (value ? 1 : 0) : Number(value);
  return Number.isInteger(n) ? n : null;
}

function isActiveFlag(value: unknown): boolean {
  return integerOrNull(value) === 1 || value === 'true' || value === 'TRUE';
}

/**
 * Expiry preserved across an in-place reissue: a still-future expiry is
 * kept verbatim; an expiry that is already past (or unparsable) would
 * make the freshly issued code dead on arrival, so it clears to null
 * unless the caller supplied an explicit new future expiry.
 */
function effectivePreservedExpiry(currentExpiresAt: string | null): string | null {
  if (currentExpiresAt === null) return null;
  const parsed = Date.parse(currentExpiresAt);
  if (Number.isNaN(parsed) || parsed <= Date.now()) return null;
  return currentExpiresAt;
}

/**
 * Reads meta.changes from a DB.batch result at `index`. Returns null
 * when the result carries no usable change count (defensive; real D1
 * always reports it), in which case callers keep the previous
 * assume-success behaviour rather than failing honest requests.
 */
function batchChanges(results: unknown, index: number): number | null {
  if (!Array.isArray(results)) return null;
  const result: unknown = results[index];
  if (typeof result !== 'object' || result === null) return null;
  const meta: unknown = (result as { meta?: unknown }).meta;
  if (typeof meta !== 'object' || meta === null) return null;
  const changes: unknown = (meta as { changes?: unknown }).changes;
  return typeof changes === 'number' && Number.isFinite(changes) ? changes : null;
}

/**
 * Parses the optional expires_at field. `provided` distinguishes an
 * absent field (keep the current expiry on an in-place replacement)
 * from an explicit null (clear the expiry) and from a validated date
 * string (set that expiry).
 */
function parseExpiresAt(body: Record<string, unknown>): ParsedExpiresAt {
  if (!Object.prototype.hasOwnProperty.call(body, 'expires_at')) {
    return { provided: false, value: null };
  }
  const raw: unknown = body['expires_at'];
  if (raw === null) {
    return { provided: true, value: null };
  }
  if (typeof raw !== 'string') return fail(400, 'expires_at must be a valid date and time.');
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) {
    return fail(400, 'expires_at must be a valid date and time.');
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return fail(400, 'expires_at must be a valid date and time.');
  if (parsed <= Date.now()) return fail(400, 'expires_at must be in the future.');
  return { provided: true, value: new Date(parsed).toISOString() };
}

/**
 * Reads an optional JSON body. A bodyless request (no content-length,
 * or no readable stream with empty text) is treated as an empty object
 * so the optional fields simply stay unset; a present body goes
 * through the shared bounded reader.
 */
async function readOptionalJson(req: Request): Promise<Record<string, unknown>> {
  const declared = req.headers.get('content-length')?.trim() ?? '';
  if (/^\d+$/.test(declared) && Number(declared) === 0) return {};
  if (!req.body) {
    let text = '';
    try {
      text = await req.text();
    } catch {
      return {};
    }
    if (!text.trim()) return {};
    if (new TextEncoder().encode(text).length > 32768) {
      return fail(413, 'Payload too large.', 'payload_too_large');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return fail(400, 'Invalid request.', 'invalid_request');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return fail(400, 'Invalid request.', 'invalid_request');
    }
    return parsed as Record<string, unknown>;
  }
  return readJson(req);
}

async function logStaffAction(
  env: Env,
  req: Request,
  callerUserId: string,
  action: string,
  targetId: string,
): Promise<void> {
  const detail: Record<string, string | number | boolean | null> = {
    action,
    target_id: targetId,
  };
  try {
    await logActivity(env, [
      {
        event: 'staff_action',
        user_id: callerUserId,
        detail,
        device: deviceFromRequest(req),
      },
    ]);
  } catch {
    console.error('staff_reissue_activity_log_failed');
  }
}

/**
 * Generates a fresh plain code whose keyed lookup is not already in
 * use and (for in-place replacement) differs from the lookup being
 * replaced, so the old string stops working. Returns null when the
 * pepper is unusable or the database lookup fails; the caller maps
 * that to a generic 500.
 */
async function generateUniqueCode(
  env: Env,
  excludeLookup: string | null,
): Promise<GeneratedCodeCandidate | null> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const plainCode = generateAccessCode();
    let lookup: string;
    try {
      lookup = await accessCodeLookup(env, plainCode);
    } catch {
      return null;
    }
    if (excludeLookup !== null && lookup === excludeLookup) {
      continue;
    }
    let existing: { id: string } | null;
    try {
      existing = await env.DB.prepare(
        'SELECT id FROM access_codes WHERE code_lookup = ? LIMIT 1',
      )
        .bind(lookup)
        .first<{ id: string }>();
    } catch {
      return null;
    }
    if (existing) {
      continue;
    }
    return { plainCode, lookup };
  }
  return null;
}

function labelFromFullName(fullName: string, email: string): string {
  const cleaned = fullName
    .trim()
    .replace(/[\u0000-\u001f\u007f-\u009f\u180e\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, '')
    .trim();
  const source = cleaned || email.split('@')[0] || 'Student';
  return Array.from(source).slice(0, 120).join('');
}

/** Unbiased index in [0, limitExclusive) via rejection sampling on CSPRNG bytes. */
function randomIndexBelow(limitExclusive: number): number {
  if (!Number.isInteger(limitExclusive) || limitExclusive < 1 || limitExclusive > 256) {
    throw new RangeError('randomIndexBelow limit is out of range');
  }
  const acceptLimit = Math.floor(256 / limitExclusive) * limitExclusive;
  while (true) {
    for (const byte of randomBytes(32)) {
      if (byte < acceptLimit) {
        return byte % limitExclusive;
      }
    }
  }
}

/**
 * 16-character reset password from the unambiguous alphabet (letters
 * and digits, no look-alikes: no 0/O, 1/I/L) using CSPRNG rejection
 * sampling, with at least one letter and at least one digit enforced.
 */
function generateResetPassword(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const letters = 'ABCDEFGHJKMNPQRSTUVWXYZ';
  const digits = '23456789';
  const rejectionLimit = Math.floor(256 / alphabet.length) * alphabet.length;
  const build = (): string => {
    let out = '';
    while (out.length < 16) {
      const bytes = randomBytes(32);
      for (const byte of bytes) {
        if (byte >= rejectionLimit) {
          continue;
        }
        out += alphabet[byte % alphabet.length];
        if (out.length >= 16) {
          break;
        }
      }
    }
    return out;
  };
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = build();
    if (/[A-Z]/.test(candidate) && /[2-9]/.test(candidate)) {
      return candidate;
    }
  }
  // Astronomically unlikely fallback: patch two positions with
  // rejection-sampled letter/digit (no modulo bias).
  const patched = Array.from(build());
  patched[0] = letters[randomIndexBelow(letters.length)] ?? 'A';
  patched[1] = digits[randomIndexBelow(digits.length)] ?? '2';
  return patched.join('');
}

async function handleResendCode(ctx: RouteCtx, userIdRaw: string): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);
  if (!isUuid(userIdRaw)) return json(400, { error: 'A valid student user id is required.' });
  const userId = userIdRaw;

  const body = await readOptionalJson(req);
  const expires = parseExpiresAt(body);

  const allowed = await registerAttempt(
    env,
    `reissue:resend:${caller.userId}`,
    RATE_LIMIT_PER_HOUR,
    RATE_LIMIT_WINDOW_SECONDS,
  );
  if (!allowed) return json(429, { error: 'Too many attempts. Try again later.' });

  if (!pepperConfigured(env)) {
    console.error('staff_reissue_access_code_pepper_missing');
    return json(500, { error: 'Could not resend that access code. Try again.' });
  }

  let student: StudentForResend | null;
  try {
    student = await env.DB.prepare(
      'SELECT user_id, full_name, email, status, access_code_id FROM students WHERE user_id = ?',
    )
      .bind(userId)
      .first<StudentForResend>();
  } catch {
    console.error('staff_reissue_student_lookup_failed');
    return json(500, { error: 'Could not resend that access code. Try again.' });
  }
  if (!student) return json(404, { error: 'Student not found.' });

  // A students row is a student account only when its user row exists
  // and is a student (fail closed on an orphaned/import-desynced row;
  // a council or owner id must never resolve here).
  try {
    const userRow = await env.DB.prepare('SELECT role FROM users WHERE id = ?')
      .bind(userId)
      .first<{ role: string }>();
    const roleValue =
      userRow !== null && typeof userRow.role === 'string'
        ? userRow.role.trim().toLowerCase()
        : '';
    if (!userRow || roleValue !== 'student') {
      return json(404, { error: 'Student not found.' });
    }
  } catch {
    console.error('staff_reissue_student_role_lookup_failed');
    return json(500, { error: 'Could not resend that access code. Try again.' });
  }

  if (student.status === 'revoked') {
    return json(409, { error: 'Restore this student first.' });
  }
  if (student.status !== 'active') {
    console.error('staff_reissue_student_status_unexpected');
    return json(500, { error: 'Could not resend that access code. Try again.' });
  }

  const studentEmail = student.email.trim().toLowerCase();

  let currentCode: AccessCodeRowDb | null = null;
  if (student.access_code_id) {
    try {
      currentCode = await env.DB.prepare(
        `SELECT id, label, code_lookup, active, expires_at, max_students, bound_email
           FROM access_codes WHERE id = ?`,
      )
        .bind(student.access_code_id)
        .first<AccessCodeRowDb>();
    } catch {
      console.error('staff_reissue_current_code_lookup_failed');
      return json(500, { error: 'Could not resend that access code. Try again.' });
    }
  }

  const isPersonalForStudent =
    currentCode !== null &&
    integerOrNull(currentCode.max_students) === 1 &&
    (currentCode.bound_email === null ||
      currentCode.bound_email.trim().toLowerCase() === studentEmail);

  if (currentCode && isPersonalForStudent) {
    const current = currentCode;
    const observedLookup = current.code_lookup;
    const observedActive = isActiveFlag(current.active) ? 1 : 0;
    const expiresAt: string | null = expires.provided
      ? expires.value
      : effectivePreservedExpiry(current.expires_at);
    let issuedPlainCode: string | null = null;
    let succeeded = false;
    let conflict = false;
    for (let attempt = 0; attempt < MAX_CODE_GENERATION_ATTEMPTS && !succeeded; attempt += 1) {
      const candidate = await generateUniqueCode(env, observedLookup);
      if (!candidate) break;
      try {
        const results = await env.DB.batch([
          env.DB.prepare(
            'UPDATE access_codes SET code_lookup = ?, expires_at = ?, active = 1 ' +
              'WHERE id = ? AND code_lookup = ? AND active = ? AND expires_at IS ?',
          ).bind(
            candidate.lookup,
            expiresAt,
            current.id,
            observedLookup,
            observedActive,
            current.expires_at,
          ),
        ]);
        if (batchChanges(results, 0) === 0) {
          // The code changed (resend/regenerate/deactivate) between the
          // read and this write; do not overwrite a concurrent issuance.
          conflict = true;
          break;
        }
        issuedPlainCode = candidate.plainCode;
        succeeded = true;
      } catch (error) {
        if (isUniqueError(error)) continue;
        console.error('staff_reissue_resend_code_failed');
        return json(500, { error: 'Could not resend that access code. Try again.' });
      }
    }
    if (conflict) {
      return json(409, { error: 'That access code changed. Try again.' });
    }
    if (!succeeded || issuedPlainCode === null) {
      console.error('staff_reissue_resend_code_failed');
      return json(500, { error: 'Could not resend that access code. Try again.' });
    }
    await logStaffAction(env, req, caller.userId, 'resend_code', userId);
    return json(200, {
      id: current.id,
      label: current.label,
      code: issuedPlainCode,
      max_students: 1,
      bound_email: current.bound_email,
      email: studentEmail,
      expires_at: expiresAt,
    });
  }

  const label = labelFromFullName(student.full_name, studentEmail);
  const expiresAt: string | null = expires.provided ? expires.value : null;
  const newCodeId = uuid();
  let issuedPlainCode: string | null = null;
  let succeeded = false;
  let conflict = false;
  for (let attempt = 0; attempt < MAX_CODE_GENERATION_ATTEMPTS && !succeeded; attempt += 1) {
    const candidate = await generateUniqueCode(env, null);
    if (!candidate) break;
    try {
      const results = await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO access_codes
             (id, label, code_lookup, active, expires_at, max_students, bound_email, created_by, created_at)
           SELECT ?, ?, ?, 1, ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM students
             WHERE user_id = ? AND status = 'active' AND access_code_id IS ?
           )`,
        ).bind(
          newCodeId,
          label,
          candidate.lookup,
          expiresAt,
          1,
          studentEmail,
          caller.userId,
          nowIso(),
          userId,
          student.access_code_id,
        ),
        env.DB.prepare(
          "UPDATE students SET access_code_id = ? WHERE user_id = ? AND status = 'active' AND access_code_id IS ?",
        ).bind(newCodeId, userId, student.access_code_id),
      ]);
      const insertChanges = batchChanges(results, 0);
      const updateChanges = batchChanges(results, 1);
      if (insertChanges === 0 || updateChanges === 0) {
        // The student was revoked, deleted or rebound between the read
        // and this batch. Never leave an orphan live personal code
        // bound to the email behind.
        if (insertChanges !== 0) {
          try {
            await env.DB.prepare(
              'DELETE FROM access_codes WHERE id = ? AND NOT EXISTS (SELECT 1 FROM students WHERE access_code_id = ?)',
            )
              .bind(newCodeId, newCodeId)
              .run();
          } catch {
            console.error('staff_reissue_resend_cleanup_failed');
          }
        }
        conflict = true;
        break;
      }
      issuedPlainCode = candidate.plainCode;
      succeeded = true;
    } catch (error) {
      if (isUniqueError(error)) continue;
      console.error('staff_reissue_resend_code_failed');
      return json(500, { error: 'Could not resend that access code. Try again.' });
    }
  }
  if (conflict) {
    return json(409, { error: 'That student changed. Try again.' });
  }
  if (!succeeded || issuedPlainCode === null) {
    console.error('staff_reissue_resend_code_failed');
    return json(500, { error: 'Could not resend that access code. Try again.' });
  }
  await logStaffAction(env, req, caller.userId, 'resend_code', userId);
  return json(200, {
    id: newCodeId,
    label,
    code: issuedPlainCode,
    max_students: 1,
    bound_email: studentEmail,
    email: studentEmail,
    expires_at: expiresAt,
  });
}

async function handleRegenerateCode(ctx: RouteCtx, codeIdRaw: string): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);
  if (!isUuid(codeIdRaw)) return json(400, { error: 'A valid access code id is required.' });
  const codeId = codeIdRaw;

  const body = await readOptionalJson(req);
  const expires = parseExpiresAt(body);

  let reactivate = false;
  const reactivateRaw: unknown = body['reactivate'];
  if (reactivateRaw !== undefined && reactivateRaw !== null) {
    if (typeof reactivateRaw !== 'boolean') {
      return json(400, { error: 'reactivate must be true or false.' });
    }
    reactivate = reactivateRaw;
  }

  const allowed = await registerAttempt(
    env,
    `reissue:regenerate:${caller.userId}`,
    RATE_LIMIT_PER_HOUR,
    RATE_LIMIT_WINDOW_SECONDS,
  );
  if (!allowed) return json(429, { error: 'Too many attempts. Try again later.' });

  if (!pepperConfigured(env)) {
    console.error('staff_reissue_access_code_pepper_missing');
    return json(500, { error: 'Could not regenerate that access code. Try again.' });
  }

  let current: AccessCodeRowDb | null;
  try {
    current = await env.DB.prepare(
      `SELECT id, label, code_lookup, active, expires_at, max_students, bound_email
         FROM access_codes WHERE id = ?`,
    )
      .bind(codeId)
      .first<AccessCodeRowDb>();
  } catch {
    console.error('staff_reissue_regenerate_lookup_failed');
    return json(500, { error: 'Could not regenerate that access code. Try again.' });
  }
  if (!current) return json(404, { error: 'Access code not found.' });
  if (integerOrNull(current.max_students) !== 1) {
    return json(409, {
      error: 'Group codes cannot be regenerated. Create a personal code instead.',
    });
  }

  const observedActive = isActiveFlag(current.active) ? 1 : 0;
  const expiresAt: string | null = expires.provided
    ? expires.value
    : effectivePreservedExpiry(current.expires_at);
  const active = reactivate ? 1 : observedActive;
  let issuedPlainCode: string | null = null;
  let succeeded = false;
  let conflict = false;
  for (let attempt = 0; attempt < MAX_CODE_GENERATION_ATTEMPTS && !succeeded; attempt += 1) {
    const candidate = await generateUniqueCode(env, current.code_lookup);
    if (!candidate) break;
    try {
      const results = await env.DB.batch([
        env.DB.prepare(
          'UPDATE access_codes SET code_lookup = ?, expires_at = ?, active = ? ' +
            'WHERE id = ? AND code_lookup = ? AND active = ? AND expires_at IS ?',
        ).bind(
          candidate.lookup,
          expiresAt,
          active,
          current.id,
          current.code_lookup,
          observedActive,
          current.expires_at,
        ),
      ]);
      if (batchChanges(results, 0) === 0) {
        conflict = true;
        break;
      }
      issuedPlainCode = candidate.plainCode;
      succeeded = true;
    } catch (error) {
      if (isUniqueError(error)) continue;
      console.error('staff_reissue_regenerate_code_failed');
      return json(500, { error: 'Could not regenerate that access code. Try again.' });
    }
  }
  if (conflict) {
    return json(409, { error: 'That access code changed. Try again.' });
  }
  if (!succeeded || issuedPlainCode === null) {
    console.error('staff_reissue_regenerate_code_failed');
    return json(500, { error: 'Could not regenerate that access code. Try again.' });
  }

  await logStaffAction(env, req, caller.userId, 'regenerate_code', codeId);
  return json(200, {
    id: current.id,
    label: current.label,
    code: issuedPlainCode,
    max_students: 1,
    bound_email: current.bound_email,
    email: current.bound_email,
    expires_at: expiresAt,
  });
}

async function handleResetCouncilPassword(
  ctx: RouteCtx,
  userIdRaw: string,
): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['owner']);
  assertSameSiteWrite(req);
  if (!isUuid(userIdRaw)) return json(400, { error: 'A valid council user id is required.' });
  const userId = userIdRaw;

  const allowed = await registerAttempt(
    env,
    `reissue:reset-password:${caller.userId}`,
    RATE_LIMIT_PER_HOUR,
    RATE_LIMIT_WINDOW_SECONDS,
  );
  if (!allowed) return json(429, { error: 'Too many attempts. Try again later.' });

  let target: CouncilUserRow | null;
  try {
    target = await env.DB.prepare(
      'SELECT id, email, role, disabled_at FROM users WHERE id = ?',
    )
      .bind(userId)
      .first<CouncilUserRow>();
  } catch {
    console.error('staff_reissue_reset_password_lookup_failed');
    return json(500, { error: 'Could not reset that password. Try again.' });
  }
  if (
    !target ||
    target.role !== 'council' ||
    (target.disabled_at !== null && target.disabled_at.trim() !== '')
  ) {
    return json(404, { error: 'Council account not found.' });
  }

  const password = generateResetPassword();
  let passwordHash: string;
  try {
    passwordHash = await hashPassword(password);
  } catch {
    console.error('staff_reissue_reset_password_hash_failed');
    return json(500, { error: 'Could not reset that password. Try again.' });
  }

  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        "UPDATE users SET password_hash = ? WHERE id = ? AND role = 'council' " +
          "AND (disabled_at IS NULL OR trim(disabled_at) = '')",
      ).bind(passwordHash, userId),
      env.DB.prepare(
        "UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL " +
          "AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'council' " +
          "AND (disabled_at IS NULL OR trim(disabled_at) = ''))",
      ).bind(nowIso(), userId, userId),
    ]);
    if (batchChanges(results, 0) === 0) {
      // Deleted, disabled or role-changed between the lookup and the
      // batch: never hand back a password that was not stored.
      return json(404, { error: 'Council account not found.' });
    }
  } catch {
    console.error('staff_reissue_reset_password_failed');
    return json(500, { error: 'Could not reset that password. Try again.' });
  }

  await logStaffAction(env, req, caller.userId, 'reset_council_password', userId);
  return json(200, { email: target.email, password });
}

export const handle: RouteHandler = async (ctx) => {
  try {
    const { req, segments } = ctx;

    if (
      segments[0] === 'staff' &&
      segments[1] === 'students' &&
      segments.length === 4 &&
      segments[3] === 'resend-code'
    ) {
      if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
      return await handleResendCode(ctx, segments[2] ?? '');
    }
    if (
      segments[0] === 'staff' &&
      segments[1] === 'codes' &&
      segments.length === 4 &&
      segments[3] === 'regenerate'
    ) {
      if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
      return await handleRegenerateCode(ctx, segments[2] ?? '');
    }
    if (
      segments[0] === 'owner' &&
      segments[1] === 'council' &&
      segments.length === 4 &&
      segments[3] === 'reset-password'
    ) {
      if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
      return await handleResetCouncilPassword(ctx, segments[2] ?? '');
    }

    return null;
  } catch (error) {
    if (!(error instanceof HttpError)) console.error('staff_reissue_unhandled');
    return handleError(error);
  }
};
