/**
 * WebCrypto-only helpers (Workers, Deno tests and Node/vitest alike).
 * Passwords: PBKDF2-SHA256, 100000 iterations, 16-byte salt, 32-byte
 * key, stored pbkdf2$100000$<salt b64>$<hash b64>. Access codes: only
 * hex(HMAC-SHA256(ACCESS_CODE_PEPPER, upper(trim(code)))) is stored;
 * plain codes are never stored or logged. Generated codes use the
 * 31-char alphabet below (no confusables) with rejection sampling:
 * bytes >= 248 are discarded so every symbol is equiprobable.
 */

import type { Env } from './env';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const REJECTION_LIMIT = 248; // 31 * 8
const PBKDF2_ITERATIONS = 100000;
const PBKDF2_SALT_BYTES = 16;
const PBKDF2_KEY_BYTES = 32;
// Cloudflare Workers WebCrypto refuses PBKDF2 above 100000 iterations (NotSupportedError).
const MAX_VERIFY_ITERATIONS = 100000;
const MAX_RANDOM_BYTES = 1024 * 1024;
const MAX_PASSWORD_LENGTH = 8192;
const textEncoder = new TextEncoder();

export function uuid(): string {
  return crypto.randomUUID();
}

export function randomBytes(n: number): Uint8Array {
  if (!Number.isInteger(n) || n < 0 || n > MAX_RANDOM_BYTES) {
    throw new RangeError('randomBytes length is out of range');
  }
  const out = new Uint8Array(n);
  // crypto.getRandomValues caps each call at 65536 bytes.
  for (let offset = 0; offset < n; offset += 65536) {
    out.set(crypto.getRandomValues(new Uint8Array(Math.min(n - offset, 65536))), offset);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function b64url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/g, '');
}

/** Decodes standard or url-safe base64 (padding optional); null on any malformed input. */
function decodeBase64(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+\/_-]*={0,2}$/.test(value)) return null;
  const unpadded = value.replace(/=+$/g, '');
  if (unpadded.length % 4 === 1) return null;
  const standard = unpadded.replaceAll('-', '+').replaceAll('_', '/');
  const padded = standard.padEnd(Math.ceil(standard.length / 4) * 4, '=');
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

export function fromB64url(s: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(s)) throw new Error('Invalid base64url input');
  const bytes = decodeBase64(s);
  if (bytes === null) throw new Error('Invalid base64url input');
  return bytes;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(input));
  return bytesToHex(new Uint8Array(digest));
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', textEncoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, textEncoder.encode(message));
  return bytesToHex(new Uint8Array(signature));
}

/**
 * A personal code is XXXX-XXXX-XXXX. People paste it with spaces, without hyphens, in lower case or with
 * invisible characters; bring any of those back to the stored form (other lengths only lose separators).
 */
export function canonicalizeAccessCode(input: string): string {
  const cleaned = input
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
  return cleaned.length === 12 ? `${cleaned.slice(0, 4)}-${cleaned.slice(4, 8)}-${cleaned.slice(8, 12)}` : cleaned;
}

export async function accessCodeLookup(env: Env, code: string): Promise<string> {
  if (typeof code !== 'string') {
    throw new Error('Access code must be text');
  }
  const pepper = env.ACCESS_CODE_PEPPER;
  if (typeof pepper !== 'string' || !pepper.trim()) {
    throw new Error('ACCESS_CODE_PEPPER is not configured');
  }
  return hmacHex(pepper, code.trim().toUpperCase());
}

function randomCode(length: number): string {
  let out = '';
  while (out.length < length) {
    for (const byte of randomBytes(32)) {
      if (byte < REJECTION_LIMIT && out.length < length) {
        out += CODE_ALPHABET[byte % CODE_ALPHABET.length];
      }
    }
  }
  return out;
}

export function generateAccessCode(): string {
  const raw = randomCode(12);
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

export function generateViewCode(): string {
  return randomCode(8);
}

export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== 'string' || password.length > MAX_PASSWORD_LENGTH) {
    throw new RangeError('password is out of range');
  }
  const salt = randomBytes(PBKDF2_SALT_BYTES);
  const material = await crypto.subtle.importKey(
    'raw', textEncoder.encode(password), { name: 'PBKDF2' }, false, ['deriveBits'],
  );
  const derived = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ITERATIONS },
    material, PBKDF2_KEY_BYTES * 8,
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(new Uint8Array(derived))}`;
}

/**
 * Verifies a password against pbkdf2$<iterations>$<salt b64>$<hash
 * b64>. Iteration count and key length come from the stored value
 * (bounded) so bootstrap-script hashes stay verifiable. Malformed
 * stored values return false; this never throws.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (
    typeof password !== 'string' ||
    password.length > MAX_PASSWORD_LENGTH ||
    typeof stored !== 'string'
  ) {
    return false;
  }
  try {
    const parts = stored.split('$');
    if (parts.length !== 4) return false;
    const [scheme, iterationsText, saltText, hashText] = parts;
    if (scheme !== 'pbkdf2' || !iterationsText || !saltText || !hashText) return false;
    if (!/^\d+$/.test(iterationsText)) return false;
    const iterations = Number(iterationsText);
    if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > MAX_VERIFY_ITERATIONS) {
      return false;
    }
    const salt = decodeBase64(saltText);
    const expected = decodeBase64(hashText);
    if (!salt?.length || !expected?.length || salt.length > 1024 || expected.length > 1024) return false;
    const material = await crypto.subtle.importKey(
      'raw', textEncoder.encode(password), { name: 'PBKDF2' }, false, ['deriveBits'],
    );
    const derived = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
      material, expected.length * 8,
    );
    return timingSafeEqual(bytesToHex(new Uint8Array(derived)), bytesToHex(expected));
  } catch {
    return false;
  }
}

/**
 * Constant-time comparison: the loop always runs to the longer
 * length and folds the length difference into the accumulator, so
 * there is no early exit to branch on. Out-of-range positions read
 * as 0 explicitly (never relying on charCodeAt returning NaN).
 */
export function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const left = i < a.length ? a.charCodeAt(i) : 0;
    const right = i < b.length ? b.charCodeAt(i) : 0;
    diff |= left ^ right;
  }
  return diff === 0;
}
