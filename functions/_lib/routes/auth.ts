// POST /api/auth/signin, POST /api/auth/signout, GET /api/me.
//
// Sign-in order: parse -> Turnstile (when configured) -> read-only
// rate-limit prechecks -> ledger inserts for the two attempts keys
// -> staff password check OR student access-code check -> name/status
// rechecks -> atomic student-row bind -> device policy -> mint
// session -> re-derive access -> record login. Every credential
// failure is the same generic 401 (including a missing name for a
// non-staff email, so staff emails cannot be enumerated); the only
// exception is the explicit 403 device_limit after valid credentials
// on a 6th device. Staff emails never take the student path, a stored
// student name is never overwritten by a login, and the access code
// is verified before the name gate so a missing name cannot be used
// as a timing oracle. A group code is refused (generic 401, logged
// as superseded_code) when the email already holds a different
// active personal code, so a re-issued student cannot fall back to
// the shared code. No password, code or token is ever logged.
//
// Cost hardening: body size and shape are validated before the first
// D1 call. All three rate limits are read before the first ledger
// insert, so a 429 response performs no D1 write at all: no ledger
// row and no activity row. The attempts ledger keeps only the
// ip|email key (10/hour) and the ip key (30/hour). Per-email
// protection for a distributed attack comes from one indexed count
// of recent login_failed activity rows (20/hour), read before
// credential verification. login_failed activity rows are written
// only for a known user and only for the first three attempts from
// an (ip, email) pair in the hour.

import type { Caller, Env, Role, RouteHandler } from '../env';
import { HttpError, assertSameSiteWrite, clientIp, handleError, json, readJson } from '../http';
import { accessCodeLookup, canonicalizeAccessCode, uuid, verifyPassword } from '../crypto';
import { cleanString, normalizeEmail } from '../validate';
import {
  clearSessionCookie, createSession, destroySession, getCaller, purgeOldAttempts,
  readSessionCookie, registerAttempt, sessionCookie,
} from '../auth';
import { deviceFromRequest, devicePolicy, recordLoginDevice, type DeviceFacts } from '../device';
import { logActivity, type ActivityRow } from '../activity';

type RouteContext = Parameters<RouteHandler>[0];

const GENERIC_AUTH_ERROR =
  'We could not sign you in. Check your email, your full name (students only) and your password or access code. If you pasted it, remove any extra spaces.';
const RATE_LIMIT_ERROR = 'Too many attempts. Wait about an hour, or ask the council to check your details.';

/** A successful sign-in must not eat the lockout budget: remove the ledger rows this attempt just added. */
async function refundAttempts(env: Env, keys: string[]): Promise<void> {
  for (const key of keys) {
    try {
      await env.DB.prepare(
        'DELETE FROM login_attempts WHERE id = (SELECT id FROM login_attempts WHERE key = ? ORDER BY id DESC LIMIT 1)',
      ).bind(key).run();
    } catch {
      console.error('auth_signin_refund_failed');
    }
  }
}

const ZERO_WIDTH_CHARS = new RegExp(
  '[' + [0x200B, 0x200C, 0x200D, 0x2060, 0xFEFF].map((c) => String.fromCodePoint(c)).join('') + ']', 'g',
);

/** Passwords as typed on other keyboards or pasted from notes: same text, different bytes. */
export function passwordVariants(secret: string): string[] {
  const base = secret.replace(ZERO_WIDTH_CHARS, '').trim();
  const out: string[] = [];
  for (const c of [base, base.normalize('NFC'), base.normalize('NFD')]) {
    if (c.length > 0 && c !== secret && !out.includes(c)) out.push(c);
  }
  return out;
}
const GENERIC_FAILURE_ERROR = 'Could not process login. Try again.';
const DEVICE_LIMIT_ERROR =
  'This account is used on too many devices. Contact support to reset your devices.';

const MAX_BODY_BYTES = 8 * 1024;
const MAX_SECRET_LENGTH = 128;
const RATE_WINDOW_SECONDS = 60 * 60;
const IP_EMAIL_ATTEMPT_LIMIT = 10;
// One campus network can send ~1,800 students through one address in the same hour, each with a typo or two.
// Only failures count (successes are refunded), so this is just a flood guard far above any real crowd.
const IP_ATTEMPT_LIMIT = 5000;
const EMAIL_FAILURE_LIMIT = 20;
const LOGIN_FAILED_LOG_LIMIT_PER_IP_EMAIL = 3;
const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TURNSTILE_TIMEOUT_MS = 5000;
// Well-formed pbkdf2$100000$... value used only to spend the same CPU
// time on dummy verification as a real staff password check, so the
// response time of a failure does not reveal whether the email is a
// staff account (CWE-208). It can never verify: the stored hash is
// all zero bytes.
const DUMMY_PASSWORD_HASH = `pbkdf2$100000$${'A'.repeat(22)}==$${'A'.repeat(43)}=`;

type UserDbRow = {
  id: string;
  email: string;
  full_name: string | null;
  password_hash: string | null;
  role: string | null;
  disabled_at: string | null;
};
type StudentDbRow = {
  user_id: string;
  full_name: string;
  email: string;
  access_code_id: string | null;
  status: string;
};
type AccessCodeDbRow = {
  id: string;
  max_students: number | null;
  bound_email: string | null;
};
type ExistingEvaluation =
  | { state: 'ok'; storedFullName: string; student: StudentDbRow }
  | { state: 'revoked' | 'mismatch' | 'unprovisioned' | 'staff' | 'missing' | 'error' };
type FailureReason = 'rejected' | 'rate_limited' | 'bot_check' | 'superseded_code';
type FailedLogContext = {
  ipEmailAttemptsBefore: number | null;
  ipForRateLimit: string | null;
  userLookupCompleted: boolean;
};

const nowIso = (): string => new Date().toISOString();
function throwGeneric401(): never {
  throw new HttpError(401, GENERIC_AUTH_ERROR);
}
function throwGeneric500(): never {
  throw new HttpError(500, GENERIC_FAILURE_ERROR);
}
const normalizeName = (name: string): string =>
  name.trim().replace(/\s+/g, ' ').normalize('NFC').toLowerCase();

const isDisabledUser = (user: UserDbRow): boolean =>
  typeof user.disabled_at === 'string' && user.disabled_at.trim() !== '';

/** Iterations when the stored value is a strong pbkdf2 hash, else null. */
function strongPbkdf2Iterations(stored: string): number | null {
  const match = /^pbkdf2\$(\d+)\$[A-Za-z0-9+/]+={0,2}\$[A-Za-z0-9+/]+={0,2}$/.exec(stored);
  if (!match) return null;
  const iterations = Number(match[1] ?? '');
  if (!Number.isSafeInteger(iterations) || iterations < 100000 || iterations > 100000) return null;
  return iterations;
}

function safeDeviceFacts(req: Request, client: unknown): DeviceFacts {
  try { return deviceFromRequest(req, client); } catch {
    return {
      device_id: null, ip: null, country: null, city: null, user_agent: null,
      browser: null, os: null, device_type: 'unknown', screen: null,
      language: null, timezone: null, session_id: null,
    };
  }
}

function changesOf(result: D1Result): number {
  const changes = result.meta?.changes;
  return typeof changes === 'number' && Number.isFinite(changes) ? changes : 0;
}

function requestHostname(req: Request): string | null {
  try {
    const hostname = new URL(req.url).hostname;
    return hostname ? hostname : null;
  } catch {
    return null;
  }
}

const USER_COLUMNS = 'id, email, full_name, password_hash, role, disabled_at';
const LEGACY_USER_COLUMNS = 'id, email, full_name, password_hash, role';

async function findUserByEmail(env: Env, email: string): Promise<UserDbRow | null> {
  try {
    return await env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE lower(email) = ? LIMIT 1`)
      .bind(email).first<UserDbRow>();
  } catch {
    // Tolerate older/minimal schemas without disabled_at.
    return env.DB.prepare(`SELECT ${LEGACY_USER_COLUMNS} FROM users WHERE lower(email) = ? LIMIT 1`)
      .bind(email).first<UserDbRow>();
  }
}

async function findUserById(env: Env, userId: string): Promise<UserDbRow | null> {
  try {
    return await env.DB.prepare(`SELECT ${USER_COLUMNS} FROM users WHERE id = ? LIMIT 1`)
      .bind(userId).first<UserDbRow>();
  } catch {
    return env.DB.prepare(`SELECT ${LEGACY_USER_COLUMNS} FROM users WHERE id = ? LIMIT 1`)
      .bind(userId).first<UserDbRow>();
  }
}

async function findStudentByUserId(env: Env, userId: string): Promise<StudentDbRow | null> {
  return env.DB.prepare(
    'SELECT user_id, full_name, email, access_code_id, status FROM students WHERE user_id = ? LIMIT 1',
  ).bind(userId).first<StudentDbRow>();
}

/**
 * Full account re-derivation for a known user id, used before and
 * after every write so a concurrent revocation, role change or
 * rename between checks fails closed.
 */
async function evaluateExistingAccount(
  env: Env, userId: string, submittedFullName: string,
): Promise<ExistingEvaluation> {
  const user = await findUserById(env, userId);
  if (user === null) return { state: 'missing' };
  if (user.role === 'owner' || user.role === 'council') return { state: 'staff' };
  if (user.role !== 'student') return { state: 'error' };
  if (isDisabledUser(user)) return { state: 'revoked' };
  const student = await findStudentByUserId(env, userId);
  if (student === null) return { state: 'unprovisioned' };
  if (student.status !== 'active') return { state: 'revoked' };
  if (normalizeName(student.full_name) !== normalizeName(submittedFullName)) return { state: 'mismatch' };
  return { state: 'ok', storedFullName: student.full_name, student };
}

/**
 * Recovery gate for a student user row with no students row: a name
 * stored on the user row must match; a nameless row may be claimed
 * by its first student sign-in, exactly like a brand-new email.
 */
function assertProvisionable(user: UserDbRow, submittedFullName: string): void {
  const stored = user.full_name?.trim() ?? '';
  if (stored && normalizeName(stored) !== normalizeName(submittedFullName)) throwGeneric401();
}

/** evaluateExistingAccount mapped onto the sign-in gates (shared by existing and raced users). */
async function evaluateForSignin(
  env: Env, user: UserDbRow, submittedFullName: string,
): Promise<{ studentRowExists: boolean; existingStudentName: string | null }> {
  const evaluation = await evaluateExistingAccount(env, user.id, submittedFullName);
  if (evaluation.state === 'error') throwGeneric500();
  if (evaluation.state === 'ok') return { studentRowExists: true, existingStudentName: evaluation.storedFullName };
  if (evaluation.state === 'unprovisioned') {
    assertProvisionable(user, submittedFullName);
    return { studentRowExists: false, existingStudentName: null };
  }
  return throwGeneric401(); // staff (role appeared after lookup), revoked, mismatch
}

/**
 * Email binding and student allowance for a verified code: bound_email
 * mismatch denies; a group code (max_students null) always allows; an
 * already-bound student always allows; otherwise the code must still
 * have room. Denial is indistinguishable from a wrong code (generic
 * 401); the bind itself is re-enforced by the guarded write below.
 */
async function assertCodeAllows(
  env: Env, code: AccessCodeDbRow, existingUserId: string | null, email: string,
): Promise<void> {
  const boundEmail = code.bound_email?.trim().toLowerCase() ?? '';
  if (boundEmail && boundEmail !== email) throwGeneric401();
  if (code.max_students === null) return;
  if (existingUserId) {
    const student = await findStudentByUserId(env, existingUserId);
    if (student !== null && student.access_code_id === code.id) return;
  }
  const countRow = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM students WHERE access_code_id = ?',
  ).bind(code.id).first<{ n: number }>();
  const count = countRow?.n;
  if (typeof count !== 'number' || !Number.isFinite(count) || !Number.isInteger(count) ||
      count < 0 || count >= code.max_students) {
    throwGeneric401();
  }
}

/** True when the linked code is still active/unexpired; null on DB failure (fail closed). */
async function isStudentAccessActive(env: Env, userId: string): Promise<boolean | null> {
  try {
    const row = await env.DB.prepare(
      'SELECT s.user_id AS user_id FROM students s JOIN access_codes ac ON ac.id = s.access_code_id ' +
        "WHERE s.user_id = ? AND s.status = 'active' AND ac.active = 1 " +
        'AND (ac.expires_at IS NULL OR ac.expires_at > ?) LIMIT 1',
    ).bind(userId, nowIso()).first<{ user_id: string }>();
    return row !== null;
  } catch {
    console.error('auth_signin_access_active_failed');
    return null;
  }
}

function countValue(row: { n: number } | null): number {
  const n = row?.n;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.trunc(n) : 0;
}

/** Indexed count of ledger rows for one key inside the window. Read only. */
async function countLoginAttempts(env: Env, key: string, cutoffIso: string): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM login_attempts WHERE key = ? AND attempted_at > ?',
  ).bind(key, cutoffIso).first<{ n: number }>();
  return countValue(row);
}

/**
 * Indexed count of recent login_failed activity rows for one email.
 * This is the per-email protection that replaces the former bare
 * email attempts key: a distributed attack on one account is capped
 * once 20 failures are logged in the hour, across all source IPs.
 */
async function countRecentLoginFailed(env: Env, email: string, cutoffIso: string): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM activity_events WHERE email = ? AND event = \'login_failed\' AND "at" > ?',
  ).bind(email, cutoffIso).first<{ n: number }>();
  return countValue(row);
}

/** Same count narrowed to one source IP; used only for pre-ledger bot_check failures. */
async function countRecentLoginFailedForIp(
  env: Env, email: string, ip: string, cutoffIso: string,
): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM activity_events WHERE email = ? AND event = \'login_failed\' AND ip = ? AND "at" > ?',
  ).bind(email, ip, cutoffIso).first<{ n: number }>();
  return countValue(row);
}

/** Cheap count-only check used to bound outbound Turnstile calls per IP. */
async function ipRateBucketExhausted(env: Env, ipKey: string): Promise<boolean> {
  try {
    const cutoffIso = new Date(Date.now() - RATE_WINDOW_SECONDS * 1000).toISOString();
    return (await countLoginAttempts(env, ipKey, cutoffIso)) >= IP_ATTEMPT_LIMIT;
  } catch {
    return false;
  }
}

async function destroyBestEffort(env: Env, rawSessionId: string): Promise<void> {
  try { await destroySession(env, rawSessionId); } catch { console.error('auth_signin_session_destroy_failed'); }
}

async function deleteUserBestEffort(env: Env, userId: string): Promise<void> {
  try {
    // Never cascade-delete a students row a concurrent request just
    // provisioned for this same user.
    const student = await env.DB.prepare('SELECT user_id FROM students WHERE user_id = ? LIMIT 1')
      .bind(userId).first<{ user_id: string }>();
    if (student !== null) return;
    await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(userId).run();
  } catch { console.error('auth_signin_cleanup_user_failed'); }
}

const tryRecordLogin = (env: Env, userId: string, role: Role, device: DeviceFacts) =>
  recordLoginDevice(env, userId, role, device).catch(() => console.error('auth_signin_record_failed'));

async function tryTouchStudentLogin(env: Env, userId: string): Promise<void> {
  try {
    await env.DB.prepare(
      'UPDATE students SET last_login_at = ?, login_count = login_count + 1 WHERE user_id = ?',
    ).bind(nowIso(), userId).run();
  } catch { console.error('auth_signin_touch_failed'); }
}

/**
 * Turnstile verification. Fails closed on missing token, network
 * error, timeout, non-2xx, malformed payload or success !== true.
 * When Cloudflare reports a hostname and it does not match this
 * request's host, the token was minted for a different site and is
 * rejected. The secret and token are never logged.
 */
async function verifyTurnstileToken(
  token: string, remoteIp: string | null, secret: string, expectedHostname: string | null = null,
): Promise<boolean> {
  if (!token) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TURNSTILE_TIMEOUT_MS);
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (remoteIp) body.set('remoteip', remoteIp);
    const response = await fetch(TURNSTILE_VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body, signal: controller.signal,
    });
    if (!response.ok) { console.error('auth_signin_turnstile_failed'); return false; }
    const payload: unknown = await response.json().catch(() => null);
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload) ||
        (payload as { success?: unknown }).success !== true) {
      console.error('auth_signin_turnstile_failed');
      return false;
    }
    const hostname = (payload as { hostname?: unknown }).hostname;
    if (expectedHostname && typeof hostname === 'string' && hostname !== '' && hostname !== expectedHostname) {
      console.error('auth_signin_turnstile_failed');
      return false;
    }
    return true;
  } catch {
    console.error('auth_signin_turnstile_failed');
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Logs one device_limit violation; never throws, never changes the response. */
async function tryLogDeviceLimitViolation(
  env: Env, email: string, device: DeviceFacts, userId: string, devices: number, severity: 1 | 2,
): Promise<void> {
  const row: ActivityRow = {
    user_id: userId, email, event: 'violation', severity,
    detail: { kind: 'device_limit', devices_30d: devices }, device,
  };
  try { await logActivity(env, [row]); } catch { console.error('auth_signin_device_limit_log_failed'); }
}

/**
 * Writes one login_failed activity row, subject to two cost bounds:
 * the email must belong to a user that exists (an unknown email is
 * already bounded by the attempts ledger, so it never earns an
 * activity row), and at most three rows are written per (ip, email)
 * pair per hour. The ledger count read before this attempt is
 * reused for the cap, so the normal failure path needs no extra
 * query. A pre-ledger failure such as bot_check has no such count;
 * there the already-logged rows for the same email and device IP
 * are counted instead, falling back to the ledger count when the
 * device carried no IP. Never throws.
 */
async function logFailedLogin(
  env: Env, email: string, device: DeviceFacts, knownUserId: string | null,
  reason: FailureReason, context: FailedLogContext,
): Promise<void> {
  let userIdToLog = knownUserId;
  if (!userIdToLog) {
    // The main sign-in lookup already proved this email unknown and
    // no user was created by this request, so skip the write and
    // the redundant lookup too.
    if (context.userLookupCompleted) return;
    try { userIdToLog = (await findUserByEmail(env, email))?.id ?? null; }
    catch { console.error('auth_signin_failed_log_lookup_failed'); }
    if (!userIdToLog) return;
  }
  if (context.ipEmailAttemptsBefore !== null) {
    if (context.ipEmailAttemptsBefore >= LOGIN_FAILED_LOG_LIMIT_PER_IP_EMAIL) return;
  } else {
    const cutoffIso = new Date(Date.now() - RATE_WINDOW_SECONDS * 1000).toISOString();
    try {
      if (device.ip) {
        const logged = await countRecentLoginFailedForIp(env, email, device.ip, cutoffIso);
        if (logged >= LOGIN_FAILED_LOG_LIMIT_PER_IP_EMAIL) return;
      } else {
        const attempts = await countLoginAttempts(
          env, `${context.ipForRateLimit ?? 'unknown'}|${email}`, cutoffIso,
        );
        if (attempts >= LOGIN_FAILED_LOG_LIMIT_PER_IP_EMAIL) return;
      }
    } catch {
      console.error('auth_signin_failed_log_count_failed');
      return;
    }
  }
  const row: ActivityRow = {
    user_id: userIdToLog,
    event: 'login_failed', email, severity: 0, detail: { reason }, device,
  };
  try { await logActivity(env, [row]); } catch { console.error('auth_signin_failed_log_failed'); }
}

async function handleSignin(ctx: RouteContext): Promise<Response> {
  const { env, req } = ctx;
  let loginEmail: string | null = null;
  let loginDevice: DeviceFacts | null = null;
  let knownUserId: string | null = null;
  let timingSecret: string | null = null;
  let passwordVerifyPerformed = false;
  let failureReason: FailureReason = 'rejected';
  let ipEmailAttemptsBefore: number | null = null;
  let loginIpForRateLimit: string | null = null;
  let userLookupCompleted = false;

  try {
    assertSameSiteWrite(req);
    const body = await readJson(req, MAX_BODY_BYTES);

    const email = normalizeEmail(body.email);
    const secretRaw: unknown = typeof body.secret === 'string' ? body.secret : body.access_code;
    if (typeof secretRaw !== 'string' || secretRaw.length < 1 ||
        secretRaw.length > MAX_SECRET_LENGTH || email === null) {
      throwGeneric401();
    }
    const secret: string = secretRaw;
    timingSecret = secret;
    const accessCode = secret.trim();
    const turnstileToken =
      typeof body.turnstile_token === 'string' && body.turnstile_token.trim().length <= 4096
        ? body.turnstile_token.trim() : '';
    const cleanedName = cleanString(body.full_name, 2, 80);
    const hasValidFullName = cleanedName !== null;
    const fullName = cleanedName ?? '';

    const deviceFacts = safeDeviceFacts(req, body.client);
    loginEmail = email;
    loginDevice = deviceFacts;
    const ipForRateLimit = clientIp(req) ?? 'unknown';
    loginIpForRateLimit = ipForRateLimit;

    // Turnstile (optional until TURNSTILE_SECRET exists), before the
    // rate limits, for students and staff alike. Failure is generic.
    // The per-IP bucket is first *read* (not consumed) so a flood of
    // tokenless requests cannot force unlimited outbound verify calls.
    const turnstileSecret = (env.TURNSTILE_SECRET ?? '').trim();
    if (turnstileSecret) {
      if (await ipRateBucketExhausted(env, ipForRateLimit)) {
        failureReason = 'rate_limited';
        throw new HttpError(429, RATE_LIMIT_ERROR);
      }
      const turnstileOk = await verifyTurnstileToken(
        turnstileToken, clientIp(req), turnstileSecret, requestHostname(req),
      );
      if (!turnstileOk) {
        failureReason = 'bot_check';
        knownUserId = (await findUserByEmail(env, email).catch(() => null))?.id ?? null;
        userLookupCompleted = true;
        throwGeneric401();
      }
    }

    // Read-only rate-limit prechecks, in order, before the first
    // ledger insert. The common flood (one ip|email pair already at
    // its limit) exits after the first indexed count. Any 429 thrown
    // from this block has made no D1 write: no ledger row has been
    // inserted yet and the catch block never logs a 429. The
    // ip|email count is kept and reused to cap login_failed rows.
    const rateWindowStartIso = new Date(Date.now() - RATE_WINDOW_SECONDS * 1000).toISOString();
    let ipEmailBeforeValue: number;
    try {
      ipEmailBeforeValue = await countLoginAttempts(
        env, `${ipForRateLimit}|${email}`, rateWindowStartIso,
      );
    } catch (e) {
      console.error('auth_signin_rate_limit_failed', e instanceof Error ? e.message : 'unknown');
      throwGeneric500();
    }
    ipEmailAttemptsBefore = ipEmailBeforeValue;
    if (ipEmailBeforeValue >= IP_EMAIL_ATTEMPT_LIMIT) {
      failureReason = 'rate_limited';
      throw new HttpError(429, RATE_LIMIT_ERROR);
    }
    let ipAttemptsBefore: number;
    try {
      ipAttemptsBefore = await countLoginAttempts(env, ipForRateLimit, rateWindowStartIso);
    } catch (e) {
      console.error('auth_signin_rate_limit_failed', e instanceof Error ? e.message : 'unknown');
      throwGeneric500();
    }
    if (ipAttemptsBefore >= IP_ATTEMPT_LIMIT) {
      failureReason = 'rate_limited';
      throw new HttpError(429, RATE_LIMIT_ERROR);
    }
    let recentEmailFailures: number;
    try {
      recentEmailFailures = await countRecentLoginFailed(env, email, rateWindowStartIso);
    } catch (e) {
      console.error('auth_signin_rate_limit_failed', e instanceof Error ? e.message : 'unknown');
      throwGeneric500();
    }
    if (recentEmailFailures >= EMAIL_FAILURE_LIMIT) {
      failureReason = 'rate_limited';
      throw new HttpError(429, RATE_LIMIT_ERROR);
    }

    // Ledger inserts for the two remaining keys. registerAttempt
    // uses a conditional insert, so it stays the atomic race guard
    // behind the prechecks: it inserts only while under the limit,
    // and the second key is never attempted once the first refuses.
    for (const { key, limit } of [
      { key: `${ipForRateLimit}|${email}`, limit: IP_EMAIL_ATTEMPT_LIMIT },
      { key: ipForRateLimit, limit: IP_ATTEMPT_LIMIT },
    ]) {
      let allowed: boolean;
      try {
        allowed = await registerAttempt(env, key, limit, RATE_WINDOW_SECONDS);
      } catch (e) {
        console.error('auth_signin_rate_limit_failed', e instanceof Error ? e.message : 'unknown');
        throwGeneric500();
      }
      if (!allowed) {
        failureReason = 'rate_limited';
        throw new HttpError(429, RATE_LIMIT_ERROR);
      }
    }

    // A waitUntil test double must never break sign-in.
    try { ctx.waitUntil(purgeOldAttempts(env).catch(() => undefined)); } catch { /* ignore */ }

    const user = await findUserByEmail(env, email);
    userLookupCompleted = true;
    if (user !== null) knownUserId = user.id;

    // Staff path: verify the secret as the account password; a bad
    // password is the same generic 401 and no student state is written.
    if (user !== null && (user.role === 'owner' || user.role === 'council')) {
      const staffRole: Role = user.role;
      passwordVerifyPerformed = true;
      const storedHash =
        typeof user.password_hash === 'string' && user.password_hash ? user.password_hash : null;
      let passwordOk = false;
      if (storedHash) {
        passwordOk = await verifyPassword(secret, storedHash);
        // A password copied from a file or a chat often carries a trailing space, a newline or a
        // zero-width character, and one typed on another keyboard may be NFD instead of NFC. Staff
        // passwords are generated plain, so when the exact secret fails try the cleaned variants.
        if (!passwordOk) {
          for (const variant of passwordVariants(secret)) {
            if (await verifyPassword(variant, storedHash)) { passwordOk = true; break; }
          }
        }
        if (strongPbkdf2Iterations(storedHash) === null) {
          // Malformed or low-iteration stored hashes verify fast;
          // spend the dummy cost anyway so timing stays uniform.
          try { await verifyPassword(secret, DUMMY_PASSWORD_HASH); } catch { /* never throws */ }
        }
      } else {
        try { await verifyPassword(secret, DUMMY_PASSWORD_HASH); } catch { /* never throws */ }
      }
      if (!passwordOk) throwGeneric401();
      if (isDisabledUser(user)) throwGeneric401();
      const rawSessionId = await createSession(env, user.id, deviceFacts.device_id);
      let fresh: UserDbRow | null;
      try { fresh = await findUserById(env, user.id); } catch {
        await destroyBestEffort(env, rawSessionId);
        throwGeneric500();
      }
      if (fresh === null || fresh.role !== staffRole || isDisabledUser(fresh)) {
        await destroyBestEffort(env, rawSessionId);
        throwGeneric401();
      }
      await tryRecordLogin(env, user.id, staffRole, deviceFacts);
      await refundAttempts(env, [`${ipForRateLimit}|${email}`, ipForRateLimit]);
      return json(200, { role: staffRole }, { 'Set-Cookie': sessionCookie(rawSessionId, req) });
    }
    if (user !== null && user.role !== 'student') {
      console.error('auth_signin_unexpected_role');
      throwGeneric500();
    }

    // Student path. The access code is verified before the full-name
    // gate, so a missing/invalid name cannot be a timing oracle.
    if (!(env.ACCESS_CODE_PEPPER ?? '').trim()) {
      console.error('auth_signin_configuration_missing');
      throwGeneric500();
    }
    let codeRow: AccessCodeDbRow | null;
    try {
      const lookup = await accessCodeLookup(env, accessCode);
      // Same code written without hyphens, with spaces or zero-width characters: look up the canonical form too.
      const canonical = await accessCodeLookup(env, canonicalizeAccessCode(secret));
      codeRow = lookup
        ? await env.DB.prepare(
            'SELECT id, max_students, bound_email FROM access_codes ' +
              'WHERE code_lookup IN (?, ?) AND active = 1 AND (expires_at IS NULL OR expires_at > ?) LIMIT 1',
          ).bind(lookup, canonical, nowIso()).first<AccessCodeDbRow>()
        : null;
    } catch {
      console.error('auth_signin_code_lookup_failed');
      throwGeneric500();
    }
    if (!hasValidFullName || codeRow === null) throwGeneric401();
    const verifiedCode: AccessCodeDbRow = codeRow;

    // A re-issued student (different active personal code bound to
    // this email) must not fall back to a shared group code. A
    // deactivated or expired personal code does not block the group.
    if (verifiedCode.max_students === null || verifiedCode.max_students > 1) {
      const personal = await env.DB.prepare(
        'SELECT 1 AS found FROM access_codes WHERE id <> ? AND max_students = 1 ' +
          'AND lower(bound_email) = ? AND active = 1 ' +
          'AND (expires_at IS NULL OR expires_at > ?) LIMIT 1',
      ).bind(verifiedCode.id, email, nowIso()).first<{ found: number }>();
      if (personal !== null) {
        failureReason = 'superseded_code';
        throwGeneric401();
      }
    }

    await assertCodeAllows(env, verifiedCode, user?.id ?? null, email);

    let userId: string | null = user?.id ?? null;
    let studentRowExists = false;
    let existingStudentName: string | null = null;
    let createdInThisRequest = false;

    if (user !== null) {
      const ev = await evaluateForSignin(env, user, fullName);
      studentRowExists = ev.studentRowExists;
      existingStudentName = ev.existingStudentName;
    } else {
      const orphan = await env.DB.prepare(
        'SELECT status FROM students WHERE lower(email) = ? LIMIT 1',
      ).bind(email).first<{ status: string }>();
      if (orphan !== null) {
        if (orphan.status === 'revoked') throwGeneric401();
        console.error('auth_signin_orphan_student_row');
        throwGeneric500();
      }
      const newUserId = uuid();
      let inserted = true;
      try {
        await env.DB.prepare(
          'INSERT INTO users (id, email, full_name, password_hash, role, created_at) ' +
            "VALUES (?, ?, ?, NULL, 'student', ?)",
        ).bind(newUserId, email, fullName, nowIso()).run();
      } catch { inserted = false; }

      if (inserted) {
        userId = newUserId;
        knownUserId = newUserId;
        createdInThisRequest = true;
      } else {
        // A concurrent request created the account first; adopt it
        // only through the same evaluation gates.
        const racedUser = await findUserByEmail(env, email);
        if (racedUser === null) {
          console.error('auth_signin_create_user_failed');
          throwGeneric500();
        }
        knownUserId = racedUser.id;
        const ev = await evaluateForSignin(env, racedUser, fullName);
        studentRowExists = ev.studentRowExists;
        existingStudentName = ev.existingStudentName;
        userId = racedUser.id;
      }
    }
    if (userId === null) {
      console.error('auth_signin_user_resolution_failed');
      throwGeneric500();
    }
    const resolvedUserId: string = userId;
    knownUserId = resolvedUserId;
    let resolvedFullName = existingStudentName ?? fullName;

    // Write the students row. Existing: email/access_code_id only,
    // and only when this code still has room (or already binds the
    // student), so no login can rename or un-revoke. First row: one
    // INSERT ... SELECT guarded by the same capacity rule.
    if (studentRowExists) {
      const result = await env.DB.prepare(
        'UPDATE students SET email = ?, access_code_id = ? ' +
          "WHERE user_id = ? AND status = 'active' AND (" +
          'access_code_id = ? ' +
          'OR (SELECT max_students FROM access_codes WHERE id = ?) IS NULL ' +
          'OR (SELECT COUNT(*) FROM students bound WHERE bound.access_code_id = ?) < ' +
          '(SELECT max_students FROM access_codes WHERE id = ?))',
      ).bind(
        email, verifiedCode.id, resolvedUserId, verifiedCode.id,
        verifiedCode.id, verifiedCode.id, verifiedCode.id,
      ).run();
      if (changesOf(result) === 0) throwGeneric401();
    } else {
      let insertResult: D1Result;
      try {
        insertResult = await env.DB.prepare(
          'INSERT INTO students ' +
            '(user_id, full_name, email, access_code_id, status, created_at, last_login_at, login_count) ' +
            "SELECT ?, ?, ?, ?, 'active', ?, NULL, 0 " +
            'WHERE (SELECT max_students FROM access_codes WHERE id = ?) IS NULL ' +
            'OR (SELECT COUNT(*) FROM students existing WHERE existing.access_code_id = ?) < ' +
            '(SELECT max_students FROM access_codes WHERE id = ?)',
        ).bind(
          resolvedUserId, resolvedFullName, email, verifiedCode.id,
          nowIso(), verifiedCode.id, verifiedCode.id, verifiedCode.id,
        ).run();
      } catch {
        console.error('auth_signin_insert_student_failed');
        if (createdInThisRequest) await deleteUserBestEffort(env, resolvedUserId);
        throwGeneric500();
      }
      if (changesOf(insertResult) === 0) {
        // Capacity lost to a concurrent bind, or a concurrent request
        // already provisioned this user with this same code.
        const again = await evaluateExistingAccount(env, resolvedUserId, resolvedFullName);
        if (again.state === 'ok' && again.student.access_code_id === verifiedCode.id) {
          existingStudentName = again.storedFullName;
          resolvedFullName = again.storedFullName;
        } else {
          if (createdInThisRequest) await deleteUserBestEffort(env, resolvedUserId);
          throwGeneric401();
        }
      }
    }

    // Re-evaluate after the write, before minting any session.
    const writeRecheck = await evaluateExistingAccount(env, resolvedUserId, resolvedFullName);
    if (writeRecheck.state === 'error') throwGeneric500();
    if (writeRecheck.state !== 'ok') throwGeneric401();
    resolvedFullName = writeRecheck.storedFullName;

    // Device allowance is revealed only now, after valid credentials.
    let policy: Awaited<ReturnType<typeof devicePolicy>>;
    try {
      policy = await devicePolicy(env, resolvedUserId, deviceFacts.device_id);
    } catch {
      console.error('auth_signin_device_policy_failed');
      throwGeneric500();
    }
    if (
      (policy.level !== 'ok' && policy.level !== 'warn' && policy.level !== 'block') ||
      !Number.isInteger(policy.devices) || policy.devices < 0 ||
      typeof policy.isNew !== 'boolean'
    ) {
      console.error('auth_signin_device_policy_unexpected');
      throwGeneric500();
    }
    if (policy.level === 'block') {
      await tryLogDeviceLimitViolation(env, email, deviceFacts, resolvedUserId, policy.devices, 2);
      return json(403, { error: DEVICE_LIMIT_ERROR, code: 'device_limit' });
    }
    const deviceWarning = policy.level === 'warn'
      ? { devices: policy.devices, severity: (policy.devices >= 5 ? 2 : 1) as 1 | 2 }
      : null;

    const rawSessionId = await createSession(env, resolvedUserId, deviceFacts.device_id);

    // The minted session must belong to a still-active non-staff
    // student with the same stored name and a still-active code.
    let mintRecheck: ExistingEvaluation;
    try {
      mintRecheck = await evaluateExistingAccount(env, resolvedUserId, resolvedFullName);
    } catch {
      await destroyBestEffort(env, rawSessionId);
      throwGeneric500();
    }
    if (mintRecheck.state === 'error') {
      await destroyBestEffort(env, rawSessionId);
      throwGeneric500();
    }
    if (mintRecheck.state !== 'ok') {
      await destroyBestEffort(env, rawSessionId);
      throwGeneric401();
    }
    const accessActive = await isStudentAccessActive(env, resolvedUserId);
    if (accessActive === null) {
      await destroyBestEffort(env, rawSessionId);
      throwGeneric500();
    }
    if (!accessActive) {
      await destroyBestEffort(env, rawSessionId);
      throwGeneric401();
    }

    await tryTouchStudentLogin(env, resolvedUserId);
    await tryRecordLogin(env, resolvedUserId, 'student', deviceFacts);
    if (deviceWarning !== null) {
      await tryLogDeviceLimitViolation(
        env, email, deviceFacts, resolvedUserId, deviceWarning.devices, deviceWarning.severity,
      );
    }

    await refundAttempts(env, [`${ipForRateLimit}|${email}`, ipForRateLimit]);
    const successBody: Record<string, unknown> = { role: 'student' };
    if (deviceWarning !== null) {
      successBody.warning = 'device_limit';
      successBody.devices_30d = deviceWarning.devices;
    }
    return json(200, successBody, { 'Set-Cookie': sessionCookie(rawSessionId, req) });
  } catch (error) {
    // Only 401 failures are logged, and logFailedLogin itself skips
    // unknown emails and stops after three rows per (ip, email) per
    // hour. A 429 is never logged: a rate-limited request must make
    // no D1 write at all, which the read-only prechecks above plus
    // this exclusion guarantee outside a narrow concurrent race
    // between a precheck and the two conditional ledger inserts.
    // Logging never changes the response.
    if (
      error instanceof HttpError &&
      error.status === 401 &&
      loginEmail !== null && loginDevice !== null
    ) {
      // Equalise failure timing: staff failures already paid one
      // PBKDF2 verification above; student/unknown failures did not.
      // Without this, response time enumerates staff emails.
      if (!passwordVerifyPerformed && timingSecret !== null) {
        try { await verifyPassword(timingSecret, DUMMY_PASSWORD_HASH); } catch { /* never throws */ }
      }
      try {
        await logFailedLogin(env, loginEmail, loginDevice, knownUserId, failureReason, {
          ipEmailAttemptsBefore,
          ipForRateLimit: loginIpForRateLimit,
          userLookupCompleted,
        });
      } catch {
        console.error('auth_signin_failed_log_failed');
      }
    }
    return handleError(error);
  }
}

async function handleSignout(env: Env, req: Request): Promise<Response> {
  assertSameSiteWrite(req);
  const rawSessionId = readSessionCookie(req);
  if (rawSessionId) {
    try { await destroySession(env, rawSessionId); } catch { console.error('auth_signout_destroy_failed'); }
  }
  return json(200, { ok: true }, { 'Set-Cookie': clearSessionCookie(req) });
}

async function handleMe(env: Env, req: Request): Promise<Response> {
  let caller: Caller | null;
  try { caller = await getCaller(env, req); } catch { caller = null; }
  // Fail closed as signed out; AuthContext treats 401 as signed out.
  if (caller === null) return json(401, { error: 'Not signed in.' });
  return json(200, { role: caller.role, email: caller.email, full_name: caller.fullName });
}

export const handle: RouteHandler = async (ctx) => {
  const { env, req, segments } = ctx;
  const route = segments.join('/');
  if (route === 'auth/signin') {
    if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });
    return handleSignin(ctx);
  }
  if (route === 'auth/signout') {
    if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });
    try { return await handleSignout(env, req); } catch (error) { return handleError(error); }
  }
  if (route === 'me' || route === 'auth/me') {
    if (req.method !== 'GET') return json(405, { error: 'Method not allowed' });
    return handleMe(env, req);
  }
  return null;
};
