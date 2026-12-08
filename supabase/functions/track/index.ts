/**
 * Browser event intake for the portal.
 *
 * Accepts small batches of `TrackEvent` rows from signed-in and
 * anonymous browsers and writes them through the service-role
 * `log_activity` RPC via `_shared/device.ts`. Anonymous callers may
 * send only essential events (`page`, `client_error`, `consent`);
 * authenticated callers may send every track event type. A bearer
 * token that resolves to no active role (revoked student, unknown
 * account) is treated as anonymous.
 *
 * Severity is decided by the server: violations are notable (1),
 * everything else is informational (0). Document identifiers are
 * kept only when the document exists. Responses stay generic, and
 * neither tokens nor event details are ever logged.
 */

import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  adminClient,
  getCaller,
  getRole,
  handleOptions,
  json,
} from "../_shared/common.ts";
import {
  cleanDetail,
  cleanText,
  deviceFromRequest,
  logActivity,
} from "../_shared/device.ts";

const GENERIC_FAILURE_ERROR = "Could not process request. Try again.";
const INVALID_REQUEST_ERROR = "Invalid request";
const RATE_LIMIT_ERROR = "Too many attempts. Try again later.";
const CONFIG_ERROR = "Tracking is not configured yet.";
const BODY_TOO_LARGE_ERROR = "Payload too large";

const MAX_BODY_BYTES = 32 * 1024;
const MAX_EVENTS = 25;

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_PATTERN = /[\u0000-\u001F\u007F-\u009F]/g;

const ALL_TRACK_EVENTS = [
  "page",
  "doc_open",
  "doc_close",
  "violation",
  "client_error",
  "logout",
  "consent",
] as const;

type TrackEventName = (typeof ALL_TRACK_EVENTS)[number];

const ALL_TRACK_EVENT_SET: ReadonlySet<string> = new Set(ALL_TRACK_EVENTS);
const ANONYMOUS_TRACK_EVENT_SET: ReadonlySet<string> = new Set([
  "page",
  "client_error",
  "consent",
]);

type BodyReadResult =
  | { kind: "ok"; text: string }
  | { kind: "too_large" }
  | { kind: "error" };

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Only the Cloudflare edge address is trusted for rate limiting.
 * The header value is accepted as a rate-limit key only when it
 * consists solely of IP-literal characters, so a crafted value
 * cannot smuggle the `|` key delimiter (or spaces/control
 * characters, already stripped by `cleanText`) into another bucket.
 * Anything else collapses to the shared `unknown` bucket.
 */
function clientIp(headers: Headers): string {
  const candidate = cleanText(headers.get("cf-connecting-ip"), 64);
  if (!candidate) {
    return "unknown";
  }
  return /^[0-9a-fA-F:.]+$/.test(candidate) &&
    /[0-9a-fA-F]/.test(candidate) &&
    (candidate.includes(".") || candidate.includes(":"))
    ? candidate.toLowerCase()
    : "unknown";
}

/**
 * Stores only the route portion of a client path. Query strings and
 * fragments are dropped server-side so a token, email or other
 * query value a client appends to a path can never land in the
 * staff-only activity stream by accident.
 */
function cleanPath(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const cutIndex = value.search(/[?#]/);
  const pathOnly = cutIndex >= 0 ? value.slice(0, cutIndex) : value;
  return cleanText(pathOnly, 500);
}

/**
 * Reads the request body with a hard byte cap, aborting as soon as
 * the cap is exceeded instead of buffering an unbounded payload.
 * Chunked bodies without a Content-Length cannot bypass the limit,
 * and multibyte UTF-8 is counted in bytes, not JS string length.
 */
async function readLimitedBody(req: Request): Promise<BodyReadResult> {
  try {
    const body = req.body;
    if (!body || typeof body.getReader !== "function") {
      const text = await req.text();
      return new TextEncoder().encode(text).length > MAX_BODY_BYTES
        ? { kind: "too_large" }
        : { kind: "ok", text };
    }

    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { kind: "too_large" };
      }
      chunks.push(value);
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return { kind: "ok", text: new TextDecoder().decode(merged) };
  } catch {
    return { kind: "error" };
  }
}

async function registerTrackAttempt(
  admin: SupabaseClient,
  key: string,
  limit: number,
): Promise<boolean | null> {
  try {
    const { data, error } = await admin.rpc("register_login_attempt", {
      p_key: key,
      p_limit: limit,
      p_window: "1 hour",
    });

    if (error) {
      console.error("track_rate_limit_failed", {
        code: errorCode(error),
        limit,
      });
      return null;
    }

    if (typeof data !== "boolean") {
      console.error("track_rate_limit_unexpected", { limit });
      return null;
    }

    return data;
  } catch {
    console.error("track_rate_limit_failed", { code: "unknown", limit });
    return null;
  }
}

/** Loads titles for the distinct valid document ids in one query. */
async function loadDocumentTitles(
  admin: SupabaseClient,
  documentIds: string[],
): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  if (documentIds.length === 0) {
    return titles;
  }

  try {
    const { data, error } = await admin
      .from("documents")
      .select("id, title")
      .in("id", documentIds);

    if (error) {
      console.error("track_doc_lookup_failed", { code: errorCode(error) });
      return titles;
    }

    const rows: unknown = data;
    if (!Array.isArray(rows)) {
      return titles;
    }

    for (const row of rows) {
      if (!isRecord(row)) {
        continue;
      }
      const id: unknown = row.id;
      const title: unknown = row.title;
      if (typeof id === "string" && typeof title === "string") {
        titles.set(id.trim().toLowerCase(), title);
      }
    }
  } catch {
    console.error("track_doc_lookup_failed", { code: "unknown" });
  }

  return titles;
}

async function handleTrack(req: Request): Promise<Response> {
  const options = handleOptions(req);
  if (options) {
    return options;
  }

  if (req.method !== "POST") {
    return json(405, { error: "Method not allowed" }, req);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim() ?? "";
  const serviceRoleKey =
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim() ?? "";

  if (!supabaseUrl || !serviceRoleKey) {
    console.error("track_configuration_missing");
    return json(503, { error: CONFIG_ERROR }, req);
  }

  try {
    const contentLengthHeader = req.headers.get("content-length")?.trim() ?? "";
    if (contentLengthHeader) {
      const contentLength = Number(contentLengthHeader);
      if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
        return json(413, { error: BODY_TOO_LARGE_ERROR }, req);
      }
    }

    const admin = adminClient();

    // Per-IP accounting runs before the body is read (the declared
    // length check above still rejects oversized bodies cheaply),
    // so malformed or chunked floods consume quota instead of being
    // rejected for free, and token validation below is never reached
    // once this bucket is exhausted.
    const ip = clientIp(req.headers);
    const allowedPerIp = await registerTrackAttempt(admin, `trk|${ip}`, 600);
    if (allowedPerIp === null) {
      return json(500, { error: GENERIC_FAILURE_ERROR }, req);
    }
    if (!allowedPerIp) {
      return json(429, { error: RATE_LIMIT_ERROR }, req);
    }

    const bodyResult = await readLimitedBody(req);
    if (bodyResult.kind === "too_large") {
      return json(413, { error: BODY_TOO_LARGE_ERROR }, req);
    }
    if (bodyResult.kind === "error") {
      return json(400, { error: INVALID_REQUEST_ERROR }, req);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(bodyResult.text);
    } catch {
      return json(400, { error: INVALID_REQUEST_ERROR }, req);
    }

    if (!isRecord(payload)) {
      return json(400, { error: INVALID_REQUEST_ERROR }, req);
    }

    const eventsRaw: unknown = payload.events;
    if (!Array.isArray(eventsRaw) || eventsRaw.length > MAX_EVENTS) {
      return json(400, { error: INVALID_REQUEST_ERROR }, req);
    }

    // Identity is optional: a valid bearer with an active role is
    // authenticated; everything else is treated as anonymous.
    const caller = await getCaller(req);
    let userId: string | null = null;
    let callerEmail: string | null = null;
    let callerRole: "owner" | "council" | "student" | null = null;

    if (caller) {
      const resolvedRole = await getRole(caller.userId);
      if (resolvedRole !== null) {
        userId = caller.userId;
        callerEmail = caller.email;
        callerRole = resolvedRole;
      }
    }

    if (userId) {
      const allowedPerUser = await registerTrackAttempt(
        admin,
        `trk|${userId}`,
        1500,
      );
      if (allowedPerUser === null) {
        return json(500, { error: GENERIC_FAILURE_ERROR }, req);
      }
      if (!allowedPerUser) {
        return json(429, { error: RATE_LIMIT_ERROR }, req);
      }
    }

    const device = deviceFromRequest(req, payload.client);

    const distinctDocIds: string[] = [];
    const seenDocIds = new Set<string>();
    for (const rawEvent of eventsRaw) {
      if (!isRecord(rawEvent)) {
        continue;
      }
      const rawDocId: unknown = rawEvent.doc_id;
      if (typeof rawDocId !== "string") {
        continue;
      }
      const normalizedDocId = rawDocId.trim().toLowerCase();
      if (!UUID_PATTERN.test(normalizedDocId) || seenDocIds.has(normalizedDocId)) {
        continue;
      }
      seenDocIds.add(normalizedDocId);
      distinctDocIds.push(normalizedDocId);
    }

    const docTitles = await loadDocumentTitles(admin, distinctDocIds);

    const rows: Record<string, unknown>[] = [];
    for (const rawEvent of eventsRaw) {
      if (!isRecord(rawEvent)) {
        continue;
      }

      const rawEventName: unknown = rawEvent.event;
      if (
        typeof rawEventName !== "string" ||
        !ALL_TRACK_EVENT_SET.has(rawEventName)
      ) {
        continue;
      }
      if (!userId && !ANONYMOUS_TRACK_EVENT_SET.has(rawEventName)) {
        continue;
      }
      const eventName = rawEventName as TrackEventName;

      let docId: string | null = null;
      let docTitle: string | null = null;
      const rawDocId: unknown = rawEvent.doc_id;
      if (typeof rawDocId === "string") {
        const normalizedDocId = rawDocId.trim().toLowerCase();
        if (UUID_PATTERN.test(normalizedDocId)) {
          const title = docTitles.get(normalizedDocId);
          if (title !== undefined) {
            docId = normalizedDocId;
            docTitle = cleanText(title, 500);
          }
        }
      }

      const row: Record<string, unknown> = {
        event: eventName,
        ...(userId && callerRole
          ? { user_id: userId, email: callerEmail, role: callerRole }
         : {}),
        doc_id: docId,
        doc_title: docTitle,
        path: cleanPath(rawEvent.path),
        session_id: device.session_id,
        device_id: device.device_id,
        ip: device.ip,
        country: device.country,
        city: device.city,
        user_agent: device.user_agent,
        browser: device.browser,
        os: device.os,
        device_type: device.device_type,
        screen: device.screen,
        language: device.language,
        timezone: device.timezone,
        severity: eventName === "violation" ? 1 : 0,
        detail: cleanDetail(rawEvent.detail),
      };
      rows.push(row);
    }

    if (rows.length > 0) {
      await logActivity(admin, rows);
    }

    return json(200, { ok: true, accepted: rows.length }, req);
  } catch {
    console.error("track_failed", { code: "unknown" });
    return json(500, { error: GENERIC_FAILURE_ERROR }, req);
  }
}

Deno.serve(handleTrack);
