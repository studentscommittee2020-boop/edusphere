/**
 * HTTP primitives: JSON responses, typed errors, bounded JSON reads,
 * the CSRF same-site rule (v5.2) and trusted cf-connecting-ip.
 * Same-origin API, so no CORS; every JSON response is no-store.
 */

export class HttpError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message);
    this.name = 'HttpError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const DEFAULT_MAX_JSON_BYTES = 32768;
const HEADER_CONTROL_PATTERN = /[\u0000-\u001F\u007F]/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function json(
  status: number,
  body: unknown,
  headers?: Record<string, string | string[]>,
): Response {
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new RangeError('Invalid HTTP status');
  }
  const responseHeaders = new Headers();
  for (const [name, value] of Object.entries(headers ?? {})) {
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (HEADER_CONTROL_PATTERN.test(name) || HEADER_CONTROL_PATTERN.test(item)) {
        throw new TypeError('Invalid response header');
      }
      if (Array.isArray(value)) {
        responseHeaders.append(name, item);
      } else {
        responseHeaders.set(name, item);
      }
    }
  }
  responseHeaders.set('Cache-Control', 'no-store');
  responseHeaders.set('Content-Type', 'application/json');
  const text: string | undefined = JSON.stringify(body);
  return new Response(text ?? 'null', { status, headers: responseHeaders });
}

export function fail(status: number, message: string, code?: string): never {
  throw new HttpError(status, message, code);
}

/**
 * Reads UTF-8 text with a hard byte cap on the stream itself, so a
 * chunked body without Content-Length cannot bypass it and multibyte
 * characters count as bytes. Falls back to req.text() when there is
 * no readable stream (test doubles).
 */
async function readLimitedText(req: Request, maxBytes: number): Promise<string> {
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return fail(413, 'Payload too large.', 'payload_too_large');
  }
  const body = req.body;
  if (!body?.getReader) {
    const text = await req.text();
    if (new TextEncoder().encode(text).length > maxBytes) {
      return fail(413, 'Payload too large.', 'payload_too_large');
    }
    return text;
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return fail(413, 'Payload too large.', 'payload_too_large');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return fail(400, 'Invalid request.', 'invalid_request');
  } finally {
    try { reader.releaseLock(); } catch { /* reader may already be released */ }
  }
  // shortcut: the capped body is fully buffered before decoding; raise
  // the streaming decode only if caps ever grow past chunked-friendly sizes.
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.length; }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(merged);
  } catch {
    return fail(400, 'Invalid request.', 'invalid_request');
  }
}

/**
 * Reads and parses a JSON object body (never an array or scalar).
 * Invalid JSON/UTF-8/non-object bodies are 400; over maxBytes
 * (default 32 KB) is 413.
 */
export async function readJson(
  req: Request,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
): Promise<Record<string, unknown>> {
  const limit = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : DEFAULT_MAX_JSON_BYTES;
  const text = await readLimitedText(req, limit);
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return fail(400, 'Invalid request.', 'invalid_request'); }
  if (!isRecord(parsed)) return fail(400, 'Invalid request.', 'invalid_request');
  return parsed;
}

/**
 * CSRF rule (v5.2) for state-changing requests: X-Requested-With:
 * portal required; Content-Type application/json (or multipart for
 * uploads; a bodyless DELETE may carry none); a present Origin must
 * equal the request origin. Safe methods are a no-op.
 */
export function assertSameSiteWrite(req: Request): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
  if ((req.headers.get('x-requested-with')?.trim().toLowerCase() ?? '') !== 'portal') {
    fail(403, 'Forbidden.', 'csrf');
  }
  const origin = req.headers.get('origin')?.trim() ?? '';
  if (origin) {
    let expectedOrigin: string;
    try { expectedOrigin = new URL(req.url).origin; } catch { return fail(403, 'Forbidden.', 'csrf'); }
    if (origin === 'null' || origin.toLowerCase() !== expectedOrigin.toLowerCase()) {
      fail(403, 'Forbidden.', 'csrf');
    }
  }
  const contentType = req.headers.get('content-type')?.trim().toLowerCase().split(';')[0]?.trim() ?? '';
  const bodylessDelete = method === 'DELETE' && contentType === '';
  if (contentType !== 'application/json' && contentType !== 'multipart/form-data' && !bodylessDelete) {
    fail(403, 'Forbidden.', 'csrf');
  }
}

/** Only cf-connecting-ip is trusted; forwarded-for chains never are. */
export function clientIp(req: Request): string | null {
  let value: string;
  try {
    value = req.headers.get('cf-connecting-ip')?.trim() ?? '';
  } catch {
    return null;
  }
  if (!value || value.length > 64) return null;
  // Reject anything that is not IP-shaped (hex, dots, colons, brackets)
  // so a crafted header cannot poison rate-limit keys or downstream
  // logs with arbitrary text, and normalise case so IPv6 spelling
  // variants cannot rotate through distinct buckets.
  if (!/^[0-9a-fA-F:.[\]]+$/.test(value)) return null;
  const lower = value.toLowerCase();
  if (!/\d/.test(lower) || (!lower.includes('.') && !lower.includes(':'))) return null;
  return lower;
}

/**
 * HttpError keeps status/message/code (out-of-range statuses become a
 * generic 500); everything else is a generic 500. The original error
 * message is never sent to the client and never logged either: DB and
 * runtime messages can embed bound values, so only the (sanitised)
 * error class name reaches the log.
 */
export function handleError(e: unknown): Response {
  if (e instanceof HttpError) {
    const valid = Number.isInteger(e.status) && e.status >= 400 && e.status <= 599;
    if (!valid) return json(500, { error: 'Something went wrong. Try again.' });
    return json(e.status, e.code ? { error: e.message, code: e.code } : { error: e.message });
  }
  const rawName = e instanceof Error ? e.name : 'unknown';
  const name = rawName.replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 64) || 'unknown';
  console.error('unhandled_error', { name });
  return json(500, { error: 'Something went wrong. Try again.' });
}
