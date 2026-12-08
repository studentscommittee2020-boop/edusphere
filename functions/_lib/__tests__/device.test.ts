// @vitest-environment node
/**
 * Unit tests for the pure helpers owned by c03: user-agent parsing,
 * text/detail cleaning, deviceFromRequest, the owner-hiding SQL
 * fragments, and the session-cookie building/parsing functions from
 * auth.ts (imported, not redefined). No database is touched.
 */

import { describe, expect, it } from 'vitest';
import {
  cleanDetail,
  cleanText,
  deviceFromRequest,
  parseUserAgent,
} from '../device';
import { ownerHiddenActivitySql, ownerHiddenSql } from '../activity';
import {
  clearSessionCookie,
  readSessionCookie,
  sessionCookie,
} from '../auth';

describe('parseUserAgent', () => {
  it('returns unknown for an empty UA', () => {
    expect(parseUserAgent('')).toEqual({
      browser: null,
      os: null,
      device_type: 'unknown',
    });
    expect(parseUserAgent('   ')).toEqual({
      browser: null,
      os: null,
      device_type: 'unknown',
    });
  });

  it('classifies desktop Chrome on Windows 10/11', () => {
    const ua =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    expect(parseUserAgent(ua)).toEqual({
      browser: 'Chrome',
      os: 'Windows 10/11',
      device_type: 'desktop',
    });
  });

  it('classifies Safari on iPhone as mobile iOS', () => {
    const ua =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
    expect(parseUserAgent(ua)).toEqual({
      browser: 'Safari',
      os: 'iOS',
      device_type: 'mobile',
    });
  });

  it('classifies iPad Safari as tablet iPadOS', () => {
    const ua =
      'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
    expect(parseUserAgent(ua)).toEqual({
      browser: 'Safari',
      os: 'iPadOS',
      device_type: 'tablet',
    });
  });

  it('classifies Android phones with their version', () => {
    const ua =
      'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
    expect(parseUserAgent(ua)).toEqual({
      browser: 'Chrome',
      os: 'Android 14',
      device_type: 'mobile',
    });
  });

  it('classifies Android without a Mobile token as a tablet', () => {
    const ua =
      'Mozilla/5.0 (Linux; Android 13; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
    const parsed = parseUserAgent(ua);
    expect(parsed.browser).toBe('Chrome');
    expect(parsed.os).toBe('Android 13');
    expect(parsed.device_type).toBe('tablet');
  });

  it('prefers fork tokens over generic Chrome', () => {
    const edge =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.2592.68';
    expect(parseUserAgent(edge).browser).toBe('Edge');

    const brave =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Brave/1.67.0';
    expect(parseUserAgent(brave).browser).toBe('Brave');

    const samsung =
      'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/126.0.0.0 Mobile Safari/537.36';
    const parsed = parseUserAgent(samsung);
    expect(parsed.browser).toBe('Samsung Internet');
    expect(parsed.device_type).toBe('mobile');
  });

  it('classifies Firefox and macOS', () => {
    const ua =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Firefox/126.0';
    expect(parseUserAgent(ua)).toEqual({
      browser: 'Firefox',
      os: 'macOS',
      device_type: 'desktop',
    });
  });

  it('classifies bots and HTTP clients as bot', () => {
    expect(parseUserAgent('curl/8.5.0')).toEqual({
      browser: 'Bot',
      os: null,
      device_type: 'bot',
    });
    const googlebot =
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
    expect(parseUserAgent(googlebot).browser).toBe('Bot');
    expect(parseUserAgent(googlebot).device_type).toBe('bot');
  });

  it('classifies in-app webviews, but facebookexternalhit as a bot', () => {
    const instagram =
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 329.0.0.19.115';
    const parsed = parseUserAgent(instagram);
    expect(parsed.browser).toBe('In-app');
    expect(parsed.device_type).toBe('mobile');

    const external = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
    expect(parseUserAgent(external).browser).toBe('Bot');
    expect(parseUserAgent(external).device_type).toBe('bot');
  });
});

describe('cleanText', () => {
  it('trims and strips control characters', () => {
    expect(cleanText('  hello\u0000world  ', 50)).toBe('helloworld');
    expect(cleanText('a\u0007b', 50)).toBe('ab');
  });

  it('returns null for non-strings and empty results', () => {
    expect(cleanText(42, 50)).toBeNull();
    expect(cleanText(null, 50)).toBeNull();
    expect(cleanText('   ', 50)).toBeNull();
    expect(cleanText('abc', 0)).toBeNull();
  });

  it('truncates by code points without splitting astral characters', () => {
    expect(cleanText('a\u{1F600}bc', 2)).toBe('a\u{1F600}');
    expect(cleanText('abcdef', 3)).toBe('abc');
  });

  it('drops lone surrogates', () => {
    expect(cleanText('\uD800abc', 50)).toBe('abc');
  });
});

describe('cleanDetail', () => {
  it('keeps flat primitives and drops nested values', () => {
    const detail = cleanDetail({
      kind: 'device_limit',
      devices_30d: 4,
      ok: true,
      nothing: null,
      nested: { a: 1 },
      list: [1, 2],
    });
    expect(detail).toEqual({
      kind: 'device_limit',
      devices_30d: 4,
      ok: true,
      nothing: null,
    });
  });

  it('returns an empty object for non-objects', () => {
    expect(cleanDetail(null)).toEqual({});
    expect(cleanDetail([1, 2])).toEqual({});
    expect(cleanDetail('x')).toEqual({});
  });

  it('drops reserved keys and caps entries, keys and strings', () => {
    const input: Record<string, unknown> = {};
    input['__proto__'] = 'x';
    input['constructor'] = 'x';
    input['a'.repeat(41)] = 'dropped';
    input['long'] = 'y'.repeat(400);
    for (let i = 0; i < 25; i += 1) {
      input[`k${i}`] = i;
    }
    const detail = cleanDetail(input);
    expect(Object.prototype.hasOwnProperty.call(detail, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(detail, 'constructor')).toBe(false);
    expect(detail['a'.repeat(41)]).toBeUndefined();
    expect(detail['long']).toBe('y'.repeat(300));
    expect(Object.keys(detail).length).toBeLessThanOrEqual(20);
  });

  it('maps non-finite numbers to null', () => {
    expect(cleanDetail({ n: Number.NaN, inf: Number.POSITIVE_INFINITY })).toEqual({
      n: null,
      inf: null,
    });
  });
});

function requestWith(headers: Record<string, string>): Request {
  return new Request('http://127.0.0.1:8788/api/track', { headers });
}

describe('deviceFromRequest', () => {
  it('prefers cf-connecting-ip and drops invalid addresses', () => {
    const req = requestWith({
      'cf-connecting-ip': '203.0.113.9',
      'x-forwarded-for': '198.51.100.4, 10.0.0.1',
    });
    expect(deviceFromRequest(req).ip).toBe('203.0.113.9');

    const fallback = requestWith({
      'cf-connecting-ip': '999.1.1.1',
      'x-forwarded-for': '198.51.100.4, 10.0.0.1',
    });
    expect(deviceFromRequest(fallback).ip).toBe('198.51.100.4');

    const garbage = requestWith({ 'cf-connecting-ip': 'not-an-ip' });
    expect(deviceFromRequest(garbage).ip).toBeNull();
  });

  it('normalises IPv6 addresses to lowercase', () => {
    const req = requestWith({ 'cf-connecting-ip': '2001:DB8::1' });
    expect(deviceFromRequest(req).ip).toBe('2001:db8::1');
  });

  it('validates the country header', () => {
    expect(deviceFromRequest(requestWith({ 'cf-ipcountry': 'lb' })).country).toBe('LB');
    expect(deviceFromRequest(requestWith({ 'cf-ipcountry': 'XX' })).country).toBeNull();
    expect(deviceFromRequest(requestWith({ 'cf-ipcountry': 'T1' })).country).toBeNull();
    expect(deviceFromRequest(requestWith({ 'cf-ipcountry': 'LBN' })).country).toBeNull();
  });

  it('decodes and cleans the city header', () => {
    const req = requestWith({ 'cf-ipcity': 'S%C3%A3o%20Paulo' });
    expect(deviceFromRequest(req).city).toBe('S\u00e3o Paulo');
  });

  it('truncates the user agent to 300 chars and parses it', () => {
    const longUa = `Mozilla/5.0 (Windows NT 10.0) Chrome/126.0 ${'x'.repeat(400)}`;
    const facts = deviceFromRequest(requestWith({ 'user-agent': longUa }));
    expect(facts.user_agent).not.toBeNull();
    expect((facts.user_agent ?? '').length).toBeLessThanOrEqual(300);
    expect(facts.browser).toBe('Chrome');
    expect(facts.os).toBe('Windows 10/11');
    expect(facts.device_type).toBe('desktop');
  });

  it('accepts device and session ids only in the id shape', () => {
    const good = 'AbC123_-validDeviceId01';
    const fromClient = deviceFromRequest(requestWith({}), {
      device_id: good,
      session_id: 'short',
      screen: '390x844',
      language: 'en-US',
      timezone: 'Asia/Beirut',
    });
    expect(fromClient.device_id).toBe(good);
    expect(fromClient.session_id).toBeNull();
    expect(fromClient.screen).toBe('390x844');
    expect(fromClient.language).toBe('en-US');
    expect(fromClient.timezone).toBe('Asia/Beirut');

    const fromHeader = deviceFromRequest(
      requestWith({ 'x-device-id': good, 'x-session-id': good }),
      { device_id: 'bad id with spaces' },
    );
    expect(fromHeader.device_id).toBe(good);
    expect(fromHeader.session_id).toBe(good);
  });

  it('rejects malformed screen values and truncates language', () => {
    const facts = deviceFromRequest(requestWith({}), {
      screen: 'wide',
      language: 'x'.repeat(40),
      timezone: 'y'.repeat(100),
    });
    expect(facts.screen).toBeNull();
    expect((facts.language ?? '').length).toBeLessThanOrEqual(20);
    expect((facts.timezone ?? '').length).toBeLessThanOrEqual(64);
  });

  it('returns null facts when headers are absent', () => {
    const facts = deviceFromRequest(requestWith({}));
    expect(facts).toEqual({
      device_id: null,
      ip: null,
      country: null,
      city: null,
      user_agent: null,
      browser: null,
      os: null,
      device_type: 'unknown',
      screen: null,
      language: null,
      timezone: null,
      session_id: null,
    });
  });
});

describe('ownerHiddenSql', () => {
  it('is a no-op for the owner caller', () => {
    expect(ownerHiddenSql('ae', true)).toBe('1 = 1');
    expect(ownerHiddenActivitySql('ae', true)).toBe('1 = 1');
  });

  it('excludes owner subjects for a non-owner caller', () => {
    const fragment = ownerHiddenSql('ae', false);
    expect(fragment).toContain('FROM users');
    expect(fragment).toContain('ae.user_id');
    expect(fragment).toContain("'owner'");
  });

  it('activity variant also checks stored role and subject email', () => {
    const fragment = ownerHiddenActivitySql('ae', false);
    expect(fragment).toContain("ae.role");
    expect(fragment).toContain("ae.email");
    expect(fragment).toContain('ae.user_id');
  });

  it('rejects a non-identifier alias', () => {
    expect(() => ownerHiddenSql('ae; DROP TABLE users', false)).toThrow();
    expect(() => ownerHiddenActivitySql('1ae', false)).toThrow();
  });
});

describe('session cookies', () => {
  const rawId = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

  it('builds a Secure HttpOnly cookie on https', () => {
    const req = new Request('https://portal.example.edu/login');
    const cookie = sessionCookie(rawId, req);
    expect(cookie).toContain(`es_session=${rawId}`);
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('Max-Age=43200');
  });

  it('omits Secure on local http development urls', () => {
    const local = new Request('http://127.0.0.1:8788/login');
    expect(sessionCookie(rawId, local)).not.toContain('Secure');
    const localhost = new Request('http://localhost:8788/login');
    expect(sessionCookie(rawId, localhost)).not.toContain('Secure');
  });

  it('keeps Secure on non-local http urls (fail closed)', () => {
    const req = new Request('http://portal.example.edu/login');
    expect(sessionCookie(rawId, req)).toContain('Secure');
  });

  it('builds an expired clearing cookie', () => {
    const req = new Request('https://portal.example.edu/login');
    const cookie = clearSessionCookie(req);
    expect(cookie).toContain('es_session=;');
    expect(cookie).toContain('Max-Age=0');
    expect(cookie).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    expect(cookie).toContain('HttpOnly');
  });

  it('reads the session cookie among others', () => {
    const req = new Request('https://portal.example.edu/api/me', {
      headers: { cookie: `theme=dark; es_session=${rawId}; other=1` },
    });
    expect(readSessionCookie(req)).toBe(rawId);
  });

  it('url-decodes the cookie value', () => {
    const req = new Request('https://portal.example.edu/api/me', {
      headers: { cookie: 'es_session=abc%2Bdef%2Fghi%3D' },
    });
    expect(readSessionCookie(req)).toBe('abc+def/ghi=');
  });

  it('returns null when the cookie is missing or empty', () => {
    expect(readSessionCookie(new Request('https://portal.example.edu/'))).toBeNull();
    const empty = new Request('https://portal.example.edu/', {
      headers: { cookie: 'es_session=; theme=dark' },
    });
    expect(readSessionCookie(empty)).toBeNull();
    const blank = new Request('https://portal.example.edu/', {
      headers: { cookie: 'es_session=' },
    });
    expect(readSessionCookie(blank)).toBeNull();
  });
});
