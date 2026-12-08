/**
 * Device facts, UA parsing, soft device allowance and login-device
 * recording. recordLoginDevice never throws (bookkeeping on an
 * already-successful sign-in); failures log a sanitised code only.
 * Stored text has angle brackets and bidirectional-override
 * controls stripped (cleanText), so a value captured here is safe
 * to render in a staff surface even if that surface ever sinks HTML.
 */
import type { Env, Role } from './env';

export interface DeviceFacts {
  device_id: string | null;
  ip: string | null;
  country: string | null;
  city: string | null;
  user_agent: string | null;
  browser: string | null;
  os: string | null;
  device_type: 'mobile' | 'tablet' | 'desktop' | 'bot' | 'unknown';
  screen: string | null;
  language: string | null;
  timezone: string | null;
  session_id: string | null;
}

export interface DevicePolicyResult {
  level: 'ok' | 'warn' | 'block';
  devices: number;
  isNew: boolean;
}

type DbRow = Record<string, unknown>;

const CONTROL_PATTERN = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/g;
const CONTROL_TEST_PATTERN = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/;
const ANGLE_PATTERN = /[<>]/g;
const ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const SCREEN_PATTERN = /^\d{2,5}x\d{2,5}$/;
const COUNTRY_PATTERN = /^[A-Z]{2}$/;
const DEVICE_TYPE_VALUES: readonly DeviceFacts['device_type'][] = ['mobile', 'tablet', 'desktop', 'bot', 'unknown'];
const RESERVED_DETAIL_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function trimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const t = value.trim();
  return t ? t : null;
}

/** Sanitised log code only — never a message that could embed bound values. */
export function errorCodeForLog(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code: unknown = (error as { code: unknown }).code;
    if (typeof code === 'number' && Number.isFinite(code)) return String(code);
    if (typeof code === 'string') {
      const cleaned = code.replace(CONTROL_PATTERN, '').trim().slice(0, 64);
      return cleaned ? cleaned : 'unknown';
    }
    return 'unknown';
  }
  if (error instanceof Error && error.name && error.name !== 'Error') {
    const cleaned = error.name.replace(CONTROL_PATTERN, '').trim().slice(0, 64);
    return cleaned ? cleaned : 'unknown';
  }
  return 'unknown';
}

function hasLoneSurrogate(value: string): boolean {
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0xd800 && cp <= 0xdfff) return true;
  }
  return false;
}

function asCount(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return 0;
}

/** Trims, strips controls, bidi overrides and angle brackets, truncates by code points. */
export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || !Number.isFinite(max) || max <= 0) return null;
  const cleaned = value.replace(CONTROL_PATTERN, '').replace(ANGLE_PATTERN, '').trim();
  if (!cleaned) return null;
  const result = [...cleaned]
    .filter((ch) => {
      const cp = ch.codePointAt(0) ?? 0;
      return cp < 0xd800 || cp > 0xdfff;
    })
    .slice(0, Math.floor(max))
    .join('');
  return result ? result : null;
}

export function cleanDetail(value: unknown): Record<string, string | number | boolean | null> {
  const result: Record<string, string | number | boolean | null> = {};
  if (!isRecord(value)) return result;
  for (const [rawKey, rawValue] of Object.entries(value)) {
    if (Object.keys(result).length >= 20) break;
    if (
      rawKey.length === 0 || rawKey.length > 40 || CONTROL_TEST_PATTERN.test(rawKey) ||
      /[<>"]/.test(rawKey) ||
      RESERVED_DETAIL_KEYS.has(rawKey) || hasLoneSurrogate(rawKey)
    ) continue;
    if (typeof rawValue === 'string') result[rawKey] = cleanText(rawValue, 300) ?? '';
    else if (typeof rawValue === 'number') result[rawKey] = Number.isFinite(rawValue) ? rawValue : null;
    else if (typeof rawValue === 'boolean') result[rawKey] = rawValue;
    else if (rawValue === null) result[rawKey] = null;
  }
  return result;
}

export function parseUserAgent(ua: string): {
  browser: string | null;
  os: string | null;
  device_type: DeviceFacts['device_type'];
} {
  const raw = typeof ua === 'string' ? ua.slice(0, 2048) : '';
  if (!raw.trim()) return { browser: null, os: null, device_type: 'unknown' };
  const lower = raw.toLowerCase();
  const isFacebookExternalHit = lower.includes('facebookexternalhit');
  const isInApp = !isFacebookExternalHit &&
    ['instagram', 'fbav', 'fban', 'fb_iab', 'whatsapp'].some((s) => lower.includes(s));
  const isBot = !isInApp && [
    'facebookexternalhit', 'bot', 'crawler', 'spider', 'slurp', 'headless', 'bytespider',
    'meta-externalagent', 'meta-external', 'curl/', 'wget/', 'python-requests', 'python-httpx',
    'okhttp', 'go-http-client', 'java/', 'libwww-perl', 'postmanruntime', 'insomnia/',
    'axios/', 'node-fetch', 'undici', 'bingpreview',
  ].some((s) => lower.includes(s));

  let browser: string | null = null;
  if (isBot) browser = 'Bot';
  else if (isInApp) browser = 'In-app';
  else if (/samsungbrowser\//i.test(raw)) browser = 'Samsung Internet';
  else if (/\bbrave\//i.test(raw)) browser = 'Brave';
  else if (/\byabrowser\//i.test(raw)) browser = 'Yandex';
  else if (/\bvivaldi\//i.test(raw)) browser = 'Vivaldi';
  else if (/duckduckgo\//i.test(raw)) browser = 'DuckDuckGo';
  else if (/\bucbrowser\//i.test(raw)) browser = 'UC Browser';
  else if (/\bedg(?:e|a|ios)?\//i.test(raw) || /\bedge\//i.test(raw)) browser = 'Edge';
  else if (/\bopr\//i.test(raw) || /\bopera\b/i.test(raw) || /\bopt\//i.test(raw)) browser = 'Opera';
  else if (/firefox\//i.test(raw) || /fxios\//i.test(raw)) browser = 'Firefox';
  else if (/crios\//i.test(raw) || /chrome\//i.test(raw) || /chromium\//i.test(raw)) browser = 'Chrome';
  else if (/version\/[^\s]+\s[^ ]*safari\//i.test(raw) || /safari\//i.test(raw)) browser = 'Safari';

  const isIpad = /\bipad\b/i.test(raw) || (/\bmacintosh\b/i.test(raw) && /\bmobile\//i.test(raw));
  const isIphoneOrPod = /\biphone\b/i.test(raw) || /\bipod\b/i.test(raw);

  let os: string | null = null;
  if (/windows phone/i.test(raw)) os = 'Windows Phone';
  else if (isIpad) os = 'iPadOS';
  else if (isIphoneOrPod) os = 'iOS';
  else if (/android/i.test(raw)) {
    const match = /android\s+(\d+(?:\.\d+)*)/i.exec(raw);
    os = match?.[1] ? `Android ${match[1]}` : 'Android';
  } else if (/\bcros\b/i.test(raw)) os = 'ChromeOS';
  else if (/windows nt/i.test(raw)) {
    const match = /windows nt\s+(\d+(?:\.\d+)*)/i.exec(raw);
    const win: Record<string, string> = {
      '10.0': 'Windows 10/11', '6.3': 'Windows 8.1', '6.2': 'Windows 8',
      '6.1': 'Windows 7', '6.0': 'Windows Vista', '5.1': 'Windows XP',
    };
    os = win[match?.[1] ?? ''] ?? 'Windows';
  } else if (/windows/i.test(raw)) os = 'Windows';
  else if (/macintosh|mac os x/i.test(raw)) os = 'macOS';
  else if (/linux/i.test(raw)) os = 'Linux';

  let deviceType: DeviceFacts['device_type'];
  if (isBot) deviceType = 'bot';
  else if (isIpad) deviceType = 'tablet';
  else if (/\btablet\b/i.test(raw)) deviceType = 'tablet';
  else if (/android/i.test(raw) && !/\bmobile\b/i.test(raw)) deviceType = 'tablet';
  else if (/\bsm-t\d/i.test(raw)) deviceType = 'tablet';
  else if (isIphoneOrPod) deviceType = 'mobile';
  else if (/\bmobile\b/i.test(raw) || /windows phone|blackberry|iemobile|webos|opera mini|opera mobi/i.test(raw)) deviceType = 'mobile';
  else if (os !== null || /x11|win32|win64|macintosh/i.test(raw)) deviceType = 'desktop';
  else deviceType = 'unknown';

  return { browser, os, device_type: deviceType };
}

function headerValue(req: Request, name: string): string | null {
  try {
    return req.headers.get(name);
  } catch {
    return null;
  }
}

function validId(value: unknown): string | null {
  const trimmed = trimmedString(value);
  return trimmed && ID_PATTERN.test(trimmed) ? trimmed : null;
}

/** Stored-id check for direct recordLoginDevice callers (charset + bound). */
function storedId(value: string | null): string | null {
  return value && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}

function isValidIpv4(value: string): boolean {
  const parts = value.split('.');
  return parts.length === 4 && parts.every((p) => /^[0-9]{1,3}$/.test(p) && Number(p) <= 255);
}

function isValidIpv6(value: string): boolean {
  let addr = value;
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
  if (!addr || addr.length > 45 || addr.includes('%')) return false;
  if (!/^[0-9A-Fa-f:.]+$/.test(addr) || addr.includes(':::')) return false;
  const doubleColonCount = addr.split('::').length - 1;
  if (doubleColonCount > 1) return false;
  const sides = doubleColonCount === 1 ? addr.split('::') : [addr];
  let groups = 0;
  for (const [sideIndex, side] of sides.entries()) {
    if (!side) continue;
    const segments = side.split(':');
    for (const [index, segment] of segments.entries()) {
      if (!segment) return false;
      const isLast = sideIndex === sides.length - 1 && index === segments.length - 1;
      if (segment.includes('.')) {
        if (!isLast || !isValidIpv4(segment)) return false;
        groups += 2;
      } else {
        if (!/^[0-9A-Fa-f]{1,4}$/.test(segment)) return false;
        groups += 1;
      }
    }
  }
  // With :: at least one group is elided; without, exactly 8 (IPv4 tail = 2).
  return doubleColonCount === 1 ? groups <= 7 : groups === 8;
}

/** Validated IP literal (IPv4, or lowercased IPv6 without brackets), else null. */
export function cleanIp(value: unknown): string | null {
  const cleaned = cleanText(value, 64);
  if (!cleaned) return null;
  const candidate = cleaned.startsWith('[') && cleaned.endsWith(']') ? cleaned.slice(1, -1) : cleaned;
  if (isValidIpv4(candidate)) return candidate;
  if (isValidIpv6(candidate)) return candidate.toLowerCase();
  return null;
}

export function deviceFromRequest(req: Request, client?: unknown): DeviceFacts {
  const ip = cleanIp(headerValue(req, 'cf-connecting-ip')) ?? cleanIp(headerValue(req, 'x-forwarded-for')?.split(',')[0]);
  const countryRaw = cleanText(headerValue(req, 'cf-ipcountry'), 10)?.toUpperCase() ?? null;
  const country = countryRaw && COUNTRY_PATTERN.test(countryRaw) && countryRaw !== 'XX' && countryRaw !== 'T1' ? countryRaw : null;
  const cityHeader = headerValue(req, 'cf-ipcity');
  let cityDecoded: string | null = cityHeader;
  if (cityHeader) {
    try {
      cityDecoded = decodeURIComponent(cityHeader);
    } catch {
      cityDecoded = cityHeader;
    }
  }
  const userAgent = cleanText(headerValue(req, 'user-agent'), 300);
  const parsed = parseUserAgent(userAgent ?? '');
  const clientRecord = isRecord(client) ? client : null;
  const screenRaw = cleanText(clientRecord?.screen, 32);
  return {
    device_id: validId(clientRecord?.device_id) ?? validId(headerValue(req, 'x-device-id')),
    ip,
    country,
    city: cleanText(cityDecoded, 120),
    user_agent: userAgent,
    browser: parsed.browser,
    os: parsed.os,
    device_type: parsed.device_type,
    screen: screenRaw && SCREEN_PATTERN.test(screenRaw) ? screenRaw : null,
    language: cleanText(clientRecord?.language, 20),
    timezone: cleanText(clientRecord?.timezone, 64),
    session_id: validId(clientRecord?.session_id) ?? validId(headerValue(req, 'x-session-id')),
  };
}

export async function devicePolicy(env: Env, userId: string, deviceId: string | null): Promise<DevicePolicyResult> {
  const cleanUserId = trimmedString(userId) ?? '';
  if (!cleanUserId) return { level: 'ok', devices: 0, isNew: false };
  const cleanDeviceId = trimmedString(deviceId) ?? '';
  const cutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const countRow = await env.DB.prepare(
    `SELECT COUNT(DISTINCT device_id) AS n
       FROM user_devices
       WHERE user_id = ?
         AND device_id IS NOT NULL
         AND TRIM(device_id) <> ''
         AND last_seen > ?`,
  ).bind(cleanUserId, cutoff).first<DbRow>();
  const devices = asCount(countRow?.['n']);
  if (!cleanDeviceId) return { level: 'ok', devices, isNew: false };
  const knownRow = await env.DB.prepare(
    `SELECT 1 AS found
       FROM user_devices
       WHERE user_id = ? AND device_id = ? AND last_seen > ?
       LIMIT 1`,
  ).bind(cleanUserId, cleanDeviceId, cutoff).first<DbRow>();
  const isNew = !knownRow;
  const projected = devices + (isNew ? 1 : 0);
  const level: DevicePolicyResult['level'] =
    isNew && projected >= 6 ? 'block' : isNew && (projected === 4 || projected === 5) ? 'warn' : 'ok';
  return { level, devices: projected, isNew };
}

export async function recordLoginDevice(env: Env, userId: string, role: Role, device: DeviceFacts): Promise<void> {
  try {
    const cleanUserId = trimmedString(userId) ?? '';
    if (!cleanUserId) return;
    const facts: DeviceFacts = {
      device_id: cleanText(device?.device_id, 500),
      ip: cleanText(device?.ip, 500),
      country: cleanText(device?.country, 500),
      city: cleanText(device?.city, 500),
      user_agent: cleanText(device?.user_agent, 500),
      browser: cleanText(device?.browser, 500),
      os: cleanText(device?.os, 500),
      device_type: typeof device?.device_type === 'string' && DEVICE_TYPE_VALUES.includes(device.device_type) ? device.device_type : 'unknown',
      screen: cleanText(device?.screen, 500),
      language: cleanText(device?.language, 500),
      timezone: cleanText(device?.timezone, 500),
      session_id: cleanText(device?.session_id, 500),
    };
    // Defence in depth for direct callers: deviceFromRequest already
    // enforces these shapes, but a caller that built DeviceFacts by
    // hand must not store an arbitrary device_id/IP/country/screen
    // into the staff-visible login/device tables.
    facts.device_id = storedId(facts.device_id);
    facts.session_id = storedId(facts.session_id);
    facts.ip = cleanIp(facts.ip);
    const countryRaw = facts.country ? facts.country.toUpperCase() : null;
    facts.country = countryRaw && COUNTRY_PATTERN.test(countryRaw) && countryRaw !== 'XX' && countryRaw !== 'T1' ? countryRaw : null;
    facts.screen = facts.screen && SCREEN_PATTERN.test(facts.screen) ? facts.screen : null;
    const now = new Date().toISOString();
    const deviceCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();

    let resolvedEmail: string | null = null;
    let resolvedFullName: string | null = null;
    let resolvedRole: string | null = null;
    try {
      const identity = await env.DB.prepare(
        `SELECT u.email AS email, u.full_name AS full_name, u.role AS role,
                s.email AS student_email, s.full_name AS student_name,
                s.user_id AS student_user_id
           FROM users u
           LEFT JOIN students s ON s.user_id = u.id
           WHERE u.id = ?`,
      ).bind(cleanUserId).first<DbRow>();
      if (identity) {
        const userRole = trimmedString(identity['role'])?.toLowerCase();
        resolvedEmail = trimmedString(identity['student_email']) ?? trimmedString(identity['email']);
        resolvedFullName = trimmedString(identity['student_name']) ?? trimmedString(identity['full_name']) ?? resolvedEmail;
        if (userRole === 'owner' || userRole === 'council' || userRole === 'student') resolvedRole = userRole;
        else if (trimmedString(identity['student_user_id'])) resolvedRole = 'student';
      }
    } catch (error) {
      console.error('device_record_identity_failed', { code: errorCodeForLog(error) });
    }
    const fallbackRole = role === 'owner' || role === 'council' || role === 'student' ? role : null;
    const effectiveRole = resolvedRole ?? fallbackRole;

    // Severity decided before the upsert below.
    let severity = 0;
    if (facts.device_id) {
      const thisDevice = await env.DB.prepare('SELECT 1 AS found FROM user_devices WHERE user_id = ? AND device_id = ? LIMIT 1')
        .bind(cleanUserId, facts.device_id).first<DbRow>();
      if (!thisDevice) {
        const otherDevice = await env.DB.prepare(
          `SELECT 1 AS found FROM user_devices
            WHERE user_id = ?
              AND device_id IS NOT NULL
              AND TRIM(device_id) <> ''
              AND device_id <> ?
            LIMIT 1`,
        ).bind(cleanUserId, facts.device_id).first<DbRow>();
        if (otherDevice) severity = 1;
      }
    }

    const statements: D1PreparedStatement[] = [];
    statements.push(
      env.DB.prepare(
        `INSERT INTO login_events
           (user_id, role, logged_at, device_id, ip, country, city, browser,
            os, device_type, user_agent, screen, language, timezone)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        cleanUserId, effectiveRole, now, facts.device_id, facts.ip, facts.country, facts.city,
        facts.browser, facts.os, facts.device_type, facts.user_agent, facts.screen, facts.language, facts.timezone,
      ),
    );
    if (facts.device_id) {
      // Race guard for the soft device allowance: the policy check in
      // the sign-in route and this upsert are separate statements, so
      // parallel sign-ins from many new devices could otherwise each
      // pass the check and all become "known" devices. This single
      // INSERT...SELECT...ON CONFLICT statement only establishes a
      // brand-new device while fewer than 5 recent devices exist (the
      // 6th distinct recent device is the block level in
      // devicePolicy); a device already known within 30 days always
      // refreshes. Raced excess devices are therefore not established:
      // their already-minted sessions expire normally and the next
      // sign-in from them is blocked by devicePolicy. Sequential
      // warn/block behaviour is unchanged.
      statements.push(
        env.DB.prepare(
          `INSERT INTO user_devices
             (user_id, device_id, first_seen, last_seen, login_count, last_ip,
              last_country, browser, os, device_type, screen, language, timezone,
              user_agent)
           SELECT ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE (
             EXISTS (
               SELECT 1 FROM user_devices
               WHERE user_id = ? AND device_id = ? AND last_seen > ?
             ) OR (
               SELECT COUNT(DISTINCT device_id) FROM user_devices
               WHERE user_id = ?
                 AND device_id IS NOT NULL
                 AND TRIM(device_id) <> ''
                 AND last_seen > ?
             ) < 5
           )
           ON CONFLICT(user_id, device_id) DO UPDATE SET
             last_seen = excluded.last_seen,
             login_count = user_devices.login_count + 1,
             last_ip = COALESCE(excluded.last_ip, user_devices.last_ip),
             last_country = COALESCE(excluded.last_country, user_devices.last_country),
             browser = COALESCE(excluded.browser, user_devices.browser),
             os = COALESCE(excluded.os, user_devices.os),
             device_type = COALESCE(excluded.device_type, user_devices.device_type),
             screen = COALESCE(excluded.screen, user_devices.screen),
             language = COALESCE(excluded.language, user_devices.language),
             timezone = COALESCE(excluded.timezone, user_devices.timezone),
             user_agent = COALESCE(excluded.user_agent, user_devices.user_agent)`,
        ).bind(
          cleanUserId, facts.device_id, now, now, facts.ip, facts.country, facts.browser,
          facts.os, facts.device_type, facts.screen, facts.language, facts.timezone, facts.user_agent,
          cleanUserId, facts.device_id, deviceCutoff, cleanUserId, deviceCutoff,
        ),
      );
    }
    statements.push(
      env.DB.prepare(
        `INSERT INTO activity_events
           ("at", user_id, email, full_name, role, event, doc_id, doc_title, path,
            session_id, device_id, ip, country, city, user_agent, browser, os,
            device_type, screen, language, timezone, severity, detail)
         VALUES (?, ?, ?, ?, ?, 'login', NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).bind(
        now, cleanUserId, resolvedEmail, resolvedFullName, effectiveRole, facts.session_id, facts.device_id,
        facts.ip, facts.country, facts.city, facts.user_agent, facts.browser, facts.os, facts.device_type,
        facts.screen, facts.language, facts.timezone, severity, '{}',
      ),
    );
    await env.DB.batch(statements);
  } catch (error) {
    console.error('device_record_login_failed', { code: errorCodeForLog(error) });
  }
}
