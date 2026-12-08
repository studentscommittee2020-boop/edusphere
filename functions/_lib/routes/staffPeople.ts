import type { Env, RouteHandler } from '../env';
import { assertSameSiteWrite, fail, handleError, HttpError, json, readJson } from '../http';
import { registerAttempt, requireCaller } from '../auth';
import { logActivity } from '../activity';
import { deviceFromRequest } from '../device';
import { accessCodeLookup, generateAccessCode, hashPassword, uuid } from '../crypto';
import { cleanString, intInRange, isUuid, normalizeEmail, oneOf } from '../validate';

type RouteCtx = Parameters<RouteHandler>[0];

const MAX_BATCH_ITEMS = 300;
const MAX_BATCH_BYTES = 512 * 1024;
const MAX_MAX_STUDENTS = 100000;
const MIN_PEPPER_LENGTH = 16;
const ACCESS_CODE_PATTERN = /^[\x21-\x7E]{10,72}$/;
const STUDENT_STATUSES = ['active', 'revoked'] as const;
const RATE_LIMIT_WINDOW_SECONDS = 3600;
const MUTATION_LIMIT_PER_HOUR = 600;
const BATCH_LIMIT_PER_HOUR = 60;
const COUNCIL_ADMIN_LIMIT_PER_HOUR = 60;
const LIST_LIMIT = 10000;

interface StudentRowDb {
  user_id: string;
  full_name: string;
  email: string;
  status: string;
  created_at: string;
  last_login_at: string | null;
  login_count: number;
}

interface AccessCodeListDb {
  id: string;
  label: string;
  active: number;
  expires_at: string | null;
  created_at: string;
  max_students: number | null;
  bound_email: string | null;
  students_used: number;
}

interface CreatedAccessCodeResponse {
  id: string;
  label: string;
  code: string;
  max_students: number | null;
  bound_email: string | null;
  email: string | null;
  expires_at: string | null;
}

type BatchCandidate = { index: number; name: string; email: string };
type IndexedBatchFailure = { index: number; email: string; error: string };

type InsertCodeResult =
  | { kind: 'created'; created: CreatedAccessCodeResponse }
  | { kind: 'conflict' }
  | { kind: 'duplicate_email' }
  | { kind: 'error' };

function nowIso(): string {
  return new Date().toISOString();
}

function isUniqueError(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes('unique');
}

function reportableEmail(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = value.trim().toLowerCase().replace(/[\u0000-\u001f\u007f]/g, '');
  return Array.from(cleaned).slice(0, 254).join('');
}

// Spreadsheet formula cells can begin with =, +, -, @, | or %. The
// invisible prefix characters are allowed here because cleanString
// trims some of them, but a value that starts with one of them after
// those characters is still treated as formula-leading so that a
// name/label copied into a CSV download can never become a formula.
const FORMULA_PREFIX_PATTERN = /^[\uFEFF\u200B-\u200D]*[=+\-@|%]/;

function hasFormulaPrefix(value: string): boolean {
  return FORMULA_PREFIX_PATTERN.test(value);
}

function formulaSafeCell(value: string): string {
  return hasFormulaPrefix(value) ? `'${value}` : value;
}

function isPredictableAccessCode(code: string): boolean {
  const upper = code.toUpperCase();
  if (Array.from(new Set(Array.from(upper))).length === 1) return true;
  const compact = upper.replace(/[^A-Z0-9]/g, '');
  if (compact.length < 8 || !/^\d+$/.test(compact)) return false;
  let ascending = true;
  let descending = true;
  for (let index = 1; index < compact.length; index += 1) {
    const previous = compact.charCodeAt(index - 1) - 48;
    const current = compact.charCodeAt(index) - 48;
    const diff = (((current - previous) % 10) + 10) % 10;
    if (diff !== 1) ascending = false;
    if (diff !== 9) descending = false;
    if (!ascending && !descending) break;
  }
  return ascending || descending;
}

async function overRateLimit(env: Env, key: string, limit: number): Promise<boolean> {
  return !(await registerAttempt(env, key, limit, RATE_LIMIT_WINDOW_SECONDS));
}

function pepperConfigured(env: Env): boolean {
  return typeof env.ACCESS_CODE_PEPPER === 'string' && env.ACCESS_CODE_PEPPER.trim().length >= MIN_PEPPER_LENGTH;
}

function parseExpiresAt(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') return fail(400, 'expires_at must be a valid date and time.');
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return fail(400, 'expires_at must be a valid date and time.');
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return fail(400, 'expires_at must be a valid date and time.');
  if (parsed <= Date.now()) return fail(400, 'expires_at must be in the future.');
  return new Date(parsed).toISOString();
}

function isActiveAndUnexpired(row: { active: unknown; expires_at: unknown }): boolean {
  const active = row.active === true || row.active === 1 || row.active === '1';
  if (!active) return false;
  if (row.expires_at === null || row.expires_at === undefined) return true;
  if (typeof row.expires_at !== 'string') return false;
  const parsed = Date.parse(row.expires_at);
  return !Number.isNaN(parsed) && parsed > Date.now();
}

async function logStaffAction(
  env: Env,
  req: Request,
  callerUserId: string,
  action: string,
  targetId?: string,
  extra?: Record<string, string | number | boolean | null>,
): Promise<void> {
  const detail: Record<string, string | number | boolean | null> = {
    action,
    ...(targetId !== undefined ? { target_id: targetId } : {}),
    ...extra,
  };
  try {
    await logActivity(env, [{ event: 'staff_action', user_id: callerUserId, detail, device: deviceFromRequest(req) }]);
  } catch {
    console.error('staff_people_activity_log_failed');
  }
}

// shortcut: users columns are fixed by migrations/0001_init.sql, re-add schema discovery only if the schema forks
async function lookupRole(env: Env, userId: string): Promise<{ role: string | null } | null> {
  try {
    const row = await env.DB.prepare('SELECT role FROM users WHERE id = ?').bind(userId).first<{ role: string | null }>();
    const role = row && typeof row.role === 'string' ? row.role.trim().toLowerCase() : '';
    return { role: role || null };
  } catch {
    console.error('staff_people_user_role_lookup_failed');
    return null;
  }
}

// Staff targets share one generic 403 so council cannot tell a council
// id from the hidden owner id. The role and the student-row existence
// are read in ONE query so the check is a single snapshot rather than
// two sequential reads with a window between them. Returns a response
// to send, or null to proceed.
async function studentTargetError(env: Env, userId: string, failureMessage: string): Promise<Response | null> {
  let row: { role: string | null; student_user_id: string | null } | null;
  try {
    row = await env.DB.prepare(
      `SELECT u.role AS role, s.user_id AS student_user_id
         FROM users u
         LEFT JOIN students s ON s.user_id = u.id
        WHERE u.id = ?`,
    )
      .bind(userId)
      .first<{ role: string | null; student_user_id: string | null }>();
  } catch {
    console.error('staff_people_student_target_lookup_failed');
    return json(500, { error: failureMessage });
  }
  if (!row) return json(404, { error: 'Student not found.' });
  const role = typeof row.role === 'string' ? row.role.trim().toLowerCase() : '';
  if (role === 'council' || role === 'owner') {
    return json(403, { error: 'You do not have permission to do that.' });
  }
  if (typeof row.student_user_id !== 'string' || row.student_user_id === '') {
    return json(404, { error: 'Student not found.' });
  }
  return null;
}

async function existingActiveBoundEmails(env: Env, emails: string[]): Promise<Set<string> | null> {
  const found = new Set<string>();
  try {
    for (let start = 0; start < emails.length; start += 100) {
      const chunk = emails.slice(start, start + 100);
      const placeholders = chunk.map(() => '?').join(', ');
      const result = await env.DB.prepare(
        `SELECT bound_email, active, expires_at FROM access_codes WHERE bound_email IN (${placeholders})`,
      )
        .bind(...chunk)
        .all<{ bound_email: unknown; active: unknown; expires_at: unknown }>();
      for (const row of result.results ?? []) {
        if (typeof row.bound_email === 'string' && isActiveAndUnexpired(row)) {
          found.add(row.bound_email.toLowerCase());
        }
      }
    }
  } catch {
    console.error('staff_people_bound_email_lookup_failed');
    return null;
  }
  return found;
}

async function insertAccessCode(
  env: Env,
  input: {
    label: string;
    plainCode: string;
    generated: boolean;
    maxStudents: number | null;
    boundEmail: string | null;
    expiresAt: string | null;
    createdBy: string;
  },
): Promise<InsertCodeResult> {
  const maxAttempts = input.generated ? 3 : 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const plainCode = attempt === 0 ? input.plainCode : generateAccessCode();
    try {
      const lookup = await accessCodeLookup(env, plainCode);
      const existing = await env.DB.prepare('SELECT id FROM access_codes WHERE code_lookup = ? LIMIT 1')
        .bind(lookup)
        .first<{ id: string }>();
      if (existing) {
        if (attempt < maxAttempts - 1) continue;
        return { kind: 'conflict' };
      }
      const id = uuid();
      const now = nowIso();
      let changes: number;
      try {
        if (input.boundEmail !== null) {
          // Atomic guard in the INSERT itself: the row is created only
          // when no active, unexpired code is already bound to this
          // email AND the email does not belong to a council/owner
          // account. Checking first and inserting second would let two
          // concurrent requests (single + batch, or batch + batch) both
          // pass the check and create duplicate personal codes, and
          // would let a council member mint a student credential bound
          // to a staff email. changes === 0 therefore means exactly
          // this guard refused the row; the caller reports it with the
          // same 409 as an ordinary duplicate so the two cases cannot
          // be told apart from the message.
          const result = await env.DB.prepare(
            `INSERT INTO access_codes
               (id, label, code_lookup, active, expires_at, max_students, bound_email, created_by, created_at)
             SELECT ?, ?, ?, 1, ?, ?, ?, ?, ?
              WHERE NOT EXISTS (
                      SELECT 1 FROM access_codes
                       WHERE bound_email = ?
                         AND active = 1
                         AND (expires_at IS NULL OR julianday(expires_at) > julianday(?))
                    )
                AND NOT EXISTS (
                      SELECT 1 FROM users
                       WHERE lower(email) = ?
                         AND role IN ('council', 'owner')
                    )`,
          )
            .bind(
              id,
              input.label,
              lookup,
              input.expiresAt,
              input.maxStudents,
              input.boundEmail,
              input.createdBy,
              now,
              input.boundEmail,
              now,
              input.boundEmail,
            )
            .run();
          changes = result.meta?.changes ?? 0;
        } else {
          await env.DB.prepare(
            `INSERT INTO access_codes
               (id, label, code_lookup, active, expires_at, max_students, bound_email, created_by, created_at)
             VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)`,
          )
            .bind(id, input.label, lookup, input.expiresAt, input.maxStudents, input.boundEmail, input.createdBy, now)
            .run();
          changes = 1;
        }
      } catch (error) {
        if (isUniqueError(error)) {
          if (attempt < maxAttempts - 1) continue;
          return { kind: 'conflict' };
        }
        console.error('staff_people_create_access_code_failed');
        return { kind: 'error' };
      }
      if (changes === 0) return { kind: 'duplicate_email' };
      return {
        kind: 'created',
        created: {
          id,
          label: input.label,
          code: plainCode,
          max_students: input.maxStudents,
          bound_email: input.boundEmail,
          email: input.boundEmail,
          expires_at: input.expiresAt,
        },
      };
    } catch {
      console.error('staff_people_access_code_lookup_failed');
      return { kind: 'error' };
    }
  }
  return { kind: 'conflict' };
}

async function handleListStudents(ctx: RouteCtx): Promise<Response> {
  const { env, req } = ctx;
  await requireCaller(env, req, ['council', 'owner']);
  let rows: StudentRowDb[];
  try {
    const result = await env.DB.prepare(
      `SELECT s.user_id, s.full_name, s.email, s.status, s.created_at, s.last_login_at, s.login_count
         FROM students s
         JOIN users u ON u.id = s.user_id
        WHERE u.role = 'student'
        ORDER BY s.created_at DESC, s.user_id ASC
        LIMIT ?`,
    )
      .bind(LIST_LIMIT)
      .all<StudentRowDb>();
    rows = result.results ?? [];
  } catch {
    console.error('staff_people_list_students_failed');
    return json(500, { error: 'Could not load students. Try again.' });
  }
  return json(
    200,
    rows.map((row) => ({
      user_id: row.user_id,
      full_name: formulaSafeCell(row.full_name),
      email: formulaSafeCell(row.email),
      status: row.status === 'revoked' ? 'revoked' : 'active',
      created_at: row.created_at,
      last_login_at: row.last_login_at ?? null,
      login_count: Number.isFinite(Number(row.login_count)) ? Number(row.login_count) : 0,
    })),
  );
}

async function handleSetStudentStatus(ctx: RouteCtx, userIdRaw: string): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);
  if (!isUuid(userIdRaw)) return json(400, { error: 'A valid student user id is required.' });
  const userId = userIdRaw;

  const body = await readJson(req);
  const status = oneOf(body['status'], STUDENT_STATUSES);
  if (!status) return json(400, { error: 'status must be active or revoked.' });

  if (await overRateLimit(env, `staffpeople:set-student-status:${caller.userId}`, MUTATION_LIMIT_PER_HOUR)) {
    return json(429, { error: 'Too many attempts. Try again later.' });
  }

  const blocked = await studentTargetError(env, userId, 'Could not update that student. Try again.');
  if (blocked) return blocked;

  const statements = [
    env.DB.prepare('UPDATE students SET status = ? WHERE user_id = ?').bind(status, userId),
  ];
  if (status === 'revoked') {
    // The EXISTS guard makes the session revocation depend on this
    // user actually being a (now revoked) student row, so a target
    // that stopped being a student between the check above and this
    // batch cannot lose its sessions through this endpoint.
    statements.push(
      env.DB.prepare(
        `UPDATE sessions SET revoked_at = ?
          WHERE user_id = ? AND revoked_at IS NULL
            AND EXISTS (SELECT 1 FROM students WHERE user_id = ? AND status = 'revoked')`,
      ).bind(nowIso(), userId, userId),
    );
  }
  try {
    await env.DB.batch(statements);
  } catch {
    console.error('staff_people_set_student_status_failed');
    return json(500, { error: 'Could not update that student. Try again.' });
  }

  await logStaffAction(env, req, caller.userId, 'set_student_status', userId, { status });
  return json(200, { ok: true });
}

async function handleResetDevices(ctx: RouteCtx, userIdRaw: string): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);
  if (!isUuid(userIdRaw)) return json(400, { error: 'A valid student user id is required.' });
  const userId = userIdRaw;

  if (await overRateLimit(env, `staffpeople:reset-devices:${caller.userId}`, MUTATION_LIMIT_PER_HOUR)) {
    return json(429, { error: 'Too many attempts. Try again later.' });
  }

  const blocked = await studentTargetError(env, userId, "Could not reset that student's devices. Try again.");
  if (blocked) return blocked;

  let deleted: number;
  try {
    const result = await env.DB.prepare('DELETE FROM user_devices WHERE user_id = ?').bind(userId).run();
    deleted = result.meta?.changes ?? 0;
  } catch {
    console.error('staff_people_reset_devices_failed');
    return json(500, { error: "Could not reset that student's devices. Try again." });
  }

  await logStaffAction(env, req, caller.userId, 'reset_user_devices', userId);
  return json(200, { deleted });
}

async function handleListCodes(ctx: RouteCtx): Promise<Response> {
  const { env, req } = ctx;
  await requireCaller(env, req, ['council', 'owner']);
  let rows: AccessCodeListDb[];
  try {
    const result = await env.DB.prepare(
      `SELECT ac.id, ac.label, ac.active, ac.expires_at, ac.created_at,
              ac.max_students, ac.bound_email,
              COUNT(s.user_id) AS students_used
         FROM access_codes ac
         LEFT JOIN students s ON s.access_code_id = ac.id
        GROUP BY ac.id
        ORDER BY ac.created_at DESC, ac.id ASC
        LIMIT ?`,
    )
      .bind(LIST_LIMIT)
      .all<AccessCodeListDb>();
    rows = result.results ?? [];
  } catch {
    console.error('staff_people_list_codes_failed');
    return json(500, { error: 'Could not load access codes. Try again.' });
  }
  return json(
    200,
    rows.map((row) => ({
      id: row.id,
      label: formulaSafeCell(row.label),
      active: Number(row.active) === 1,
      expires_at: row.expires_at ?? null,
      created_at: row.created_at,
      max_students: row.max_students ?? null,
      bound_email: row.bound_email === null ? null : formulaSafeCell(row.bound_email),
      students_used: Number.isFinite(Number(row.students_used)) ? Number(row.students_used) : 0,
    })),
  );
}

async function handleCreateCode(ctx: RouteCtx): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);
  const body = await readJson(req);

  const labelRaw: unknown = body['label'];
  if (typeof labelRaw !== 'string') return json(400, { error: 'A label is required.' });
  const cleanedLabel = cleanString(labelRaw, 1, 120);
  if (!cleanedLabel) return json(400, { error: 'Label must be between 1 and 120 characters.' });
  if (hasFormulaPrefix(cleanedLabel)) return json(400, { error: 'Label contains unsupported characters.' });
  const label = cleanedLabel;

  let boundEmail: string | null = null;
  const emailRaw: unknown = body['email'] ?? body['bound_email'];
  if (emailRaw !== undefined && emailRaw !== null) {
    const normalized = normalizeEmail(emailRaw);
    if (!normalized || hasFormulaPrefix(normalized)) return json(400, { error: 'A valid email is required.' });
    boundEmail = normalized;
  }

  let maxStudents: number | null;
  const maxRaw: unknown = body['max_students'];
  if (maxRaw === undefined) {
    maxStudents = boundEmail ? 1 : null;
  } else if (maxRaw === null) {
    maxStudents = null;
  } else {
    maxStudents = intInRange(maxRaw, 1, MAX_MAX_STUDENTS);
    if (maxStudents === null) {
      return json(400, { error: 'max_students must be a positive whole number or null.' });
    }
  }

  const expiresAt = parseExpiresAt(body['expires_at']);

  let plainCode: string;
  let generated = false;
  const codeRaw: unknown = body['code'];
  if (codeRaw === undefined || codeRaw === null) {
    plainCode = generateAccessCode();
    generated = true;
  } else {
    if (typeof codeRaw !== 'string') return json(400, { error: 'Access code must be text.' });
    const supplied = codeRaw.trim();
    if (!ACCESS_CODE_PATTERN.test(supplied)) {
      return json(400, { error: 'Access code must be 10 to 72 printable characters.' });
    }
    if (isPredictableAccessCode(supplied)) {
      return json(400, { error: 'Access code is too predictable. Choose a less predictable code.' });
    }
    plainCode = supplied;
  }

  if (!pepperConfigured(env)) {
    console.error('staff_people_access_code_pepper_missing');
    return json(500, { error: 'Could not create that access code. Try again.' });
  }

  if (await overRateLimit(env, `staffpeople:create-code:${caller.userId}`, MUTATION_LIMIT_PER_HOUR)) {
    return json(429, { error: 'Too many attempts. Try again later.' });
  }

  // The duplicate/staff guard lives inside insertAccessCode as one
  // atomic INSERT ... SELECT, and it applies whenever an email is
  // bound, including max_students = null: a bound group code must not
  // become a way around the one-active-code-per-email rule.
  const result = await insertAccessCode(env, {
    label,
    plainCode,
    generated,
    maxStudents,
    boundEmail,
    expiresAt,
    createdBy: caller.userId,
  });
  if (result.kind === 'conflict') return json(409, { error: 'That access code is already in use.' });
  if (result.kind === 'duplicate_email') return json(409, { error: 'An access code for that email already exists.' });
  if (result.kind === 'error') return json(500, { error: 'Could not create that access code. Try again.' });

  await logStaffAction(env, req, caller.userId, 'create_access_code', result.created.id);
  return json(200, result.created);
}

async function handleCreateCodesBatch(ctx: RouteCtx): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);
  const body = await readJson(req, MAX_BATCH_BYTES);

  const itemsRaw: unknown = body['items'];
  if (!Array.isArray(itemsRaw)) return json(400, { error: 'items must be an array.' });
  const items: readonly unknown[] = itemsRaw;
  if (items.length < 1 || items.length > MAX_BATCH_ITEMS) {
    return json(400, { error: 'items must contain between 1 and 300 entries.' });
  }

  const expiresAt = parseExpiresAt(body['expires_at']);

  if (!pepperConfigured(env)) {
    console.error('staff_people_access_code_pepper_missing');
    return json(500, { error: 'Could not create those access codes. Try again.' });
  }

  if (await overRateLimit(env, `staffpeople:create-codes-batch:${caller.userId}`, BATCH_LIMIT_PER_HOUR)) {
    return json(429, { error: 'Too many attempts. Try again later.' });
  }

  const candidates: BatchCandidate[] = [];
  const failedIndexed: IndexedBatchFailure[] = [];
  const seenEmails = new Set<string>();

  for (let index = 0; index < items.length; index += 1) {
    const item: unknown = items[index];
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      failedIndexed.push({ index, email: '', error: 'Each item must have a name and email.' });
      continue;
    }
    const record = item as Record<string, unknown>;

    const emailRaw: unknown = record['email'] ?? record['bound_email'];
    const normalizedEmail = normalizeEmail(emailRaw);
    if (!normalizedEmail || hasFormulaPrefix(normalizedEmail)) {
      failedIndexed.push({ index, email: reportableEmail(emailRaw), error: 'A valid email is required.' });
      continue;
    }
    const email = normalizedEmail;
    if (seenEmails.has(email)) {
      failedIndexed.push({ index, email, error: 'Duplicate email in this batch.' });
      continue;
    }
    seenEmails.add(email);

    const nameRaw: unknown = record['name'] ?? record['full_name'] ?? record['label'];
    if (typeof nameRaw !== 'string') {
      failedIndexed.push({ index, email, error: 'A name is required.' });
      continue;
    }
    const cleanedName = cleanString(nameRaw, 1, 120);
    if (!cleanedName) {
      failedIndexed.push({ index, email, error: 'Name must be between 1 and 120 characters.' });
      continue;
    }
    if (hasFormulaPrefix(cleanedName)) {
      failedIndexed.push({ index, email, error: 'Name contains unsupported characters.' });
      continue;
    }
    candidates.push({ index, name: cleanedName, email });
  }

  const existingBound = await existingActiveBoundEmails(
    env,
    candidates.map((candidate) => candidate.email),
  );
  if (existingBound === null) {
    return json(500, { error: 'Could not create those access codes. Try again.' });
  }

  const toCreate: BatchCandidate[] = [];
  for (const candidate of candidates) {
    if (existingBound.has(candidate.email)) {
      failedIndexed.push({
        index: candidate.index,
        email: candidate.email,
        error: 'An access code for that email already exists.',
      });
    } else {
      toCreate.push(candidate);
    }
  }

  const created: CreatedAccessCodeResponse[] = [];
  for (const candidate of toCreate) {
    const result = await insertAccessCode(env, {
      label: candidate.name,
      plainCode: generateAccessCode(),
      generated: true,
      maxStudents: 1,
      boundEmail: candidate.email,
      expiresAt,
      createdBy: caller.userId,
    });
    if (result.kind === 'created') {
      created.push(result.created);
    } else {
      failedIndexed.push({
        index: candidate.index,
        email: candidate.email,
        error:
          result.kind === 'conflict'
            ? 'That access code is already in use.'
            : result.kind === 'duplicate_email'
              ? 'An access code for that email already exists.'
              : 'Could not create that access code.',
      });
    }
  }

  failedIndexed.sort((a, b) => a.index - b.index);
  const failed = failedIndexed.map((entry) => ({ email: formulaSafeCell(entry.email), error: entry.error }));

  await logStaffAction(env, req, caller.userId, 'create_access_codes_batch', undefined, {
    created: created.length,
    failed: failed.length,
  });
  return json(200, { created, failed });
}

async function handleSetCodeActive(ctx: RouteCtx, codeIdRaw: string): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);
  if (!isUuid(codeIdRaw)) return json(400, { error: 'A valid access code id is required.' });
  const codeId = codeIdRaw;

  const body = await readJson(req);
  const activeRaw: unknown = body['active'];
  if (typeof activeRaw !== 'boolean') return json(400, { error: 'active must be true or false.' });

  if (await overRateLimit(env, `staffpeople:set-code-active:${caller.userId}`, MUTATION_LIMIT_PER_HOUR)) {
    return json(429, { error: 'Too many attempts. Try again later.' });
  }

  let changes: number;
  try {
    const result = await env.DB.prepare('UPDATE access_codes SET active = ? WHERE id = ?')
      .bind(activeRaw ? 1 : 0, codeId)
      .run();
    changes = result.meta?.changes ?? 0;
  } catch {
    console.error('staff_people_set_access_code_active_failed');
    return json(500, { error: 'Could not update that access code. Try again.' });
  }
  if (changes === 0) return json(404, { error: 'Access code not found.' });

  await logStaffAction(env, req, caller.userId, 'set_access_code_active', codeId);
  return json(200, { ok: true });
}

async function handleListCouncil(ctx: RouteCtx): Promise<Response> {
  const { env, req } = ctx;
  await requireCaller(env, req, ['council', 'owner']);
  let rows: { user_id: string; email: string; created_at: string }[];
  try {
    const result = await env.DB.prepare(
      `SELECT id AS user_id, email, created_at
         FROM users
        WHERE role = 'council' AND disabled_at IS NULL
        ORDER BY created_at ASC, id ASC
        LIMIT ?`,
    )
      .bind(LIST_LIMIT)
      .all<{ user_id: string; email: string; created_at: string }>();
    rows = result.results ?? [];
  } catch {
    console.error('staff_people_list_council_failed');
    return json(500, { error: 'Could not list council accounts. Try again.' });
  }
  const council = rows
    .filter((row) => typeof row.user_id === 'string' && typeof row.email === 'string' && row.email !== '')
    .map((row) => ({
      user_id: row.user_id,
      email: formulaSafeCell(row.email),
      created_at: typeof row.created_at === 'string' ? row.created_at : '',
    }));
  return json(200, { council });
}

async function handleCreateCouncil(ctx: RouteCtx): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['owner']);
  assertSameSiteWrite(req);
  const body = await readJson(req);

  const email = normalizeEmail(body['email']);
  if (!email || hasFormulaPrefix(email)) return json(400, { error: 'A valid email is required.' });

  const passwordRaw: unknown = body['password'];
  if (typeof passwordRaw !== 'string' || passwordRaw.length < 12 || passwordRaw.length > 256) {
    return json(400, { error: 'Password must be between 12 and 256 characters.' });
  }
  const password = passwordRaw;

  let fullName: string | undefined;
  const fullNameRaw: unknown = body['full_name'];
  if (fullNameRaw !== undefined && fullNameRaw !== null) {
    if (typeof fullNameRaw !== 'string') return json(400, { error: 'full_name must be text.' });
    const cleaned = cleanString(fullNameRaw, 1, 80);
    if (!cleaned) return json(400, { error: 'full_name must be between 1 and 80 characters.' });
    if (hasFormulaPrefix(cleaned)) return json(400, { error: 'full_name contains unsupported characters.' });
    fullName = cleaned;
  }

  if (await overRateLimit(env, `staffpeople:create-council:${caller.userId}`, COUNCIL_ADMIN_LIMIT_PER_HOUR)) {
    return json(429, { error: 'Too many attempts. Try again later.' });
  }

  try {
    const existingUser = await env.DB.prepare(
      'SELECT id FROM users WHERE lower(email) = ? LIMIT 1',
    )
      .bind(email)
      .first<{ id: string }>();
    if (existingUser) return json(409, { error: 'An account with that email already exists.' });
    const existingStudent = await env.DB.prepare(
      'SELECT user_id FROM students WHERE lower(email) = ? LIMIT 1',
    )
      .bind(email)
      .first<{ user_id: string }>();
    if (existingStudent) return json(409, { error: 'An account with that email already exists.' });
  } catch {
    console.error('staff_people_create_council_lookup_failed');
    return json(500, { error: 'Could not create that council account. Try again.' });
  }

  let passwordHash: string;
  try {
    passwordHash = await hashPassword(password);
  } catch {
    console.error('staff_people_create_council_hash_failed');
    return json(500, { error: 'Could not create that council account. Try again.' });
  }

  const userId = uuid();
  // users.full_name is NOT NULL with no default (migrations/0001_init.sql):
  // fall back to the local part of the email when no name was supplied,
  // unless that local part would itself be a spreadsheet formula.
  const emailLocalPart = email.split('@')[0] ?? '';
  const fallbackName = emailLocalPart && !hasFormulaPrefix(emailLocalPart) ? emailLocalPart : 'Council';
  const insertName = fullName ?? fallbackName;
  try {
    await env.DB.prepare(
      `INSERT INTO users (id, email, full_name, password_hash, role, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(userId, email, insertName, passwordHash, 'council', nowIso())
      .run();
  } catch (error) {
    if (isUniqueError(error)) {
      return json(409, { error: 'An account with that email already exists.' });
    }
    console.error('staff_people_create_council_failed');
    return json(500, { error: 'Could not create that council account. Try again.' });
  }

  // A personal student code may already have been issued for this
  // email before the account existed. Once the email is a staff
  // account that code must stop working as a student credential, so
  // deactivate every active code bound to it. Failure here does not
  // undo the account creation (the users-row sign-in path refuses
  // code logins for staff regardless), so it is logged, not fatal.
  try {
    await env.DB.prepare('UPDATE access_codes SET active = 0 WHERE bound_email = ? AND active = 1')
      .bind(email)
      .run();
  } catch {
    console.error('staff_people_create_council_deactivate_code_failed');
  }

  await logStaffAction(env, req, caller.userId, 'create_council', userId);
  return json(200, { user_id: userId });
}

async function handleRemoveCouncil(ctx: RouteCtx, userIdRaw: string): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['owner']);
  assertSameSiteWrite(req);
  if (!isUuid(userIdRaw)) return json(400, { error: 'A valid council user id is required.' });
  const userId = userIdRaw;

  if (await overRateLimit(env, `staffpeople:remove-council:${caller.userId}`, COUNCIL_ADMIN_LIMIT_PER_HOUR)) {
    return json(429, { error: 'Too many attempts. Try again later.' });
  }

  // requireCaller(['owner']) already refused every council caller, so
  // the owner branch below cannot leak the hidden owner to council.
  const target = await lookupRole(env, userId);
  if (!target) return json(500, { error: 'Could not remove that council account. Try again.' });
  if (target.role === 'owner') return json(403, { error: 'Only council accounts can be removed.' });
  if (target.role !== 'council') return json(404, { error: 'Council account not found.' });

  // One atomic batch instead of sequential, individually swallowed
  // cleanups: either the whole removal happens or none of it does, so
  // a failed cleanup can no longer leave sessions revoked while the
  // account still exists (or provenance nulled while the delete then
  // fails). Every cleanup statement repeats the role = 'council'
  // condition, so a target whose role changed after the lookup above
  // loses nothing; the final DELETE carries the same condition.
  let changes: number;
  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE sessions SET revoked_at = ?
          WHERE user_id = ? AND revoked_at IS NULL
            AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'council')`,
      ).bind(nowIso(), userId, userId),
      env.DB.prepare(
        `DELETE FROM delivery_grants
          WHERE user_id = ?
            AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'council')`,
      ).bind(userId, userId),
      env.DB.prepare(
        `UPDATE documents SET uploaded_by = NULL
          WHERE uploaded_by = ?
            AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'council')`,
      ).bind(userId, userId),
      env.DB.prepare(
        `UPDATE access_codes SET created_by = NULL
          WHERE created_by = ?
            AND EXISTS (SELECT 1 FROM users WHERE id = ? AND role = 'council')`,
      ).bind(userId, userId),
      env.DB.prepare("DELETE FROM users WHERE id = ? AND role = 'council'").bind(userId),
    ]);
    changes = results[results.length - 1]?.meta?.changes ?? 0;
  } catch {
    console.error('staff_people_remove_council_failed');
    return json(500, { error: 'Could not remove that council account. Try again.' });
  }
  if (changes === 0) return json(404, { error: 'Council account not found.' });

  await logStaffAction(env, req, caller.userId, 'remove_council', userId);
  return json(200, { ok: true });
}

export const handle: RouteHandler = async (ctx) => {
  try {
    const { req, segments } = ctx;

    if (segments[0] === 'staff' && segments[1] === 'students' && segments.length === 2) {
      if (req.method !== 'GET') return json(405, { error: 'Method not allowed.' });
      return await handleListStudents(ctx);
    }
    if (segments[0] === 'staff' && segments[1] === 'students' && segments.length === 4 && segments[3] === 'status') {
      if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
      return await handleSetStudentStatus(ctx, segments[2] ?? '');
    }
    if (
      segments[0] === 'staff' &&
      segments[1] === 'students' &&
      segments.length === 4 &&
      segments[3] === 'reset-devices'
    ) {
      if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
      return await handleResetDevices(ctx, segments[2] ?? '');
    }
    if (segments[0] === 'staff' && segments[1] === 'codes' && segments.length === 2) {
      if (req.method === 'GET') return await handleListCodes(ctx);
      if (req.method === 'POST') return await handleCreateCode(ctx);
      return json(405, { error: 'Method not allowed.' });
    }
    if (segments[0] === 'staff' && segments[1] === 'codes' && segments.length === 3 && segments[2] === 'batch') {
      if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
      return await handleCreateCodesBatch(ctx);
    }
    if (segments[0] === 'staff' && segments[1] === 'codes' && segments.length === 4 && segments[3] === 'active') {
      if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
      return await handleSetCodeActive(ctx, segments[2] ?? '');
    }
    if (segments[0] === 'staff' && segments[1] === 'council' && segments.length === 2) {
      if (req.method !== 'GET') return json(405, { error: 'Method not allowed.' });
      return await handleListCouncil(ctx);
    }
    if (segments[0] === 'owner' && segments[1] === 'council' && segments.length === 2) {
      if (req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
      return await handleCreateCouncil(ctx);
    }
    if (segments[0] === 'owner' && segments[1] === 'council' && segments.length === 3) {
      if (req.method !== 'DELETE') return json(405, { error: 'Method not allowed.' });
      return await handleRemoveCouncil(ctx, segments[2] ?? '');
    }

    return null;
  } catch (error) {
    if (!(error instanceof HttpError)) console.error('staff_people_unhandled');
    return handleError(error);
  }
};
