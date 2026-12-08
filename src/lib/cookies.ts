const DEVICE_COOKIE_NAME = "es_did";
const SESSION_COOKIE_NAME = "es_sid";
const CONSENT_COOKIE_NAME = "es_consent";

const DEVICE_COOKIE_DAYS = 400;
const CONSENT_COOKIE_DAYS = 180;
const GENERATED_ID_LENGTH = 32;
const VALID_ID_PATTERN = /^[A-Za-z0-9_-]{16,64}$/;
const ID_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

// Module-level fallbacks. When a browser refuses to persist cookies
// (private browsing, strict tracking protection, storage full), setCookie
// silently writes nothing; without these caches every getOrCreate* call
// would mint a brand-new device/session id and device tracking, abuse
// flags and the consent banner would all misbehave within one session.
let cachedDeviceId: string | null = null;
let cachedSessionId: string | null = null;
let consentRecordedInMemory = false;

export interface SetCookieOptions {
  days?: number;
  session?: boolean;
}

export function getCookie(name: string): string | null {
  try {
    if (typeof document === "undefined") return null;
    if (!name) return null;

    const prefix = `${name}=`;
    for (const part of document.cookie.split(";")) {
      const trimmed = part.trim();
      if (!trimmed.startsWith(prefix)) continue;

      const rawValue = trimmed.slice(prefix.length);
      try {
        return decodeURIComponent(rawValue);
      } catch {
        return rawValue;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function setCookie(
  name: string,
  value: string,
  options: SetCookieOptions = {},
): void {
  try {
    if (typeof document === "undefined") return;
    if (!name || /[\s;=]/.test(name)) return;

    const segments = [
      `${name}=${encodeURIComponent(value)}`,
      "Path=/",
      "SameSite=Lax",
    ];

    const isHttps =
      typeof window !== "undefined" &&
      window.location.protocol === "https:";
    if (isHttps) segments.push("Secure");

    if (!options.session && typeof options.days === "number") {
      if (Number.isFinite(options.days)) {
        const maxAge = Math.max(0, Math.floor(options.days * 86400));
        segments.push(`Max-Age=${maxAge}`);
      }
    }

    document.cookie = segments.join("; ");
  } catch {
    // Cookies are best-effort in private or restricted browsing contexts.
  }
}

function generateRandomId(length: number = GENERATED_ID_LENGTH): string {
  const bytes = new Uint8Array(length);
  let filled = false;

  try {
    const cryptoObject = globalThis.crypto as Crypto | undefined;
    if (
      cryptoObject &&
      typeof cryptoObject.getRandomValues === "function"
    ) {
      cryptoObject.getRandomValues(bytes);
      filled = true;
    }
  } catch {
    filled = false;
  }

  if (!filled) {
    for (let index = 0; index < length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }

  let result = "";
  for (const byte of bytes) {
    // ID_ALPHABET has exactly 64 entries, so masking cannot bias the result.
    result += ID_ALPHABET[byte & 63];
  }
  return result;
}

function isValidId(value: string | null): value is string {
  return value !== null && VALID_ID_PATTERN.test(value);
}

export function getOrCreateDeviceId(): string {
  const existing = getCookie(DEVICE_COOKIE_NAME);
  if (isValidId(existing)) {
    cachedDeviceId = existing;
    return existing;
  }

  // The cookie could not be persisted earlier in this session; reuse the
  // id minted then instead of presenting a different device every call.
  if (isValidId(cachedDeviceId)) {
    return cachedDeviceId;
  }

  const deviceId = generateRandomId();
  cachedDeviceId = deviceId;
  setCookie(DEVICE_COOKIE_NAME, deviceId, { days: DEVICE_COOKIE_DAYS });
  return deviceId;
}

export function getOrCreateSessionId(): string {
  const existing = getCookie(SESSION_COOKIE_NAME);
  if (isValidId(existing)) {
    cachedSessionId = existing;
    return existing;
  }

  if (isValidId(cachedSessionId)) {
    return cachedSessionId;
  }

  const sessionId = generateRandomId();
  cachedSessionId = sessionId;
  setCookie(SESSION_COOKIE_NAME, sessionId, { session: true });
  return sessionId;
}

export function hasConsentRecord(): boolean {
  if (consentRecordedInMemory) return true;

  const raw = getCookie(CONSENT_COOKIE_NAME);
  if (!raw) return false;

  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return false;

    const record = parsed as Record<string, unknown>;
    if (record.v !== 1) return false;

    // The contract shape is {"v":1,"at":ISO}; anything else (truncated,
    // hand-edited or from an older banner version) is not treated as a
    // recorded choice, so the banner is shown again rather than being
    // suppressed forever by a malformed cookie.
    const at = record.at;
    if (typeof at !== "string" || at.trim().length === 0) return false;
    return !Number.isNaN(Date.parse(at));
  } catch {
    return false;
  }
}

export function recordConsent(): void {
  consentRecordedInMemory = true;
  const payload = JSON.stringify({
    v: 1,
    at: new Date().toISOString(),
  });
  setCookie(CONSENT_COOKIE_NAME, payload, { days: CONSENT_COOKIE_DAYS });
}

export {
  DEVICE_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  CONSENT_COOKIE_NAME,
};
