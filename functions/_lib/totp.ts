/** TOTP (RFC 6238, SHA-1, 6 digits, 30 s) for the staff two-factor step, plus encryption of the stored secret. */
import type { Env } from './env';
import { fromB64url, b64url, randomBytes, timingSafeEqual } from './crypto';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_SECONDS = 30;

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Uint8Array {
  const clean = text.toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

export function newTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

async function hotp(secret: Uint8Array, counter: number): Promise<string> {
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setUint32(4, counter >>> 0);
  new DataView(msg.buffer).setUint32(0, Math.floor(counter / 2 ** 32));
  const key = await crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg));
  const off = mac[19]! & 15;
  const bin = ((mac[off]! & 127) << 24) | (mac[off + 1]! << 16) | (mac[off + 2]! << 8) | mac[off + 3]!;
  return String(bin % 1_000_000).padStart(6, '0');
}

export function totpCounter(nowMs: number = Date.now()): number {
  return Math.floor(nowMs / 1000 / STEP_SECONDS);
}

/** Returns the matching time-step counter (one step either side allowed) or null. A counter at or below `lastCounter` is a replay. */
export async function verifyTotp(secretB32: string, code: string, lastCounter: number, nowMs: number = Date.now()): Promise<number | null> {
  const digits = String(code ?? '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(digits)) return null;
  const secret = base32Decode(secretB32);
  const now = totpCounter(nowMs);
  for (const c of [now, now - 1, now + 1]) {
    if (c <= lastCounter) continue;
    if (timingSafeEqual(await hotp(secret, c), digits)) return c;
  }
  return null;
}

export function otpauthUri(email: string, secretB32: string): string {
  const label = encodeURIComponent(`EduSphere Portal:${email}`);
  return `otpauth://totp/${label}?secret=${secretB32}&issuer=${encodeURIComponent('EduSphere Portal')}&algorithm=SHA1&digits=6&period=30`;
}

async function aesKey(env: Env): Promise<CryptoKey> {
  const raw = new TextEncoder().encode(`totp-secret-key:${env.SESSION_SECRET}`);
  const digest = await crypto.subtle.digest('SHA-256', raw);
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptSecret(env: Env, secretB32: string): Promise<string> {
  const iv = randomBytes(12);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(env), new TextEncoder().encode(secretB32)));
  return `${b64url(iv)}.${b64url(ct)}`;
}

export async function decryptSecret(env: Env, stored: string): Promise<string> {
  const [iv, ct] = stored.split('.');
  if (!iv || !ct) throw new Error('bad secret');
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(iv) }, await aesKey(env), fromB64url(ct));
  return new TextDecoder().decode(plain);
}
