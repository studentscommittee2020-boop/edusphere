// POST /api/track — browser event intake, hardened so telemetry can
// never amplify into D1 writes.
//
// Cheap checks run before the first DB access, in this order: route
// and method, the TRACK_ENABLED kill switch, the CSRF same-site rule,
// the 16 KB body cap, then JSON and events-shape validation. The
// per-IP in-memory budget is also consumed before any DB access.
// Identity is optional: a missing, invalid, revoked or disabled
// session is anonymous, and a validated anonymous request is answered
// 200 { ok: true, accepted: 0 } with nothing stored — a request with
// no session cookie reaches no DB query at all, because the session
// loader returns null before querying when no cookie is present.
// Authenticated requests store only doc_open, doc_close, violation,
// client_error and logout; 'page' and 'consent' are accepted but
// counted in no row. Severity is server-side: violations are 1,
// everything else 0. Document ids are kept only when the document
// exists (one IN query per batch of distinct ids, bound parameters
// only). Responses stay generic; tokens/event details are never
// logged.

import type { Caller, Env, RouteHandler } from '../env';
import { assertSameSiteWrite, clientIp, fail, handleError, json, readJson } from '../http';
import { getCaller } from '../auth';
import { cleanDetail, cleanText, deviceFromRequest, type DeviceFacts } from '../device';
import { logActivity, type ActivityRow } from '../activity';
import { isUuid } from '../validate';

const INVALID_REQUEST_ERROR = 'Invalid request.';
const RATE_LIMIT_ERROR = 'Too many attempts. Try again later.';
const MAX_BODY_BYTES = 16 * 1024;
const MAX_EVENTS = 25;

// In-memory fixed-window budgets (best-effort, per isolate). No D1
// write is ever spent merely to rate-limit tracking. The per-IP
// budget is consumed for every validated request before the session
// lookup; the per-user budget is consumed once a caller is known.
const RATE_WINDOW_MS = 60 * 60 * 1000;
const PER_USER_RATE_LIMIT = 60;
const PER_IP_RATE_LIMIT = 600;
const RATE_BUCKET_MAX_ENTRIES = 10_000;
const RATE_CLEANUP_INTERVAL_MS = 60 * 1000;

// The only event types ever stored, for authenticated callers.
// 'page' and 'consent' are deliberately absent: accepted, dropped.
const STORED_TRACK_EVENTS = [
  'doc_open', 'doc_close', 'violation', 'client_error', 'logout',
] as const;
type StoredTrackEventName = (typeof STORED_TRACK_EVENTS)[number];
const STORED_TRACK_EVENT_SET: ReadonlySet<string> = new Set(STORED_TRACK_EVENTS);

interface StoredCandidate {
  eventName: StoredTrackEventName;
  docId: string | null;
  path: unknown;
  detail: unknown;
}

interface RateBucket {
  count: number;
  windowStartMs: number;
}

const rateBuckets = new Map<string, RateBucket>();
let lastRateCleanupMs = 0;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Only an IP-literal-shaped cf-connecting-ip may enter a rate-limit
 * key, so a crafted value cannot smuggle the '|' key delimiter into
 * another bucket. Anything else collapses to the shared bucket.
 */
function safeRateIp(ip: string | null): string {
  const candidate = ip?.trim().toLowerCase() ?? '';
  return /^[0-9a-f:.]+$/.test(candidate) && /[0-9a-f]/.test(candidate) &&
    (candidate.includes('.') || candidate.includes(':'))
    ? candidate : 'unknown';
}

function pruneExpiredRateBuckets(nowMs: number): void {
  for (const [key, bucket] of rateBuckets) {
    if (nowMs - bucket.windowStartMs >= RATE_WINDOW_MS) {
      rateBuckets.delete(key);
    }
  }
  lastRateCleanupMs = nowMs;
}

function evictOverflowRateBuckets(): void {
  while (rateBuckets.size > RATE_BUCKET_MAX_ENTRIES) {
    const oldest = rateBuckets.keys().next();
    if (oldest.done) break;
    rateBuckets.delete(oldest.value);
  }
}

/**
 * Consumes one unit of a fixed-window budget. The window starts at
 * the first counted request for the key and resets one hour later.
 * Expired buckets are pruned periodically (and whenever the map is
 * over capacity), and the map is hard-bounded by evicting the
 * oldest-created buckets, so memory stays bounded under flood.
 * Returns false without incrementing when the budget is exhausted.
 */
function consumeRateLimit(key: string, limit: number, nowMs: number): boolean {
  if (
    rateBuckets.size > RATE_BUCKET_MAX_ENTRIES ||
    nowMs - lastRateCleanupMs >= RATE_CLEANUP_INTERVAL_MS
  ) {
    pruneExpiredRateBuckets(nowMs);
  }
  evictOverflowRateBuckets();

  const existing = rateBuckets.get(key);
  let bucket: RateBucket;
  if (existing && nowMs - existing.windowStartMs < RATE_WINDOW_MS) {
    bucket = existing;
  } else {
    if (existing) rateBuckets.delete(key);
    bucket = { count: 0, windowStartMs: nowMs };
    rateBuckets.set(key, bucket);
  }

  if (bucket.count >= limit) return false;
  bucket.count += 1;
  evictOverflowRateBuckets();
  return true;
}

/** Returns the stored event name, or null for dropped/unknown types. */
function storedTrackEventName(value: unknown): StoredTrackEventName | null {
  if (typeof value !== 'string' || !STORED_TRACK_EVENT_SET.has(value)) return null;
  return value as StoredTrackEventName;
}

/**
 * Stores only the route portion of a client path. Query strings and
 * fragments are dropped so a token/email in a path can never land in
 * the staff-only activity stream. Quotes are stripped as well as
 * the angle brackets cleanText removes, so a stored path cannot
 * break out of an HTML attribute context either. Honest portal
 * routes contain none of these characters.
 */
function cleanPath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cutIndex = value.search(/[?#]/);
  const cleaned = cleanText(cutIndex >= 0 ? value.slice(0, cutIndex) : value, 500);
  return cleaned ? cleaned.replace(/[<>"'`]/g, '') : null;
}

function safeDeviceFacts(req: Request, client: unknown): DeviceFacts {
  try { return deviceFromRequest(req, client); } catch {
    return {
      device_id: null, ip: null, country: null, city: null, user_agent: null,
      browser: null, os: null, device_type: 'unknown', screen: null,
      language: null, timezone: null, session_id: null,
    };
  }
}

/** Loads titles for the distinct valid document ids in one query. */
async function loadDocumentTitles(
  env: Env, documentIds: readonly string[],
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  if (documentIds.length === 0) return titles;
  try {
    // Only generated '?' placeholders are interpolated; ids are bound.
    const placeholders = documentIds.map(() => '?').join(', ');
    const result = await env.DB.prepare(
      `SELECT id, title FROM documents WHERE id IN (${placeholders})`,
    ).bind(...documentIds).all<{ id: string; title: string }>();
    for (const row of result.results) {
      if (typeof row.id === 'string' && typeof row.title === 'string') {
        titles.set(row.id.trim().toLowerCase(), row.title);
      }
    }
  } catch {
    console.error('track_doc_lookup_failed');
  }
  return titles;
}

export const handle: RouteHandler = async (ctx) => {
  const { env, req, segments } = ctx;
  if (!(segments.length === 1 && segments[0] === 'track')) return null;
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });

  // Kill switch: answered before CSRF/body handling and with no DB
  // access at all. Nothing is stored, so skipping the write checks
  // changes no state; the exact string '0' is the off position.
  if (env.TRACK_ENABLED === '0') return json(200, { ok: true, accepted: 0 });

  try {
    assertSameSiteWrite(req);

    // Declared-length cap first (cheap header check); readJson then
    // enforces the same cap on the actual stream bytes, so a chunked
    // body without Content-Length cannot bypass it.
    const declaredLength = Number(req.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
      fail(413, 'Payload too large.', 'payload_too_large');
    }

    const body = await readJson(req, MAX_BODY_BYTES);
    const eventsRaw: unknown = body.events;
    if (!Array.isArray(eventsRaw) || eventsRaw.length > MAX_EVENTS) {
      fail(400, INVALID_REQUEST_ERROR);
    }

    // Per-IP in-memory budget for every validated request, consumed
    // before the first DB access so a flooded IP is rejected without
    // spending a session lookup. Malformed and over-size requests
    // were rejected above and do not consume budget.
    const nowMs = Date.now();
    if (!consumeRateLimit(`ip:${safeRateIp(clientIp(req))}`, PER_IP_RATE_LIMIT, nowMs)) {
      fail(429, RATE_LIMIT_ERROR);
    }

    // Identity is optional: a valid session with an active role is
    // authenticated; everything else is treated as anonymous and
    // stores nothing. Anonymous callers never cause a DB write, a
    // document lookup, activity logging, or a per-user budget spend.
    let caller: Caller | null = null;
    try { caller = await getCaller(env, req); } catch { caller = null; }
    if (caller === null) return json(200, { ok: true, accepted: 0 });

    if (!consumeRateLimit(`user:${caller.userId}`, PER_USER_RATE_LIMIT, nowMs)) {
      fail(429, RATE_LIMIT_ERROR);
    }

    // Keep only stored event types. 'page', 'consent' and unknown
    // event names are dropped here and counted in no row.
    const candidates: StoredCandidate[] = [];
    const distinctDocIds: string[] = [];
    const seenDocIds = new Set<string>();
    for (const rawEvent of eventsRaw) {
      if (!isRecord(rawEvent)) continue;
      const eventName = storedTrackEventName(rawEvent.event);
      if (eventName === null) continue;

      let normalizedDocId: string | null = null;
      if (typeof rawEvent.doc_id === 'string') {
        const candidateDocId = rawEvent.doc_id.trim().toLowerCase();
        if (isUuid(candidateDocId)) {
          normalizedDocId = candidateDocId;
          if (!seenDocIds.has(candidateDocId)) {
            seenDocIds.add(candidateDocId);
            distinctDocIds.push(candidateDocId);
          }
        }
      }

      candidates.push({
        eventName,
        docId: normalizedDocId,
        path: rawEvent.path,
        detail: rawEvent.detail,
      });
    }

    if (candidates.length === 0) return json(200, { ok: true, accepted: 0 });

    const docTitles = await loadDocumentTitles(env, distinctDocIds);
    const device = safeDeviceFacts(req, body.client);

    const rows: ActivityRow[] = [];
    for (const candidate of candidates) {
      let docId: string | null = null;
      let docTitle: string | null = null;
      if (candidate.docId !== null) {
        const title = docTitles.get(candidate.docId);
        if (title !== undefined) {
          docId = candidate.docId;
          docTitle = cleanText(title, 500);
        }
      }

      rows.push({
        event: candidate.eventName,
        user_id: caller.userId,
        email: caller.email,
        role: caller.role,
        doc_id: docId,
        doc_title: docTitle,
        path: cleanPath(candidate.path),
        severity: candidate.eventName === 'violation' ? 1 : 0,
        detail: cleanDetail(candidate.detail),
        device,
      });
    }

    // The single storage write for this request: one batch, issued
    // by logActivity, holding at most MAX_EVENTS rows.
    if (rows.length > 0) {
      try { await logActivity(env, rows); } catch { console.error('track_log_failed'); }
    }
    return json(200, { ok: true, accepted: rows.length });
  } catch (error) {
    return handleError(error);
  }
};
