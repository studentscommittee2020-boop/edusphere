/**
 * Sessions, cookies, caller re-derivation and login rate limits.
 * Only SHA-256(session id) is stored; every request reloads the
 * session + user and re-derives role/access, so revocation takes
 * effect on the next request. getCaller never throws (fail closed).
 */
import type { Caller, Env, Role } from './env';
import { b64url, randomBytes, sha256Hex } from './crypto';
import { HttpError } from './http';
import { errorCodeForLog, trimmedString } from './device';

export const SESSION_COOKIE_NAME = 'es_session';
export const SESSION_TTL_SECONDS = 43200; // 12 h (contract v5.2)
const SLIDING_REFRESH_AFTER_MS = 30 * 60 * 1000;
const ATTEMPTS_RETENTION_MS = 24 * 60 * 60 * 1000;
const SESSION_ABSOLUTE_MAX_MS = 30 * 24 * 60 * 60 * 1000; // re-login monthly at most
const REVOKED_SESSION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

type DbRow = Record<string, unknown>;

const nowIso = (): string => new Date().toISOString();
const isoAfterSeconds = (s: number): string => new Date(Date.now() + s * 1000).toISOString();

function parseTimeMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  if (!t) return null;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : null;
}

// Schema (migration 0001): users carries only disabled_at as the
// deactivation signal, so no other lifecycle columns are probed.
const userLooksDisabled = (row: DbRow): boolean => trimmedString(row['disabled_at']) !== null;

function cookieIsSecure(req: Request): boolean {
  try {
    const url = new URL(req.url);
    const host = url.hostname.toLowerCase();
    const localHttp =
      url.protocol === 'http:' &&
      (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host.endsWith('.localhost'));
    return !localHttp;
  } catch {
    return true;
  }
}

function buildSessionCookie(value: string, req: Request, maxAge: number): string {
  const parts = [`${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`, 'HttpOnly'];
  if (cookieIsSecure(req)) parts.push('Secure');
  parts.push('SameSite=Lax', 'Path=/', `Max-Age=${maxAge}`);
  if (maxAge <= 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
  return parts.join('; ');
}

export async function createSession(env: Env, userId: string, deviceId: string | null): Promise<string> {
  const cleanUserId = trimmedString(userId);
  if (!cleanUserId || cleanUserId.length > 256 || CONTROL_CHARS.test(cleanUserId)) {
    throw new Error('createSession: userId is required');
  }
  const deviceRaw = trimmedString(deviceId);
  const cleanDeviceId =
    deviceRaw && !CONTROL_CHARS.test(deviceRaw) ? deviceRaw.slice(0, 500) : null;
  const rawId = b64url(randomBytes(32));
  const idHash = await sha256Hex(rawId);
  const now = nowIso();
  // Opportunistic per-user cleanup so expired/revoked rows cannot grow
  // the sessions table without bound. Best-effort only: a failure here
  // must never block a sign-in.
  try {
    const revokedCutoff = new Date(Date.now() - REVOKED_SESSION_RETENTION_MS).toISOString();
    await env.DB.prepare(
      'DELETE FROM sessions WHERE user_id = ? AND (expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?))',
    ).bind(cleanUserId, now, revokedCutoff).run();
  } catch (error) {
    console.error('auth_session_purge_failed', { code: errorCodeForLog(error) });
  }
  await env.DB.prepare(
    `INSERT INTO sessions
       (id_hash, user_id, device_id, created_at, expires_at, last_seen_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, NULL)`,
  ).bind(idHash, cleanUserId, cleanDeviceId, now, isoAfterSeconds(SESSION_TTL_SECONDS), now).run();
  return rawId;
}

export async function destroySession(env: Env, rawSessionId: string): Promise<void> {
  const raw = trimmedString(rawSessionId);
  if (!raw) return;
  try {
    const idHash = await sha256Hex(raw);
    await env.DB.prepare('UPDATE sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL')
      .bind(nowIso(), idHash).run();
  } catch (error) {
    console.error('auth_destroy_session_failed', { code: errorCodeForLog(error) });
  }
}

export function sessionCookie(rawId: string, req: Request): string {
  return buildSessionCookie(rawId, req, SESSION_TTL_SECONDS);
}

export function clearSessionCookie(req: Request): string {
  return buildSessionCookie('', req, 0);
}

export function readSessionCookie(req: Request): string | null {
  let header: string | null = null;
  try {
    header = req.headers.get('cookie');
  } catch {
    return null;
  }
  if (!header) return null;
  const values: string[] = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() !== SESSION_COOKIE_NAME) continue;
    const rawValue = part.slice(eq + 1).trim();
    let value: string;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      value = rawValue;
    }
    values.push(value);
  }
  if (values.length === 0) return null;
  // Cookie tossing: a subdomain (or any other setter) can plant a second
  // es_session cookie. If two different values arrive, either could be
  // the attacker's, so fail closed instead of picking the first one.
  const first = values[0];
  if (first === undefined) return null;
  if (values.some((v) => v !== first)) return null;
  if (!first || first.length > 512 || /[\s\u0000-\u001f\u007f;,"]/.test(first)) return null;
  return first;
}

export async function getCaller(env: Env, req: Request): Promise<Caller | null> {
  try {
    const rawId = readSessionCookie(req);
    if (!rawId) return null;
    const sessionIdHash = await sha256Hex(rawId);
    const nowMs = Date.now();
    const row = await env.DB.prepare(
      `SELECT
         s.id_hash AS session_id_hash,
         s.user_id AS session_user_id,
         s.device_id AS session_device_id,
         s.created_at AS session_created_at,
         s.expires_at AS session_expires_at,
         s.last_seen_at AS session_last_seen_at,
         s.revoked_at AS session_revoked_at,
         u.*
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.id_hash = ?`,
    ).bind(sessionIdHash).first<DbRow>();
    if (!row) return null;
    if (trimmedString(row['session_revoked_at'])) return null;
    const expiresMs = parseTimeMs(row['session_expires_at']);
    if (expiresMs === null || expiresMs <= nowMs) return null;
    const createdMs = parseTimeMs(row['session_created_at']);
    if (createdMs !== null && nowMs - createdMs > SESSION_ABSOLUTE_MAX_MS) return null;
    const userId = trimmedString(row['session_user_id']) ?? trimmedString(row['id']);
    if (!userId) return null;
    const roleRaw = trimmedString(row['role']);
    if (roleRaw !== 'student' && roleRaw !== 'council' && roleRaw !== 'owner') return null;
    if (userLooksDisabled(row)) return null;

    const userEmail = trimmedString(row['email'])?.toLowerCase() ?? '';
    const userFullName = trimmedString(row['full_name']) ?? '';
    let email = userEmail;
    let fullName = userFullName;
    const role: Role = roleRaw;

    if (roleRaw === 'student') {
      const student = await env.DB.prepare('SELECT * FROM students WHERE user_id = ?').bind(userId).first<DbRow>();
      if (!student) return null;
      if (trimmedString(student['status']) !== 'active') return null;
      const accessCodeId = trimmedString(student['access_code_id']);
      if (!accessCodeId) return null;
      const code = await env.DB.prepare('SELECT * FROM access_codes WHERE id = ?').bind(accessCodeId).first<DbRow>();
      if (!code) return null;
      const active = code['active'];
      if (!(active === 1 || active === true || active === '1')) return null;
      const codeExpiresRaw: unknown = code['expires_at'];
      if (codeExpiresRaw !== null && codeExpiresRaw !== undefined && codeExpiresRaw !== '') {
        const codeExpiresMs = parseTimeMs(codeExpiresRaw);
        if (codeExpiresMs === null || codeExpiresMs <= nowMs) return null;
      }
      email = trimmedString(student['email'])?.toLowerCase() ?? userEmail;
      fullName = trimmedString(student['full_name']) ?? userFullName;
    }
    if (!email) return null;
    if (!fullName) fullName = email;

    const lastSeenMs = parseTimeMs(row['session_last_seen_at']) ?? parseTimeMs(row['session_created_at']);
    if (lastSeenMs !== null && nowMs - lastSeenMs > SLIDING_REFRESH_AFTER_MS) {
      try {
        const slideNow = nowIso();
        await env.DB.prepare(
          'UPDATE sessions SET expires_at = ?, last_seen_at = ? WHERE id_hash = ? AND revoked_at IS NULL AND expires_at > ?',
        ).bind(isoAfterSeconds(SESSION_TTL_SECONDS), slideNow, sessionIdHash, slideNow).run();
      } catch (error) {
        console.error('auth_session_refresh_failed', { code: errorCodeForLog(error) });
      }
    }
    return { userId, email, fullName, role, sessionIdHash };
  } catch (error) {
    console.error('auth_get_caller_failed', { code: errorCodeForLog(error) });
    return null;
  }
}

export async function requireCaller(env: Env, req: Request, roles?: readonly Role[]): Promise<Caller> {
  const caller = await getCaller(env, req);
  if (!caller) throw new HttpError(401, 'Sign-in required.');
  if (roles && roles.length > 0 && !roles.includes(caller.role)) throw new HttpError(403, 'Forbidden.');
  return caller;
}

export async function registerAttempt(env: Env, key: string, limit: number, windowSeconds: number): Promise<boolean> {
  const cleanKey = typeof key === 'string' ? key.trim() : '';
  if (
    !cleanKey || cleanKey.length > 512 || CONTROL_CHARS.test(cleanKey) ||
    !Number.isFinite(limit) || !Number.isInteger(limit) || limit <= 0 ||
    !Number.isFinite(windowSeconds) || windowSeconds <= 0
  ) return false;
  const result = await env.DB.prepare(
    `INSERT INTO login_attempts (key, attempted_at)
     SELECT ?, ?
     WHERE (
       SELECT COUNT(*) FROM login_attempts
       WHERE key = ? AND attempted_at > ?
     ) < ?`,
  ).bind(cleanKey, nowIso(), cleanKey, new Date(Date.now() - windowSeconds * 1000).toISOString(), limit).run();
  return (result.meta?.changes ?? 0) > 0;
}

export async function purgeOldAttempts(env: Env): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - ATTEMPTS_RETENTION_MS).toISOString();
    await env.DB.prepare(
      'DELETE FROM login_attempts WHERE id IN (SELECT id FROM login_attempts WHERE attempted_at < ? ORDER BY attempted_at ASC LIMIT 1000)',
    ).bind(cutoff).run();
  } catch (error) {
    console.error('auth_purge_attempts_failed', { code: errorCodeForLog(error) });
  }
}
