import type { Env, RouteHandler } from '../env';
import { fail, json } from '../http';
import { ownerHiddenActivitySql, ownerHiddenSql } from '../activity';
import { requireCaller } from '../auth';
import { getPayGuardStatus } from '../payGuard';
import { isUuid, likeEscape } from '../validate';
import type {
  ActivityEvent,
  ActivityEventType,
  AbuseFlag,
  AbuseFlagKind,
  ClientErrorSummary,
  DeviceInfo,
  PortalStats,
  RecentLogin,
  UserDeviceRow,
} from '../../../src/types/portal';

const ACTIVITY_EVENT_SET: ReadonlySet<string> = new Set<string>([
  'login', 'login_failed', 'logout', 'page', 'doc_view', 'doc_open',
  'doc_close', 'violation', 'client_error', 'staff_action', 'consent',
]);

const ABUSE_FLAG_SET: ReadonlySet<string> = new Set<string>([
  'many_devices', 'many_ips', 'many_countries', 'heavy_viewing',
  'many_documents', 'violations', 'failed_logins', 'shared_device',
]);

const DEVICE_KEYS = [
  'device_id', 'browser', 'os', 'device_type', 'ip', 'country',
  'city', 'screen', 'language', 'timezone', 'user_agent',
] as const;

type DeviceFields = { [K in keyof DeviceInfo]: unknown };
type DeviceDbFields = { [K in keyof DeviceInfo]: string | null };

type StatsAggregateRow = {
  students_total: number | null; students_active: number | null; students_revoked: number | null;
  logins_today: number | null; logins_7d: number | null; active_students_7d: number | null;
  documents_total: number | null; docs_past_exam: number | null; docs_mock_exam: number | null;
  docs_guide: number | null; docs_notes: number | null; docs_other: number | null;
  views_7d: number | null; client_errors_24h: number | null; devices_total: number | null;
};

type RecentLoginDbRow = DeviceDbFields & {
  full_name: string | null; email: string | null; role_text: string | null;
  user_id: string | null; logged_at: string | null;
};

type ActivityDbRow = DeviceDbFields & {
  id: number; at: string | null; user_id: string | null; email: string | null;
  full_name: string | null; role: string | null; event: string; doc_id: string | null;
  doc_title: string | null; path: string | null; session_id: string | null;
  severity: number | null; detail: string | null;
};

type UserDeviceDbRow = {
  user_id: string; device_id: string; first_seen: string | null; last_seen: string | null;
  login_count: number | null; last_ip: string | null; last_country: string | null;
  browser: string | null; os: string | null; device_type: string | null;
  screen: string | null; language: string | null; timezone: string | null;
};

type AbuseFlagDbRow = {
  flag: string; severity: number; user_id: string | null; email: string | null;
  full_name: string | null; device_id: string | null; metric: number; last_at: string | null;
};

type ErrorSummaryDbRow = {
  message: string | null; count: number; users: number; last_at: string | null;
  path: string | null; browser: string | null; os: string | null;
};

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function strOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function nonEmptyOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/**
 * Read-side sanitiser for every attacker-influenced string this module
 * returns (names, emails, titles, paths, device facts, error text).
 * Rows written before write-side cleaning existed, or seeded directly,
 * must not be able to smuggle markup, control characters or
 * bidirectional overrides into a staff surface. Bounds each field so
 * one oversized stored value cannot blow up the response either.
 * Honest portal values contain none of the stripped characters.
 */
function safeReadText(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const stripped = value
    .slice(0, 4096)
    .replace(/[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069<>]/g, '');
  return [...stripped].slice(0, Math.max(0, Math.floor(max))).join('');
}

function toCount(value: unknown): number {
  const n = typeof value === 'number' || typeof value === 'string' ? Number(value) : 0;
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function deviceTypeOrNull(value: unknown): DeviceInfo['device_type'] {
  if (value === 'mobile' || value === 'tablet' || value === 'desktop' || value === 'bot' || value === 'unknown') {
    return value;
  }
  return null;
}

function toDeviceInfo(fields: DeviceFields): DeviceInfo {
  return {
    device_id: safeReadText(fields.device_id, 128), browser: safeReadText(fields.browser, 200),
    os: safeReadText(fields.os, 200), device_type: deviceTypeOrNull(fields.device_type),
    ip: safeReadText(fields.ip, 64), country: safeReadText(fields.country, 16), city: safeReadText(fields.city, 200),
    screen: safeReadText(fields.screen, 32), language: safeReadText(fields.language, 32),
    timezone: safeReadText(fields.timezone, 64), user_agent: safeReadText(fields.user_agent, 500),
  };
}

function toDeviceInfoOrNull(fields: DeviceFields): DeviceInfo | null {
  return DEVICE_KEYS.some((key) => fields[key] !== null && fields[key] !== undefined)
    ? toDeviceInfo(fields)
    : null;
}

function parseDetail(value: unknown): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  if (typeof value !== 'string' || value.trim() === '') {
    return out;
  }
  let parsed: unknown;
  try {
    // Write-side detail is capped at 2000 chars; bound the read-side
    // parse as well so one oversized stored blob cannot stall the
    // activity endpoint.
    parsed = JSON.parse(value.slice(0, 10000)) as unknown;
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return out;
  }
  for (const [key, item] of Object.entries(parsed as Record<string, unknown>)) {
    if (Object.keys(out).length >= 20) break;
    if (
      key.length === 0 || key.length > 40 ||
      /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069<>"]/.test(key) ||
      key === '__proto__' || key === 'constructor' || key === 'prototype'
    ) {
      continue;
    }
    if (typeof item === 'string') {
      out[key] = safeReadText(item, 300) ?? '';
    } else if (typeof item === 'boolean' || item === null) {
      out[key] = item;
    } else if (typeof item === 'number') {
      out[key] = Number.isFinite(item) ? item : null;
    }
  }
  return out;
}

function compareLastAtDesc(a: string | null, b: string | null): number {
  const sa = strOrEmpty(a);
  const sb = strOrEmpty(b);
  if (sa === sb) {
    return 0;
  }
  const ta = Date.parse(sa);
  const tb = Date.parse(sb);
  return Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb ? tb - ta : sa < sb ? 1 : -1;
}

function intParam(url: URL, name: string, fallback: number, min: number, max: number, message: string): number {
  const raw = url.searchParams.get(name);
  if (raw === null) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    fail(400, message);
  }
  return Math.min(max, Math.max(min, Number(trimmed)));
}

function parseBeforeId(url: URL): number | null {
  const raw = url.searchParams.get('before_id');
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    fail(400, 'Invalid before_id.');
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    fail(400, 'Invalid before_id.');
  }
  return Math.min(parsed, Number.MAX_SAFE_INTEGER);
}

function parseSeverityMin(url: URL): 0 | 1 | 2 | null {
  const raw = url.searchParams.get('severity_min');
  if (raw === null) {
    return null;
  }
  if (raw === '0') return 0;
  if (raw === '1') return 1;
  if (raw === '2') return 2;
  fail(400, 'Invalid severity_min.');
}

function parseSince(url: URL): string | null {
  const raw = url.searchParams.get('since');
  if (raw === null) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    fail(400, 'Invalid since.');
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    fail(400, 'Invalid since.');
  }
  try {
    return new Date(ms).toISOString();
  } catch {
    return fail(400, 'Invalid since.');
  }
}

function parseSearch(url: URL): string {
  const raw = url.searchParams.get('search');
  return raw === null ? '' : raw.trim().slice(0, 200);
}

function parseEventType(url: URL): ActivityEventType | null {
  const raw = url.searchParams.get('event');
  if (raw === null) {
    return null;
  }
  if (!ACTIVITY_EVENT_SET.has(raw)) {
    fail(400, 'Invalid event.');
  }
  return raw as ActivityEventType;
}

const ABUSE_DETAIL_KEY: Readonly<Partial<Record<AbuseFlagKind, string>>> = {
  many_devices: 'devices',
  many_ips: 'ips',
  many_countries: 'countries',
  heavy_viewing: 'views',
  many_documents: 'documents',
  violations: 'violations',
  failed_logins: 'failed_logins',
};

function abuseDetail(
  flag: AbuseFlagKind,
  count: number,
  deviceId: string | null,
): Record<string, string | number | boolean | null> {
  if (flag === 'shared_device') {
    return { users: count, students: count, count, device_id: deviceId };
  }
  const key = ABUSE_DETAIL_KEY[flag];
  return key ? { [key]: count, count } : { count };
}

async function computeAbuseFlags(env: Env, isOwner: boolean, hours: number): Promise<AbuseFlag[]> {
  const since = new Date(Date.now() - hours * 3600000).toISOString();
  const ownerFragment = ownerHiddenActivitySql('ae', isOwner);
  const header = `
WITH base AS (
  SELECT ae.id, ae.at, ae.user_id, ae.email, ae.full_name, ae.role, ae.event, ae.doc_id, ae.device_id, ae.ip, ae.country, ae.detail
  FROM activity_events ae
  WHERE ae.at >= ? AND ${ownerFragment}
)
`;
  const perUserBlock = (flag: string, severity: string, metric: string, where: string, min: number): string =>
`SELECT '${flag}' AS flag, ${severity} AS severity, agg.user_id AS user_id, COALESCE(agg.email_agg, s.email, u.email, '') AS email, COALESCE(agg.name_agg, s.full_name, u.full_name, u.email, '') AS full_name, CAST(NULL AS TEXT) AS device_id, agg.metric AS metric, agg.last_at_sort AS last_at
FROM (
  SELECT b.user_id AS user_id, ${metric} AS metric, MAX(b.email) AS email_agg, MAX(b.full_name) AS name_agg, MAX(b.at) AS last_at_sort
  FROM base b
  WHERE ${where}
  GROUP BY b.user_id
  HAVING ${metric} >= ${min}
) agg
LEFT JOIN students s ON s.user_id = agg.user_id
LEFT JOIN users u ON u.id = agg.user_id`;
  const rules: ReadonlyArray<readonly [string, string, string, string, number]> = [
    ['many_devices', 'CASE WHEN agg.metric >= 5 THEN 2 ELSE 1 END', 'COUNT(DISTINCT b.device_id)', "b.user_id IS NOT NULL AND b.device_id IS NOT NULL AND trim(b.device_id) <> ''", 3],
    ['many_ips', 'CASE WHEN agg.metric >= 8 THEN 2 ELSE 1 END', 'COUNT(DISTINCT b.ip)', "b.user_id IS NOT NULL AND b.ip IS NOT NULL AND trim(b.ip) <> ''", 4],
    ['many_countries', '2', 'COUNT(DISTINCT b.country)', "b.user_id IS NOT NULL AND b.country IS NOT NULL AND trim(b.country) <> ''", 2],
    ['heavy_viewing', 'CASE WHEN agg.metric >= 100 THEN 2 ELSE 1 END', 'COUNT(*)', "b.user_id IS NOT NULL AND b.event = 'doc_view'", 60],
    ['many_documents', 'CASE WHEN agg.metric >= 40 THEN 2 ELSE 1 END', 'COUNT(DISTINCT b.doc_id)', "b.user_id IS NOT NULL AND b.event = 'doc_view' AND b.doc_id IS NOT NULL", 25],
    ['violations', 'CASE WHEN agg.metric >= 10 THEN 2 ELSE 1 END', 'COUNT(*)', "b.user_id IS NOT NULL AND b.event = 'violation'", 3],
  ];
  const blocks: string[] = [
    ...rules.map((rule) => perUserBlock(...rule)),
`SELECT 'failed_logins' AS flag, CASE WHEN agg.metric >= 15 THEN 2 ELSE 1 END AS severity, relu.user_id AS user_id, COALESCE(agg.email_agg, s.email, u.email, '') AS email, COALESCE(agg.name_agg, s.full_name, u.full_name, u.email, '') AS full_name, CAST(NULL AS TEXT) AS device_id, agg.metric AS metric, agg.last_at_sort AS last_at
FROM (
  SELECT lower(b.email) AS email_key, COUNT(*) AS metric, MAX(b.email) AS email_agg, MAX(b.full_name) AS name_agg, MAX(b.at) AS last_at_sort
  FROM base b
  WHERE b.event = 'login_failed' AND b.email IS NOT NULL AND trim(b.email) <> ''
  GROUP BY lower(b.email)
  HAVING COUNT(*) >= 5
) agg
LEFT JOIN (
  SELECT rep.email_key AS email_key, rep.user_id AS user_id
  FROM (
    SELECT lower(b.email) AS email_key, b.user_id AS user_id, ROW_NUMBER() OVER (PARTITION BY lower(b.email) ORDER BY b.at DESC, b.id DESC) AS rn
    FROM base b
    WHERE b.event = 'login_failed' AND b.email IS NOT NULL AND trim(b.email) <> ''
  ) rep
  WHERE rep.rn = 1
) relu ON relu.email_key = agg.email_key
LEFT JOIN students s ON s.user_id = relu.user_id
LEFT JOIN users u ON u.id = relu.user_id`,
`SELECT 'shared_device' AS flag, 2 AS severity, CAST(NULL AS TEXT) AS user_id, '' AS email, '' AS full_name, agg.device_id AS device_id, agg.metric AS metric, agg.last_at_sort AS last_at
FROM (
  SELECT b.device_id AS device_id, COUNT(DISTINCT b.user_id) AS metric, MAX(b.at) AS last_at_sort
  FROM base b
  WHERE b.user_id IS NOT NULL AND b.device_id IS NOT NULL AND trim(b.device_id) <> ''
    AND (b.role = 'student' OR EXISTS (SELECT 1 FROM students ss WHERE ss.user_id = b.user_id))
  GROUP BY b.device_id
  HAVING COUNT(DISTINCT b.user_id) >= 3
) agg`,
  ];
  // D1 allows at most 5 terms in one compound SELECT, so the eight rules
  // are run as two statements of four UNION ALL terms each in one batch,
  // then merged and ordered here. The only bound placeholder is the
  // single ? in the shared CTE header, so every chunk binds `since` once.
  const chunkStatements = [0, 4].map((i) =>
    env.DB.prepare(header + blocks.slice(i, i + 4).join('\nUNION ALL\n')).bind(since),
  );
  const chunkResults = await env.DB.batch<AbuseFlagDbRow>(chunkStatements);
  const merged: AbuseFlagDbRow[] = [];
  for (const part of chunkResults) {
    for (const row of part.results) merged.push(row);
  }
  merged.sort((a, b) => {
    const sa = Number(a.severity) === 2 ? 2 : 1;
    const sb = Number(b.severity) === 2 ? 2 : 1;
    if (sa !== sb) return sb - sa;
    const byLastAt = compareLastAtDesc(a.last_at, b.last_at);
    if (byLastAt !== 0) return byLastAt;
    return String(a.flag).localeCompare(String(b.flag));
  });
  const flags: AbuseFlag[] = [];
  for (const row of merged) {
    if (typeof row.flag !== 'string' || !ABUSE_FLAG_SET.has(row.flag)) {
      continue;
    }
    const flag = row.flag as AbuseFlagKind;
    const count = toCount(row.metric);
    flags.push({
      user_id: strOrNull(row.user_id),
      email: nonEmptyOrNull(safeReadText(row.email, 254)),
      full_name: nonEmptyOrNull(safeReadText(row.full_name, 200)),
      flag,
      severity: Number(row.severity) === 2 ? 2 : 1,
      count,
      window_hours: hours,
      last_at: strOrEmpty(row.last_at),
      detail: abuseDetail(flag, count, safeReadText(row.device_id, 128)),
    });
  }
  return flags;
}

async function computeErrorSummary(env: Env, isOwner: boolean, hours: number): Promise<ClientErrorSummary[]> {
  const since = new Date(Date.now() - hours * 3600000).toISOString();
  const ownerFragment = ownerHiddenActivitySql('ae', isOwner);
  const sql = `
WITH base AS (
  SELECT ae.id, ae.at, ae.user_id, ae.email, ae.role, ae.path, ae.browser, ae.os,
    CASE WHEN ae.detail IS NOT NULL AND json_valid(ae.detail) THEN substr(COALESCE(json_extract(ae.detail, '$.message'), ''), 1, 200) ELSE '' END AS message_text
  FROM activity_events ae
  WHERE ae.event = 'client_error' AND ae.at >= ? AND ${ownerFragment}
),
ranked AS (
  SELECT b.message_text AS message_text, b.path AS path, b.browser AS browser, b.os AS os,
    ROW_NUMBER() OVER (PARTITION BY b.message_text ORDER BY b.at DESC, b.id DESC) AS rn
  FROM base b
),
grouped AS (
  SELECT b.message_text AS message, COUNT(*) AS error_count, COUNT(DISTINCT b.user_id) AS users_count, MAX(b.at) AS last_at_sort
  FROM base b
  GROUP BY b.message_text
)
SELECT g.message AS message, g.error_count AS count, g.users_count AS users, g.last_at_sort AS last_at, r.path AS path, r.browser AS browser, r.os AS os
FROM grouped g
JOIN ranked r ON r.message_text = g.message AND r.rn = 1
ORDER BY g.error_count DESC, g.last_at_sort DESC, g.message ASC
LIMIT 50`;
  const result = await env.DB.prepare(sql).bind(since).all<ErrorSummaryDbRow>();
  return result.results.map((row) => ({
    message: safeReadText(row.message, 200) ?? '',
    count: toCount(row.count),
    users: toCount(row.users),
    last_at: strOrEmpty(row.last_at),
    path: safeReadText(row.path, 500),
    browser: safeReadText(row.browser, 200),
    os: safeReadText(row.os, 200),
  }));
}

async function getPortalStats(env: Env, isOwner: boolean): Promise<PortalStats> {
  const nowMs = Date.now();
  const nowDate = new Date(nowMs);
  const startToday = new Date(
    Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate()),
  ).toISOString();
  const sevenDaysAgo = new Date(nowMs - 7 * 24 * 3600000).toISOString();
  const dayAgo = new Date(nowMs - 24 * 3600000).toISOString();

  // Owner activity is excluded from the login/view counters for a
  // council caller (ownerHiddenSql is '1 = 1' for the owner). Without
  // this, a counter incrementing with no corresponding recent-login
  // or activity row would leak the owner's sign-in/view timing.
  const aggSql = `
SELECT
  (SELECT COUNT(*) FROM students) AS students_total,
  (SELECT COUNT(*) FROM students WHERE status = 'active') AS students_active,
  (SELECT COUNT(*) FROM students WHERE status = 'revoked') AS students_revoked,
  (SELECT COUNT(*) FROM login_events le WHERE le.logged_at >= ? AND ${ownerHiddenSql('le', isOwner)}) AS logins_today,
  (SELECT COUNT(*) FROM login_events le WHERE le.logged_at >= ? AND ${ownerHiddenSql('le', isOwner)}) AS logins_7d,
  (SELECT COUNT(DISTINCT user_id) FROM login_events WHERE role = 'student' AND user_id IS NOT NULL AND logged_at >= ?) AS active_students_7d,
  (SELECT COUNT(*) FROM documents) AS documents_total,
  (SELECT COALESCE(SUM(CASE WHEN kind = 'past_exam' THEN 1 ELSE 0 END), 0) FROM documents) AS docs_past_exam,
  (SELECT COALESCE(SUM(CASE WHEN kind = 'mock_exam' THEN 1 ELSE 0 END), 0) FROM documents) AS docs_mock_exam,
  (SELECT COALESCE(SUM(CASE WHEN kind = 'guide' THEN 1 ELSE 0 END), 0) FROM documents) AS docs_guide,
  (SELECT COALESCE(SUM(CASE WHEN kind = 'notes' THEN 1 ELSE 0 END), 0) FROM documents) AS docs_notes,
  (SELECT COALESCE(SUM(CASE WHEN kind = 'other' THEN 1 ELSE 0 END), 0) FROM documents) AS docs_other,
  (SELECT COUNT(*) FROM document_views dv WHERE dv.viewed_at >= ? AND ${ownerHiddenSql('dv', isOwner)}) AS views_7d,
  (SELECT COUNT(*) FROM activity_events ae WHERE ae.event = 'client_error' AND ae.at >= ? AND ${ownerHiddenActivitySql('ae', isOwner)}) AS client_errors_24h,
  (SELECT COUNT(DISTINCT ud.device_id) FROM user_devices ud WHERE ud.device_id IS NOT NULL AND trim(ud.device_id) <> '' AND ${ownerHiddenSql('ud', isOwner)}) AS devices_total`;
  const agg = await env.DB.prepare(aggSql)
    .bind(startToday, sevenDaysAgo, sevenDaysAgo, sevenDaysAgo, dayAgo)
    .first<StatsAggregateRow>();
  if (!agg) {
    return fail(500, 'Unable to load stats.');
  }

  const flags24 = await computeAbuseFlags(env, isOwner, 24);
  const alertsOpen = flags24.filter((flag) => flag.severity === 2).length;

  const recentWhere = isOwner
    ? '1 = 1'
    : `COALESCE(le.role, u.role, '') <> 'owner' AND ${ownerHiddenSql('le', false)}`;
  const recentSql = `
SELECT
  COALESCE(s.full_name, u.full_name, u.email, '') AS full_name,
  COALESCE(s.email, u.email, '') AS email,
  COALESCE(le.role, u.role, CASE WHEN s.user_id IS NOT NULL THEN 'student' END) AS role_text,
  le.user_id AS user_id,
  le.logged_at AS logged_at,
  le.device_id AS device_id,
  le.browser AS browser,
  le.os AS os,
  le.device_type AS device_type,
  le.ip AS ip,
  le.country AS country,
  le.city AS city,
  le.screen AS screen,
  le.language AS language,
  le.timezone AS timezone,
  le.user_agent AS user_agent
FROM login_events le
LEFT JOIN students s ON s.user_id = le.user_id
LEFT JOIN users u ON u.id = le.user_id
WHERE ${recentWhere}
ORDER BY le.logged_at DESC, le.id DESC
LIMIT 20`;
  const recentResult = await env.DB.prepare(recentSql).all<RecentLoginDbRow>();
  const recent_logins: RecentLogin[] = recentResult.results.map((row) => ({
    full_name: safeReadText(row.full_name, 200) ?? '',
    email: safeReadText(row.email, 254) ?? '',
    role: safeReadText(row.role_text, 32) ?? '',
    logged_at: strOrEmpty(row.logged_at),
    user_id: safeReadText(row.user_id, 64),
    device: toDeviceInfoOrNull(row),
  }));

  return {
    students_total: toCount(agg.students_total),
    students_active: toCount(agg.students_active),
    students_revoked: toCount(agg.students_revoked),
    logins_today: toCount(agg.logins_today),
    logins_7d: toCount(agg.logins_7d),
    active_students_7d: toCount(agg.active_students_7d),
    documents_total: toCount(agg.documents_total),
    documents_by_kind: {
      past_exam: toCount(agg.docs_past_exam),
      mock_exam: toCount(agg.docs_mock_exam),
      guide: toCount(agg.docs_guide),
      notes: toCount(agg.docs_notes),
      other: toCount(agg.docs_other),
    },
    views_7d: toCount(agg.views_7d),
    alerts_open: alertsOpen,
    client_errors_24h: toCount(agg.client_errors_24h),
    devices_total: toCount(agg.devices_total),
    recent_logins,
  };
}

async function listActivity(env: Env, isOwner: boolean, url: URL): Promise<ActivityEvent[]> {
  const userIdRaw = url.searchParams.get('user_id');
  if (userIdRaw !== null && !isUuid(userIdRaw)) {
    fail(400, 'Invalid user_id.');
  }
  const userId = userIdRaw;
  const event = parseEventType(url);
  const severityMin = parseSeverityMin(url);
  const since = parseSince(url);
  const beforeId = parseBeforeId(url);
  const search = parseSearch(url);
  const limit = intParam(url, 'limit', 100, 1, 500, 'Invalid limit.');

  const params: unknown[] = [];
  let sql =
    "SELECT ae.id, ae.at, ae.user_id, ae.email, ae.full_name, ae.role, ae.event, ae.doc_id, ae.doc_title, ae.path, ae.session_id, ae.severity, ae.detail, ae.device_id, ae.browser, ae.os, ae.device_type, ae.ip, ae.country, ae.city, ae.screen, ae.language, ae.timezone, ae.user_agent FROM activity_events ae WHERE 1 = 1 AND " +
    ownerHiddenActivitySql('ae', isOwner);

  if (userId !== null) { sql += ' AND ae.user_id = ?'; params.push(userId); }
  if (event !== null) { sql += ' AND ae.event = ?'; params.push(event); }
  if (severityMin !== null) { sql += ' AND ae.severity >= ?'; params.push(severityMin); }
  if (since !== null) { sql += ' AND ae.at >= ?'; params.push(since); }
  if (beforeId !== null) { sql += ' AND ae.id < ?'; params.push(beforeId); }
  if (search) {
    const pattern = '%' + likeEscape(search.toLowerCase()) + '%';
    sql +=
      " AND (lower(COALESCE(ae.email, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(ae.full_name, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(ae.path, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(ae.ip, '')) LIKE ? ESCAPE '\\')";
    params.push(pattern, pattern, pattern, pattern);
  }
  sql += ' ORDER BY ae.at DESC, ae.id DESC LIMIT ?';
  params.push(limit);

  const result = await env.DB.prepare(sql).bind(...params).all<ActivityDbRow>();
  return result.results.map((row) => {
    const sevRaw = typeof row.severity === 'number' ? row.severity : Number(row.severity ?? 0);
    const severity: 0 | 1 | 2 = sevRaw === 1 ? 1 : sevRaw === 2 ? 2 : 0;
    const eventValue: ActivityEventType =
      typeof row.event === 'string' && ACTIVITY_EVENT_SET.has(row.event)
        ? (row.event as ActivityEventType)
        : 'page';
    return {
      id: toCount(row.id),
      at: strOrEmpty(row.at),
      user_id: safeReadText(row.user_id, 64),
      email: safeReadText(row.email, 254),
      full_name: safeReadText(row.full_name, 200),
      role: safeReadText(row.role, 32),
      event: eventValue,
      doc_id: safeReadText(row.doc_id, 64),
      doc_title: safeReadText(row.doc_title, 500),
      path: safeReadText(row.path, 500),
      session_id: safeReadText(row.session_id, 64),
      severity,
      detail: parseDetail(row.detail),
      device: toDeviceInfo(row),
    };
  });
}

async function listUserDevices(env: Env, isOwner: boolean, userId: string): Promise<UserDeviceRow[]> {
  const sql =
    'SELECT ud.user_id, ud.device_id, ud.first_seen, ud.last_seen, ud.login_count, ud.last_ip, ud.last_country, ud.browser, ud.os, ud.device_type, ud.screen, ud.language, ud.timezone FROM user_devices ud WHERE ud.user_id = ? AND ' +
    ownerHiddenSql('ud', isOwner) +
    ' ORDER BY ud.last_seen DESC, ud.device_id ASC';
  const result = await env.DB.prepare(sql).bind(userId).all<UserDeviceDbRow>();
  return result.results.map((row) => ({
    user_id: safeReadText(row.user_id, 64) ?? '',
    device_id: safeReadText(row.device_id, 128) ?? '',
    first_seen: strOrEmpty(row.first_seen),
    last_seen: strOrEmpty(row.last_seen),
    login_count: toCount(row.login_count),
    last_ip: safeReadText(row.last_ip, 64),
    last_country: safeReadText(row.last_country, 16),
    browser: safeReadText(row.browser, 200),
    os: safeReadText(row.os, 200),
    device_type: deviceTypeOrNull(row.device_type),
    screen: safeReadText(row.screen, 32),
    language: safeReadText(row.language, 32),
    timezone: safeReadText(row.timezone, 64),
  }));
}

function normalizeSegments(segments: readonly string[], url: URL): string[] {
  const raw = segments && segments.length > 0 ? segments : url.pathname.split('/');
  const out = raw
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .filter(Boolean);
  if (out[0] === 'api') {
    out.shift();
  }
  return out;
}

function isInsightsPath(segments: readonly string[]): boolean {
  if (segments[0] !== 'staff') {
    return false;
  }
  if (segments.length === 2) {
    return ['stats', 'activity', 'abuse-flags', 'error-summary', 'pay-guard'].includes(segments[1] ?? '');
  }
  return segments.length === 3 && segments[1] === 'devices';
}

export const handle: RouteHandler = async ({ env, req, url, segments }) => {
  const segs = normalizeSegments(segments, url);
  if (!isInsightsPath(segs)) {
    return null;
  }
  const caller = await requireCaller(env, req, ['council', 'owner']);
  if (req.method !== 'GET') {
    fail(405, 'Method not allowed.');
  }
  const isOwner = caller.role === 'owner';
  const route = segs[1] ?? '';
  if (route === 'stats') {
    return json(200, await getPortalStats(env, isOwner));
  }
  if (route === 'pay-guard') {
    return json(200, await getPayGuardStatus(env));
  }
  if (route === 'activity') {
    return json(200, await listActivity(env, isOwner, url));
  }
  if (route === 'abuse-flags') {
    return json(200, await computeAbuseFlags(env, isOwner, intParam(url, 'hours', 24, 1, 720, 'Invalid hours.')));
  }
  if (route === 'error-summary') {
    return json(200, await computeErrorSummary(env, isOwner, intParam(url, 'hours', 168, 1, 720, 'Invalid hours.')));
  }
  if (route === 'devices') {
    const userId = segs[2] ?? '';
    if (!isUuid(userId)) {
      fail(400, 'Invalid user id.');
    }
    return json(200, await listUserDevices(env, isOwner, userId));
  }
  return null;
};
