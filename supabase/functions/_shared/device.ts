/**
 * Device facts and activity logging for the portal edge functions.
 *
 * `deviceFromRequest` derives display and abuse-detection facts from
 * Cloudflare headers and the client-supplied `ClientInfo` object. The
 * IP it returns is validated as an IPv4 or IPv6 literal and is for
 * display and abuse flags only; rate-limit code keeps trusting only
 * `cf-connecting-ip`.
 *
 * `logActivity` writes through the service-role `log_activity` RPC.
 * It never throws and logs only a sanitised error code, never row
 * contents, credentials, or tokens.
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";

export interface DeviceFacts {
  device_id: string | null;
  ip: string | null;
  country: string | null;
  city: string | null;
  user_agent: string | null;
  browser: string | null;
  os: string | null;
  device_type: "mobile" | "tablet" | "desktop" | "bot" | "unknown";
  screen: string | null;
  language: string | null;
  timezone: string | null;
  session_id: string | null;
}

const CONTROL_PATTERN = /[\u0000-\u001F\u007F-\u009F]/g;
const CONTROL_TEST_PATTERN = /[\u0000-\u001F\u007F-\u009F]/;
const ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const SCREEN_PATTERN = /^\d{2,5}x\d{2,5}$/;
const COUNTRY_PATTERN = /^[A-Z]{2}$/;
const RESERVED_DETAIL_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code: unknown = (error as { code: unknown }).code;
    if (typeof code !== "string") {
      return "unknown";
    }
    const cleaned = code.replace(CONTROL_PATTERN, "").trim().slice(0, 64);
    return cleaned ? cleaned : "unknown";
  }
  return "unknown";
}

function hasLoneSurrogate(value: string): boolean {
  for (const ch of value) {
    const codePoint = ch.codePointAt(0) ?? 0;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Trims, strips control characters, drops lone surrogates (which a
 * JSON parser can produce from `\ud800`-style escapes and which
 * Postgres text/jsonb cannot store), truncates by code points so an
 * astral character is never split in half; empty results become null.
 */
export function cleanText(value: unknown, max: number): string | null {
  if (typeof value !== "string") {
    return null;
  }
  if (!Number.isFinite(max) || max <= 0) {
    return null;
  }
  const cleaned = value.replace(CONTROL_PATTERN, "").trim();
  if (!cleaned) {
    return null;
  }
  const maxCodePoints = Math.floor(max);
  let result = "";
  let count = 0;
  for (const ch of cleaned) {
    const codePoint = ch.codePointAt(0) ?? 0;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      continue;
    }
    if (count >= maxCodePoints) {
      break;
    }
    result += ch;
    count += 1;
  }
  return result ? result : null;
}

/**
 * Keeps only flat primitive values: at most 20 entries, keys up to
 * 40 characters, string values up to 300 characters with control
 * characters stripped. Non-finite numbers become null; nested
 * objects, arrays and other types are dropped. Prototype-related
 * keys (`__proto__`, `constructor`, `prototype`) and keys containing
 * lone surrogates are dropped so a crafted detail object can neither
 * pollute prototypes nor make the downstream jsonb insert fail.
 */
export function cleanDetail(
  value: unknown,
): Record<string, string | number | boolean | null> {
  const result: Record<string, string | number | boolean | null> = {};
  if (!isRecord(value)) {
    return result;
  }

  for (const [rawKey, rawValue] of Object.entries(value)) {
    if (Object.keys(result).length >= 20) {
      break;
    }
    if (
      rawKey.length === 0 ||
      rawKey.length > 40 ||
      CONTROL_TEST_PATTERN.test(rawKey) ||
      RESERVED_DETAIL_KEYS.has(rawKey) ||
      hasLoneSurrogate(rawKey)
    ) {
      continue;
    }

    if (typeof rawValue === "string") {
      result[rawKey] = cleanText(rawValue, 300) ?? "";
    } else if (typeof rawValue === "number") {
      result[rawKey] = Number.isFinite(rawValue) ? rawValue : null;
    } else if (typeof rawValue === "boolean") {
      result[rawKey] = rawValue;
    } else if (rawValue === null) {
      result[rawKey] = null;
    }
  }

  return result;
}

/**
 * Classifies a user-agent string into browser, OS and device type.
 * In-app webviews (Instagram, Facebook, WhatsApp) report as "In-app".
 * Chromium forks that carry their own token (Brave, Yandex, Vivaldi,
 * DuckDuckGo, UC Browser) are recognised before the generic Chrome
 * check. Android reports with its version when the UA carries one.
 */
export function parseUserAgent(ua: string): {
  browser: string | null;
  os: string | null;
  device_type: DeviceFacts["device_type"];
} {
  const raw = typeof ua === "string" ? ua : "";
  if (!raw.trim()) {
    return { browser: null, os: null, device_type: "unknown" };
  }

  const lower = raw.toLowerCase();
  const isFacebookExternalHit = lower.includes("facebookexternalhit");
  const isInApp =
    !isFacebookExternalHit &&
    (lower.includes("instagram") ||
      lower.includes("fbav") ||
      lower.includes("fban") ||
      lower.includes("fb_iab") ||
      lower.includes("whatsapp"));
  const isBot =
    !isInApp &&
    (lower.includes("facebookexternalhit") ||
      lower.includes("bot") ||
      lower.includes("crawler") ||
      lower.includes("spider") ||
      lower.includes("slurp") ||
      lower.includes("headless") ||
      lower.includes("bytespider") ||
      lower.includes("meta-externalagent") ||
      lower.includes("meta-external") ||
      lower.includes("curl/") ||
      lower.includes("wget/") ||
      lower.includes("python-requests") ||
      lower.includes("python-httpx") ||
      lower.includes("okhttp") ||
      lower.includes("go-http-client") ||
      lower.includes("java/") ||
      lower.includes("libwww-perl") ||
      lower.includes("postmanruntime") ||
      lower.includes("insomnia/") ||
      lower.includes("axios/") ||
      lower.includes("node-fetch") ||
      lower.includes("undici") ||
      lower.includes("bingpreview"));

  let browser: string | null = null;
  if (isBot) {
    browser = "Bot";
  } else if (isInApp) {
    browser = "In-app";
  } else if (/samsungbrowser\//i.test(raw)) {
    browser = "Samsung Internet";
  } else if (/\bbrave\//i.test(raw)) {
    browser = "Brave";
  } else if (/\byabrowser\//i.test(raw)) {
    browser = "Yandex";
  } else if (/\bvivaldi\//i.test(raw)) {
    browser = "Vivaldi";
  } else if (/duckduckgo\//i.test(raw)) {
    browser = "DuckDuckGo";
  } else if (/\bucbrowser\//i.test(raw)) {
    browser = "UC Browser";
  } else if (
    /\bedg(?:e|a|ios)?\//i.test(raw) ||
    /\bedge\//i.test(raw)
  ) {
    browser = "Edge";
  } else if (
    /\bopr\//i.test(raw) ||
    /\bopera\b/i.test(raw) ||
    /\bopt\//i.test(raw)
  ) {
    browser = "Opera";
  } else if (/firefox\//i.test(raw) || /fxios\//i.test(raw)) {
    browser = "Firefox";
  } else if (
    /crios\//i.test(raw) ||
    /chrome\//i.test(raw) ||
    /chromium\//i.test(raw)
  ) {
    browser = "Chrome";
  } else if (
    /version\/[^\s]+\s[^ ]*safari\//i.test(raw) ||
    /safari\//i.test(raw)
  ) {
    browser = "Safari";
  }

  const isIpad =
    /\bipad\b/i.test(raw) ||
    (/\bmacintosh\b/i.test(raw) && /\bmobile\//i.test(raw));
  const isIphoneOrPod =
    /\biphone\b/i.test(raw) || /\bipod\b/i.test(raw);

  let os: string | null = null;
  if (/windows phone/i.test(raw)) {
    os = "Windows Phone";
  } else if (isIpad) {
    os = "iPadOS";
  } else if (isIphoneOrPod) {
    os = "iOS";
  } else if (/android/i.test(raw)) {
    const match = /android\s+(\d+(?:\.\d+)*)/i.exec(raw);
    os = match?.[1] ? `Android ${match[1]}` : "Android";
  } else if (/\bcros\b/i.test(raw)) {
    os = "ChromeOS";
  } else if (/windows nt/i.test(raw)) {
    const match = /windows nt\s+(\d+(?:\.\d+)*)/i.exec(raw);
    switch (match?.[1] ?? "") {
      case "10.0":
        os = "Windows 10/11";
        break;
      case "6.3":
        os = "Windows 8.1";
        break;
      case "6.2":
        os = "Windows 8";
        break;
      case "6.1":
        os = "Windows 7";
        break;
      case "6.0":
        os = "Windows Vista";
        break;
      case "5.1":
        os = "Windows XP";
        break;
      default:
        os = "Windows";
        break;
    }
  } else if (/windows/i.test(raw)) {
    os = "Windows";
  } else if (/macintosh|mac os x/i.test(raw)) {
    os = "macOS";
  } else if (/linux/i.test(raw)) {
    os = "Linux";
  }

  let deviceType: DeviceFacts["device_type"];
  if (isBot) {
    deviceType = "bot";
  } else if (isIpad) {
    deviceType = "tablet";
  } else if (/\btablet\b/i.test(raw)) {
    deviceType = "tablet";
  } else if (/android/i.test(raw) && !/\bmobile\b/i.test(raw)) {
    deviceType = "tablet";
  } else if (/\bsm-t\d/i.test(raw)) {
    deviceType = "tablet";
  } else if (isIphoneOrPod) {
    deviceType = "mobile";
  } else if (
    /\bmobile\b/i.test(raw) ||
    /windows phone|blackberry|iemobile|webos|opera mini|opera mobi/i.test(
      raw,
    )
  ) {
    deviceType = "mobile";
  } else if (os !== null || /x11|win32|win64|macintosh/i.test(raw)) {
    deviceType = "desktop";
  } else {
    deviceType = "unknown";
  }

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
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return ID_PATTERN.test(trimmed) ? trimmed : null;
}

function isValidIpv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) {
    return false;
  }
  return parts.every(
    (part) => /^[0-9]{1,3}$/.test(part) && Number(part) <= 255,
  );
}

function isValidIpv6(value: string): boolean {
  let addr = value;
  if (addr.startsWith("[") && addr.endsWith("]")) {
    addr = addr.slice(1, -1);
  }
  if (!addr || addr.length > 45 || addr.includes("%")) {
    return false;
  }
  if (!/^[0-9A-Fa-f:.]+$/.test(addr) || addr.includes(":::")) {
    return false;
  }
  const doubleColonCount = addr.split("::").length - 1;
  if (doubleColonCount > 1) {
    return false;
  }
  const sides = doubleColonCount === 1 ? addr.split("::") : [addr];
  if (sides.length < 1 || sides.length > 2) {
    return false;
  }

  let groups = 0;
  for (let sideIndex = 0; sideIndex < sides.length; sideIndex += 1) {
    const side = sides[sideIndex] ?? "";
    if (!side) {
      continue;
    }
    const segments = side.split(":");
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index] ?? "";
      if (!segment) {
        return false;
      }
      const isLastSegment =
        sideIndex === sides.length - 1 && index === segments.length - 1;
      if (segment.includes(".")) {
        if (!isLastSegment || !isValidIpv4(segment)) {
          return false;
        }
        groups += 2;
      } else {
        if (!/^[0-9A-Fa-f]{1,4}$/.test(segment)) {
          return false;
        }
        groups += 1;
      }
    }
  }

  // With `::` compression at least one group is elided, so at most
  // seven explicit groups may appear; without it exactly eight
  // groups (an embedded IPv4 tail counting as two) are required.
  return doubleColonCount === 1 ? groups <= 7 : groups === 8;
}

/**
 * Returns the value only when it is a well-formed IPv4 or IPv6
 * literal. Bracketed IPv6 (`[::1]`) is unbracketed and IPv6 output
 * is lower-cased so equal addresses cannot fork abuse-flag buckets
 * by case. Anything else — hostnames, ports, zone ids, garbage —
 * becomes null instead of being stored as if it were an address.
 */
function cleanIp(value: unknown): string | null {
  const cleaned = cleanText(value, 64);
  if (!cleaned) {
    return null;
  }
  let candidate = cleaned;
  if (candidate.startsWith("[") && candidate.endsWith("]")) {
    candidate = candidate.slice(1, -1);
  }
  if (isValidIpv4(candidate)) {
    return candidate;
  }
  if (isValidIpv6(candidate)) {
    return candidate.toLowerCase();
  }
  return null;
}

/**
 * Builds device facts from request headers plus the optional client
 * object (`ClientInfo`). Device and session identifiers are accepted
 * only when they match the id pattern, from the client object first
 * and then from the `x-device-id` / `x-session-id` headers.
 */
export function deviceFromRequest(
  req: Request,
  client?: unknown,
): DeviceFacts {
  const forwardedFor = headerValue(req, "x-forwarded-for")?.split(",")[0];
  const ip =
    cleanIp(headerValue(req, "cf-connecting-ip")) ?? cleanIp(forwardedFor);

  const countryRaw =
    cleanText(headerValue(req, "cf-ipcountry"), 10)?.toUpperCase() ?? null;
  const country =
    countryRaw &&
    COUNTRY_PATTERN.test(countryRaw) &&
    countryRaw !== "XX" &&
    countryRaw !== "T1"
      ? countryRaw
      : null;

  const cityHeader = headerValue(req, "cf-ipcity");
  let cityDecoded: string | null = cityHeader;
  if (cityHeader) {
    try {
      cityDecoded = decodeURIComponent(cityHeader);
    } catch {
      cityDecoded = cityHeader;
    }
  }
  const city = cleanText(cityDecoded, 120);

  const userAgent = cleanText(headerValue(req, "user-agent"), 300);
  const parsed = parseUserAgent(userAgent ?? "");

  const clientRecord = isRecord(client) ? client : null;
  const deviceId =
    validId(clientRecord?.device_id) ??
    validId(headerValue(req, "x-device-id"));
  const sessionId =
    validId(clientRecord?.session_id) ??
    validId(headerValue(req, "x-session-id"));

  const screenRaw = cleanText(clientRecord?.screen, 32);
  const screen =
    screenRaw && SCREEN_PATTERN.test(screenRaw) ? screenRaw : null;
  const language = cleanText(clientRecord?.language, 20);
  const timezone = cleanText(clientRecord?.timezone, 64);

  return {
    device_id: deviceId,
    ip,
    country,
    city,
    user_agent: userAgent,
    browser: parsed.browser,
    os: parsed.os,
    device_type: parsed.device_type,
    screen,
    language,
    timezone,
    session_id: sessionId,
  };
}

/**
 * Writes activity rows through `log_activity` (which itself accepts
 * at most the first 50 rows). Failures are swallowed after logging
 * only a sanitised error code, so tracking can never break or block
 * the response the caller is producing.
 */
export async function logActivity(
  admin: SupabaseClient,
  rows: Record<string, unknown>[],
): Promise<void> {
  if (!Array.isArray(rows) || rows.length === 0) {
    return;
  }

  try {
    const { error } = await admin.rpc("log_activity", {
      p_rows: rows.slice(0, 50),
    });
    if (error) {
      console.error("log_activity_failed", { code: errorCode(error) });
    }
  } catch {
    console.error("log_activity_failed", { code: "unknown" });
  }
}
