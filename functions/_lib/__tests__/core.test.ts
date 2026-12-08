// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Env } from '../env';
import {
  HttpError,
  assertSameSiteWrite,
  clientIp,
  fail,
  handleError,
  json,
  readJson,
} from '../http';
import {
  accessCodeLookup,
  b64url,
  fromB64url,
  generateAccessCode,
  generateViewCode,
  hashPassword,
  hmacHex,
  randomBytes,
  sha256Hex,
  timingSafeEqual,
  uuid,
  verifyPassword,
} from '../crypto';
import {
  cleanString,
  intInRange,
  isUuid,
  likeEscape,
  normalizeEmail,
  oneOf,
} from '../validate';

const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function envWithPepper(pepper: string): Env {
  return { ACCESS_CODE_PEPPER: pepper } as unknown as Env;
}

function catchHttpError(fn: () => void): HttpError {
  try {
    fn();
  } catch (error) {
    if (error instanceof HttpError) {
      return error;
    }
    throw new Error('Expected an HttpError');
  }
  throw new Error('Expected the function to throw an HttpError');
}

async function catchHttpErrorAsync(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpError) {
      return error;
    }
    throw new Error('Expected an HttpError rejection');
  }
  throw new Error('Expected the promise to reject with an HttpError');
}

function jsonRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost:8788/api/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function decodeStandardBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

function bytesToStandardBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

async function hashWithIterations(
  password: string,
  iterations: number,
  saltBytes: number,
  keyBytes: number,
): Promise<string> {
  const salt = randomBytes(saltBytes);
  const material = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits'],
  );
  const derived = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    material,
    keyBytes * 8,
  );
  return `pbkdf2$${iterations}$${bytesToStandardBase64(salt)}$${bytesToStandardBase64(new Uint8Array(derived))}`;
}

describe('crypto: identifiers and randomness', () => {
  it('uuid returns canonical unique ids', () => {
    const first = uuid();
    const second = uuid();
    expect(first).toMatch(UUID_RE);
    expect(second).toMatch(UUID_RE);
    expect(first).not.toBe(second);
  });

  it('randomBytes returns the requested length, including chunked sizes', () => {
    expect(randomBytes(0)).toHaveLength(0);
    expect(randomBytes(16)).toHaveLength(16);
    expect(randomBytes(70000)).toHaveLength(70000);
    const a = randomBytes(32);
    const b = randomBytes(32);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
  });

  it('randomBytes rejects invalid lengths', () => {
    expect(() => randomBytes(-1)).toThrow(RangeError);
    expect(() => randomBytes(1.5)).toThrow(RangeError);
  });
});

describe('crypto: base64url', () => {
  it('round-trips bytes and uses the url-safe alphabet without padding', () => {
    const bytes = new Uint8Array([251, 255, 0, 128, 64]);
    const encoded = b64url(bytes);
    expect(encoded).not.toContain('+');
    expect(encoded).not.toContain('/');
    expect(encoded).not.toContain('=');
    expect(fromB64url(encoded)).toEqual(bytes);
    expect(b64url(new Uint8Array([]))).toBe('');
    expect(fromB64url('')).toEqual(new Uint8Array([]));
  });

  it('decodes piped and mixed padding forms', () => {
    expect(fromB64url('-_8')).toEqual(new Uint8Array([251, 255]));
    expect(fromB64url('-_8=')).toEqual(new Uint8Array([251, 255]));
  });

  it('rejects invalid base64url input', () => {
    expect(() => fromB64url('abc+')).toThrow();
    expect(() => fromB64url('a')).toThrow();
    expect(() => fromB64url('not valid!')).toThrow();
  });
});

describe('crypto: digests', () => {
  it('sha256Hex matches known vectors', async () => {
    expect(await sha256Hex('')).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(await sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('hmacHex matches RFC 4231 test case 1', async () => {
    const key = '\u000b'.repeat(20);
    expect(await hmacHex(key, 'Hi There')).toBe(
      'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7',
    );
  });

  it('accessCodeLookup trims and uppercases before keying', async () => {
    const env = envWithPepper('test-pepper');
    const a = await accessCodeLookup(env, ' kite-4821-moss ');
    const b = await accessCodeLookup(env, 'KITE-4821-MOSS');
    const c = await accessCodeLookup(env, 'KITE-4821-MOS5');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it('accessCodeLookup fails closed without a pepper', async () => {
    await expect(accessCodeLookup(envWithPepper(''), 'CODE')).rejects.toThrow();
    await expect(accessCodeLookup(envWithPepper('   '), 'CODE')).rejects.toThrow();
  });
});

describe('crypto: generated codes', () => {
  it('generateAccessCode uses XXXX-XXXX-XXXX from the 31-char alphabet', () => {
    const pattern = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{4}$/;
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const code = generateAccessCode();
      expect(code).toMatch(pattern);
      seen.add(code);
      for (const ch of code.replaceAll('-', '')) {
        expect(CODE_ALPHABET).toContain(ch);
        expect('01ILO').not.toContain(ch);
      }
    }
    expect(seen.size).toBeGreaterThan(190);
  });

  it('generateViewCode returns 8 alphabet characters', () => {
    for (let i = 0; i < 100; i += 1) {
      const code = generateViewCode();
      expect(code).toHaveLength(8);
      expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/);
    }
  });
});

describe('crypto: passwords', () => {
  it('hashPassword emits the contract format', async () => {
    const stored = await hashPassword('correct horse battery staple');
    const parts = stored.split('$');
    expect(parts).toHaveLength(4);
    expect(parts[0]).toBe('pbkdf2');
    expect(parts[1]).toBe('100000');
    const saltText = parts[2] ?? '';
    const hashText = parts[3] ?? '';
    expect(decodeStandardBase64(saltText)).toHaveLength(16);
    expect(decodeStandardBase64(hashText)).toHaveLength(32);
  }, 20000);

  it('hashPassword uses a fresh salt per hash', async () => {
    const first = await hashPassword('same-password-123');
    const second = await hashPassword('same-password-123');
    expect(first).not.toBe(second);
    expect(first.split('$')[2]).not.toBe(second.split('$')[2]);
  }, 20000);

  it('verifyPassword accepts the right password and rejects wrong ones', async () => {
    const stored = await hashPassword('s3cret-password');
    expect(await verifyPassword('s3cret-password', stored)).toBe(true);
    expect(await verifyPassword('s3cret-passwore', stored)).toBe(false);
    expect(await verifyPassword('', stored)).toBe(false);
  }, 20000);

  it('verifyPassword rejects a tampered hash', async () => {
    const stored = await hashPassword('tamper-check-123');
    const parts = stored.split('$');
    const hashText = parts[3] ?? '';
    const replacement = hashText.startsWith('A') ? 'B' : 'A';
    const tampered = [...parts.slice(0, 3), replacement + hashText.slice(1)].join('$');
    expect(await verifyPassword('tamper-check-123', tampered)).toBe(false);
  }, 20000);

  it('verifyPassword honours stored iteration and key lengths', async () => {
    const stored = await hashWithIterations('bootstrap-pass-1', 1000, 16, 32);
    expect(await verifyPassword('bootstrap-pass-1', stored)).toBe(true);
    expect(await verifyPassword('wrong-password', stored)).toBe(false);
  }, 20000);

  it('verifyPassword returns false for malformed stored values', async () => {
    const malformed = [
      '',
      'not-a-hash',
      'pbkdf2$100000$only-three',
      'scrypt$100000$AAAA$BBBB',
      'pbkdf2$abc$AAAA$BBBB',
      'pbkdf2$0$AAAA$BBBB',
      'pbkdf2$100000$!!!$BBBB',
      'pbkdf2$100000$AAAA$',
      'pbkdf2$999999999$AAAA$BBBB',
    ];
    for (const stored of malformed) {
      expect(await verifyPassword('whatever-123', stored)).toBe(false);
    }
  });
});

describe('crypto: timingSafeEqual', () => {
  it('compares equality without length shortcuts in the result', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('', '')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
    expect(timingSafeEqual('abcd', 'abc')).toBe(false);
    expect(timingSafeEqual('', 'a')).toBe(false);
  });
});

describe('http: json and errors', () => {
  it('json sets status, content type and no-store', async () => {
    const res = json(201, { ok: true });
    expect(res.status).toBe(201);
    expect(res.headers.get('Content-Type')).toBe('application/json');
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ ok: true });
  });

  it('json always wins on Cache-Control and supports array headers', async () => {
    const res = json(200, { ok: true }, {
      'Cache-Control': 'public, max-age=3600',
      'X-Multi': ['one', 'two'],
    });
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Multi')).toBe('one, two');
    expect(await res.json()).toEqual({ ok: true });
  });

  it('fail throws HttpError with status, message and code', () => {
    const error = catchHttpError(() => fail(403, 'Forbidden.', 'csrf'));
    expect(error).toBeInstanceOf(HttpError);
    expect(error.status).toBe(403);
    expect(error.message).toBe('Forbidden.');
    expect(error.code).toBe('csrf');
  });

  it('handleError preserves HttpError details', async () => {
    const res = handleError(new HttpError(429, 'Too many attempts.', 'rate_limited'));
    expect(res.status).toBe(429);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'Too many attempts.', code: 'rate_limited' });
  });

  it('handleError returns a generic 500 for unknown errors without leaking', async () => {
    const secret = 'database connection failed with password hunter2';
    const res = handleError(new Error(secret));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: string };
    expect(body.error).not.toContain('hunter2');
    expect(body.error).not.toContain('database');
  });

  it('handleError falls back to 500 for out-of-range HttpError statuses', async () => {
    const res = handleError(new HttpError(999, 'odd status'));
    expect(res.status).toBe(500);
  });
});

describe('http: readJson', () => {
  it('parses a JSON object body', async () => {
    const req = jsonRequest({ email: 'a@example.com', attempt: 2, nested: { ok: true } });
    await expect(readJson(req)).resolves.toEqual({
      email: 'a@example.com',
      attempt: 2,
      nested: { ok: true },
    });
  });

  it('rejects invalid JSON with 400', async () => {
    const error = await catchHttpErrorAsync(readJson(jsonRequest('{not json')));
    expect(error.status).toBe(400);
  });

  it('rejects arrays and scalars with 400', async () => {
    expect((await catchHttpErrorAsync(readJson(jsonRequest('[1,2,3]')))).status).toBe(400);
    expect((await catchHttpErrorAsync(readJson(jsonRequest('"text"')))).status).toBe(400);
    expect((await catchHttpErrorAsync(readJson(jsonRequest('')))).status).toBe(400);
  });

  it('enforces an explicit byte cap with 413', async () => {
    const body = JSON.stringify({ data: 'x'.repeat(100) });
    const error = await catchHttpErrorAsync(readJson(jsonRequest(body), 16));
    expect(error.status).toBe(413);
    expect(error.code).toBe('payload_too_large');
  });

  it('enforces the default 32 KB cap with 413', async () => {
    const body = JSON.stringify({ data: 'x'.repeat(33000) });
    const error = await catchHttpErrorAsync(readJson(jsonRequest(body)));
    expect(error.status).toBe(413);
  });

  it('counts multibyte UTF-8 in bytes, not characters', async () => {
    const body = JSON.stringify({ data: 'é'.repeat(20) });
    // 20 two-byte characters plus JSON overhead exceeds 32 bytes.
    const error = await catchHttpErrorAsync(readJson(jsonRequest(body), 32));
    expect(error.status).toBe(413);
  });
});

describe('http: CSRF same-site rule', () => {
  const base = 'http://localhost:8788/api/test';

  it('allows a well-formed JSON POST', () => {
    const req = new Request(base, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'portal',
        Origin: 'http://localhost:8788',
      },
      body: '{}',
    });
    expect(() => assertSameSiteWrite(req)).not.toThrow();
  });

  it('allows multipart uploads and header case/whitespace variation', () => {
    const req = new Request(base, {
      method: 'POST',
      headers: {
        'Content-Type': 'multipart/form-data; boundary=----test',
        'X-Requested-With': ' Portal ',
      },
      body: 'payload',
    });
    expect(() => assertSameSiteWrite(req)).not.toThrow();
  });

  it('allows bodyless DELETE with the portal header', () => {
    const req = new Request(base, {
      method: 'DELETE',
      headers: { 'X-Requested-With': 'portal' },
    });
    expect(() => assertSameSiteWrite(req)).not.toThrow();
  });

  it('is a no-op for safe methods', () => {
    const req = new Request(base, { method: 'GET' });
    expect(() => assertSameSiteWrite(req)).not.toThrow();
  });

  it('rejects a missing or wrong X-Requested-With header', () => {
    const missing = new Request(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(catchHttpError(() => assertSameSiteWrite(missing)).status).toBe(403);

    const wrong = new Request(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: '{}',
    });
    expect(catchHttpError(() => assertSameSiteWrite(wrong)).status).toBe(403);
  });

  it('rejects a mismatched Origin when present', () => {
    const req = new Request(base, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'portal',
        Origin: 'https://evil.example',
      },
      body: '{}',
    });
    expect(catchHttpError(() => assertSameSiteWrite(req)).status).toBe(403);
  });

  it('rejects non-JSON content types on POST', () => {
    const req = new Request(base, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', 'X-Requested-With': 'portal' },
      body: 'hello',
    });
    expect(catchHttpError(() => assertSameSiteWrite(req)).status).toBe(403);
  });
});

describe('http: clientIp', () => {
  it('returns only cf-connecting-ip, trimmed', () => {
    const req = new Request('http://localhost/api', {
      headers: { 'cf-connecting-ip': ' 203.0.113.7 ', 'x-forwarded-for': '198.51.100.9' },
    });
    expect(clientIp(req)).toBe('203.0.113.7');
  });

  it('ignores x-forwarded-for entirely', () => {
    const req = new Request('http://localhost/api', {
      headers: { 'x-forwarded-for': '198.51.100.9' },
    });
    expect(clientIp(req)).toBeNull();
  });

  it('returns null when the header is absent or blank', () => {
    expect(clientIp(new Request('http://localhost/api'))).toBeNull();
    expect(
      clientIp(new Request('http://localhost/api', { headers: { 'cf-connecting-ip': '  ' } })),
    ).toBeNull();
  });
});

describe('validate: isUuid', () => {
  it('accepts canonical uuids in either case', () => {
    expect(isUuid('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isUuid('550E8400-E29B-41D4-A716-446655440000')).toBe(true);
  });

  it('rejects malformed values', () => {
    expect(isUuid('550e8400e29b41d4a716446655440000')).toBe(false);
    expect(isUuid('550e8400-e29b-41d4-a716-44665544000')).toBe(false);
    expect(isUuid('550e8400-e29b-41d4-a716-44665544000g')).toBe(false);
    expect(isUuid(' 550e8400-e29b-41d4-a716-446655440000')).toBe(false);
    expect(isUuid('')).toBe(false);
    expect(isUuid(null)).toBe(false);
    expect(isUuid(42)).toBe(false);
    expect(isUuid(undefined)).toBe(false);
  });
});

describe('validate: normalizeEmail', () => {
  it('trims and lowercases valid addresses', () => {
    expect(normalizeEmail('  User.Name+Tag@Example.COM ')).toBe('user.name+tag@example.com');
    expect(normalizeEmail('a@sub.example.co.uk')).toBe('a@sub.example.co.uk');
  });

  it('rejects malformed addresses', () => {
    const invalid: unknown[] = [
      null,
      undefined,
      42,
      '',
      'not-an-email',
      'two@@example.com',
      '@example.com',
      'user@',
      'user@example',
      'user@example.c',
      'user@example.123',
      '.user@example.com',
      'user.@example.com',
      'us..er@example.com',
      'user@example..com',
      'user@.example.com',
      'user@example.com.',
      'user@-example.com',
      'user@example-.com',
      'user name@example.com',
      'user@exa mple.com',
      'user@exam_ple.com',
      `${'a'.repeat(65)}@example.com`,
    ];
    for (const value of invalid) {
      expect(normalizeEmail(value)).toBeNull();
    }
  });
});

describe('validate: cleanString', () => {
  it('trims, NFC-normalizes and bounds length', () => {
    expect(cleanString('  hello world  ', 1, 50)).toBe('hello world');
    expect(cleanString('Cafe\u0301', 1, 10)).toBe('Caf\u00e9');
    expect(cleanString('Cafe\u0301', 1, 10)).toHaveLength(4);
  });

  it('rejects out-of-range and control-character strings', () => {
    expect(cleanString('ab', 3, 10)).toBeNull();
    expect(cleanString('abcdef', 1, 5)).toBeNull();
    expect(cleanString('bad\u0007bell', 1, 50)).toBeNull();
    expect(cleanString('line\nbreak', 1, 50)).toBeNull();
    expect(cleanString('tab\there', 1, 50)).toBeNull();
    expect(cleanString(42, 1, 50)).toBeNull();
    expect(cleanString(null, 1, 50)).toBeNull();
  });

  it('rejects invalid bounds', () => {
    expect(cleanString('hello', 10, 2)).toBeNull();
    expect(cleanString('hello', -1, 10)).toBeNull();
  });
});

describe('validate: intInRange', () => {
  it('accepts integers and decimal strings inside the range', () => {
    expect(intInRange(5, 1, 10)).toBe(5);
    expect(intInRange('5', 1, 10)).toBe(5);
    expect(intInRange(' 007 ', 1, 10)).toBe(7);
    expect(intInRange(-3, -5, 5)).toBe(-3);
    expect(intInRange('1', 1, 10)).toBe(1);
    expect(intInRange(10, 1, 10)).toBe(10);
  });

  it('rejects floats, out-of-range and non-numeric values', () => {
    expect(intInRange(0, 1, 10)).toBeNull();
    expect(intInRange(11, 1, 10)).toBeNull();
    expect(intInRange(1.5, 1, 10)).toBeNull();
    expect(intInRange('1.5', 1, 10)).toBeNull();
    expect(intInRange('1e3', 1, 2000)).toBeNull();
    expect(intInRange('abc', 1, 10)).toBeNull();
    expect(intInRange('', 1, 10)).toBeNull();
    expect(intInRange(true, 1, 10)).toBeNull();
    expect(intInRange(null, 1, 10)).toBeNull();
    expect(intInRange(Number.NaN, 1, 10)).toBeNull();
  });
});

describe('validate: oneOf', () => {
  const tracks = ['french', 'english', 'arabic'] as const;

  it('returns the value when allowed', () => {
    expect(oneOf('french', tracks)).toBe('french');
    expect(oneOf('arabic', tracks)).toBe('arabic');
  });

  it('returns null otherwise', () => {
    expect(oneOf('german', tracks)).toBeNull();
    expect(oneOf('French', tracks)).toBeNull();
    expect(oneOf(42, tracks)).toBeNull();
    expect(oneOf(null, tracks)).toBeNull();
  });
});

describe('validate: likeEscape', () => {
  it('escapes backslash, percent and underscore', () => {
    expect(likeEscape('plain text')).toBe('plain text');
    expect(likeEscape('50%')).toBe('50\\%');
    expect(likeEscape('under_score')).toBe('under\\_score');
    expect(likeEscape('back\\slash')).toBe('back\\\\slash');
    expect(likeEscape('100%_done\\')).toBe('100\\%\\_done\\\\');
    expect(likeEscape('')).toBe('');
  });
});
