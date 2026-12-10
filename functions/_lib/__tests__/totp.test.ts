import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode, decryptSecret, encryptSecret, newTotpSecret, otpauthUri, verifyTotp } from '../totp';
import type { Env } from '../env';

const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // ASCII "12345678901234567890"

describe('totp', () => {
  it('base32 round-trips and matches the RFC secret', () => {
    expect(new TextDecoder().decode(base32Decode(RFC_SECRET))).toBe('12345678901234567890');
    expect(base32Encode(new TextEncoder().encode('12345678901234567890'))).toBe(RFC_SECRET);
    const s = newTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Encode(base32Decode(s))).toBe(s);
  });
  it('accepts the RFC 6238 vector (time 59 s -> 287082) and refuses a replay', async () => {
    expect(await verifyTotp(RFC_SECRET, '287082', 0, 59_000)).toBe(1);
    expect(await verifyTotp(RFC_SECRET, '287082', 1, 59_000)).toBeNull();
  });
  it('allows one step of clock drift and refuses wrong or malformed codes', async () => {
    expect(await verifyTotp(RFC_SECRET, '287082', 0, 59_000 + 30_000)).toBe(1);
    expect(await verifyTotp(RFC_SECRET, '287082', 0, 59_000 + 120_000)).toBeNull();
    expect(await verifyTotp(RFC_SECRET, '000000', 0, 59_000)).toBeNull();
    expect(await verifyTotp(RFC_SECRET, '12345', 0, 59_000)).toBeNull();
    expect(await verifyTotp(RFC_SECRET, 'abcdef', 0, 59_000)).toBeNull();
  });
  it('encrypts the stored secret and builds an authenticator link', async () => {
    const env = { SESSION_SECRET: 'x'.repeat(40) } as unknown as Env;
    const enc = await encryptSecret(env, RFC_SECRET);
    expect(enc).not.toContain(RFC_SECRET);
    expect(await decryptSecret(env, enc)).toBe(RFC_SECRET);
    expect(otpauthUri('a@b.co', RFC_SECRET)).toContain(`secret=${RFC_SECRET}`);
  });
});
