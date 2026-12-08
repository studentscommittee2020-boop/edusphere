/**
 * Activity logging + owner-hiding SQL fragments. logActivity never
 * throws; failures log a sanitised code only. The resolved DB
 * identity (email, full name, role) is authoritative over any
 * supplied value whenever the user row can be loaded, so a row can
 * never be mislabelled to frame another user, to hide the caller's
 * own abuse behind the owner's name, or to escape the
 * owner-hiding filters.
 */
import type { Env } from './env';
import { cleanDetail, cleanIp, cleanText, errorCodeForLog, isRecord, trimmedString, type DeviceFacts } from './device';

export interface ActivityRow {
  user_id?: string | null;
  email?: string | null;
  full_name?: string | null;
  role?: string | null;
  event: string;
  doc_id?: string | null;
  doc_title?: string | null;
  path?: string | null;
  severity?: 0 | 1 | 2;
  detail?: Record<string, string | number | boolean | null>;
  device?: Partial<DeviceFacts>;
}

type DbRow = Record<string, unknown>;

const VALID_EVENTS: ReadonlySet<string> = new Set([
  'login', 'login_failed', 'logout', 'page', 'doc_view', 'doc_open', 'doc_close',
  'violation', 'client_error', 'staff_action', 'consent',
]);
const VALID_ROLES: ReadonlySet<string> = new Set(['owner', 'council', 'student']);
const VALID_DEVICE_TYPES: ReadonlySet<string> = new Set(['mobile', 'tablet', 'desktop', 'bot', 'unknown']);
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const ALIAS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SCREEN_PATTERN = /^\d{2,5}x\d{2,5}$/;
const COUNTRY_PATTERN = /^[A-Z]{2}$/;

interface ResolvedIdentity {
  email: string | null;
  fullName: string | null;
  role: string | null;
}

const cleanField = (value: unknown): string | null => cleanText(value, 500);

/** Device/session ids: safe charset only, bounded length. */
function safeId(value: unknown): string | null {
  const cleaned = cleanText(value, 64);
  return cleaned && SAFE_ID_PATTERN.test(cleaned) ? cleaned : null;
}

/** Country codes: two letters, uppercased; CF sentinels XX/T1 dropped. */
function safeCountry(value: unknown): string | null {
  const cleaned = cleanText(value, 10)?.toUpperCase() ?? null;
  return cleaned && COUNTRY_PATTERN.test(cleaned) && cleaned !== 'XX' && cleaned !== 'T1' ? cleaned : null;
}

function safeScreen(value: unknown): string | null {
  const cleaned = cleanText(value, 32);
  return cleaned && SCREEN_PATTERN.test(cleaned) ? cleaned : null;
}

function normalizedRole(value: unknown): string | null {
  const lowered = trimmedString(value)?.toLowerCase();
  return lowered && VALID_ROLES.has(lowered) ? lowered : null;
}

function parseSeverity(value: unknown): number {
  let parsed: number | null = null;
  if (typeof value === 'number' && Number.isFinite(value)) parsed = Math.trunc(value);
  else if (typeof value === 'string' && /^-?\d{1,6}$/.test(value.trim())) parsed = Number.parseInt(value.trim(), 10);
  if (parsed === null) return 0;
  return Math.min(2, Math.max(0, parsed));
}

async function resolveIdentity(env: Env, userId: string): Promise<ResolvedIdentity> {
  const row = await env.DB.prepare(
    `SELECT u.email AS email, u.full_name AS full_name, u.role AS role,
            s.email AS student_email, s.full_name AS student_name,
            s.user_id AS student_user_id
       FROM users u
       LEFT JOIN students s ON s.user_id = u.id
       WHERE u.id = ?`,
  ).bind(userId).first<DbRow>();
  if (!row) return { email: null, fullName: null, role: null };
  const email = trimmedString(row['student_email']) ?? trimmedString(row['email']);
  const fullName = trimmedString(row['student_name']) ?? trimmedString(row['full_name']) ?? email;
  const role = normalizedRole(row['role']) ?? (trimmedString(row['student_user_id']) ? 'student' : null);
  return { email, fullName, role };
}

async function userExists(env: Env, userId: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT 1 AS found FROM users WHERE id = ? LIMIT 1').bind(userId).first<DbRow>();
  return row !== null;
}

async function documentExists(env: Env, docId: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT 1 AS found FROM documents WHERE id = ? LIMIT 1').bind(docId).first<DbRow>();
  return row !== null;
}

export async function logActivity(env: Env, rows: ActivityRow[]): Promise<void> {
  try {
    if (!Array.isArray(rows) || rows.length === 0) return;
    const now = new Date().toISOString();
    const identityCache = new Map<string, ResolvedIdentity | null>();
    const userExistsCache = new Map<string, boolean>();
    const docExistsCache = new Map<string, boolean>();
    const statements: D1PreparedStatement[] = [];

    for (const row of rows.slice(0, 50)) {
      if (!isRecord(row)) continue;
      const event = cleanField(row.event);
      if (!event || !VALID_EVENTS.has(event)) continue;

      let userId: string | null = null;
      const rawUserId = typeof row.user_id === 'string' ? row.user_id.trim() : '';
      if (rawUserId && UUID_PATTERN.test(rawUserId)) {
        let exists = userExistsCache.get(rawUserId);
        if (exists === undefined) {
          exists = await userExists(env, rawUserId);
          userExistsCache.set(rawUserId, exists);
        }
        if (exists) userId = rawUserId;
      }

      let docId: string | null = null;
      const rawDocId = typeof row.doc_id === 'string' ? row.doc_id.trim() : '';
      if (rawDocId && UUID_PATTERN.test(rawDocId)) {
        let exists = docExistsCache.get(rawDocId);
        if (exists === undefined) {
          exists = await documentExists(env, rawDocId);
          docExistsCache.set(rawDocId, exists);
        }
        if (exists) docId = rawDocId;
      }

      let identity: ResolvedIdentity | null = null;
      if (userId) {
        if (identityCache.has(userId)) {
          identity = identityCache.get(userId) ?? null;
        } else {
          try {
            identity = await resolveIdentity(env, userId);
          } catch {
            identity = null;
          }
          identityCache.set(userId, identity);
        }
      }

      // DB identity wins over supplied email/name/role whenever the
      // user row resolved. A supplied role is only kept for rows with
      // no user at all (anonymous failed sign-ins), never for a row
      // attributed to a known user.
      const email = identity?.email ?? cleanField(row.email) ?? null;
      const fullName = identity?.fullName ?? cleanField(row.full_name) ?? null;
      const role = identity?.role ?? (userId ? null : normalizedRole(row.role));

      const rawDevice: Partial<DeviceFacts> = isRecord(row.device) ? row.device : {};
      const deviceTypeRaw = cleanField(rawDevice.device_type);
      const deviceType = deviceTypeRaw && VALID_DEVICE_TYPES.has(deviceTypeRaw) ? deviceTypeRaw : null;
      const detailJson = JSON.stringify(cleanDetail(row.detail ?? {}));

      statements.push(
        env.DB.prepare(
          `INSERT INTO activity_events
             ("at", user_id, email, full_name, role, event, doc_id, doc_title, path,
              session_id, device_id, ip, country, city, user_agent, browser, os,
              device_type, screen, language, timezone, severity, detail)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).bind(
          now, userId, email, fullName, role, event, docId,
          cleanField(row.doc_title), cleanField(row.path),
          safeId(rawDevice.session_id), safeId(rawDevice.device_id), cleanIp(rawDevice.ip),
          safeCountry(rawDevice.country), cleanField(rawDevice.city), cleanField(rawDevice.user_agent),
          cleanField(rawDevice.browser), cleanField(rawDevice.os), deviceType,
          safeScreen(rawDevice.screen), cleanField(rawDevice.language), cleanField(rawDevice.timezone),
          parseSeverity(row.severity), detailJson.length <= 2000 ? detailJson : '{}',
        ),
      );
    }
    if (statements.length === 0) return;
    await env.DB.batch(statements);
  } catch (error) {
    console.error('log_activity_failed', { code: errorCodeForLog(error) });
  }
}

export function ownerHiddenSql(alias: string, callerIsOwner: boolean): string {
  if (!ALIAS_PATTERN.test(alias)) throw new Error('ownerHiddenSql: invalid alias');
  if (callerIsOwner) return '1 = 1';
  return `(NOT EXISTS (SELECT 1 FROM users __owner_hidden_u WHERE __owner_hidden_u.id = ${alias}.user_id AND __owner_hidden_u.role = 'owner'))`;
}

export function ownerHiddenActivitySql(alias: string, callerIsOwner: boolean): string {
  if (!ALIAS_PATTERN.test(alias)) throw new Error('ownerHiddenActivitySql: invalid alias');
  if (callerIsOwner) return '1 = 1';
  return `(
    COALESCE(${alias}.role, '') <> 'owner'
    AND NOT EXISTS (SELECT 1 FROM users __owner_hidden_u WHERE __owner_hidden_u.id = ${alias}.user_id AND __owner_hidden_u.role = 'owner')
    AND (${alias}.email IS NULL OR NOT EXISTS (SELECT 1 FROM users __owner_hidden_e WHERE lower(__owner_hidden_e.email) = lower(${alias}.email) AND __owner_hidden_e.role = 'owner'))
  )`;
}
