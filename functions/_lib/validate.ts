/**
 * Shared input validators. All functions are total: untrusted shapes
 * return null/false instead of throwing, so routes can funnel every
 * failure into the one generic error response.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_PATTERN = /[\u0000-\u001F\u007F-\u009F\u180E\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;

export function isUuid(v: unknown): v is string {
  return typeof v === 'string' && UUID_PATTERN.test(v);
}

/**
 * NFC-normalizes, trims and lowercases an email, then checks: 3-254
 * chars, exactly one @, a 1-64 char local part with no leading,
 * trailing or consecutive dots, and a domain of dot-separated labels
 * (1-63 chars, alphanumerics/hyphens, no leading/trailing hyphen)
 * ending in an alphabetic TLD of at least 2 chars.
 */
export function normalizeEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const email = v.normalize('NFC').trim().toLowerCase();
  if (email.length < 3 || email.length > 254 || /[\s\u0000-\u001F\u007F]/.test(email)) return null;
  const atIndex = email.indexOf('@');
  if (atIndex <= 0 || atIndex !== email.lastIndexOf('@')) return null;
  const local = email.slice(0, atIndex);
  const domain = email.slice(atIndex + 1);
  if (
    local.length > 64 ||
    local.startsWith('.') ||
    local.endsWith('.') ||
    local.includes('..') ||
    !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/.test(local)
  ) return null;
  if (
    domain.length < 3 ||
    domain.length > 253 ||
    !domain.includes('.') ||
    domain.startsWith('.') ||
    domain.endsWith('.') ||
    domain.includes('..')
  ) return null;
  const labels = domain.split('.');
  const badLabel = labels.some((label) =>
    label.length < 1 || label.length > 63 || !/^[a-z0-9-]+$/.test(label) ||
    label.startsWith('-') || label.endsWith('-'));
  if (badLabel || !/^[a-z]{2,}$/.test(labels[labels.length - 1] ?? '')) return null;
  return email;
}

/**
 * NFC-normalizes and trims a string, bounds its length inclusively
 * and rejects control characters plus bidi/format controls (so
 * internal tabs, newlines and visual-reordering marks fail).
 */
export function cleanString(v: unknown, min: number, max: number): string | null {
  if (typeof v !== 'string' || !Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < min) {
    return null;
  }
  const cleaned = v.normalize('NFC').trim();
  return cleaned.length >= min && cleaned.length <= max && !CONTROL_PATTERN.test(cleaned) ? cleaned : null;
}

/**
 * Parses an integer from a number or a decimal string (query params
 * arrive as strings) and bounds it inclusively. Floats, exponent
 * notation and booleans return null.
 */
export function intInRange(v: unknown, min: number, max: number): number | null {
  if (!Number.isInteger(min) || !Number.isInteger(max) || min > max) return null;
  let parsed: number | null = null;
  if (typeof v === 'number') {
    parsed = Number.isInteger(v) ? v : null;
  } else if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) {
    const candidate = Number(v.trim());
    parsed = Number.isSafeInteger(candidate) ? candidate : null;
  }
  return parsed !== null && parsed >= min && parsed <= max ? parsed : null;
}

export function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  return typeof v === 'string' && allowed.includes(v as T) ? (v as T) : null;
}

/** Escapes \, % and _ for a SQL LIKE ... ESCAPE '\' pattern; pair with bound parameters. */
export function likeEscape(s: string): string {
  return s.replace(/[\\%_]/g, '\\$&');
}
