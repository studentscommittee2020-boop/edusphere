/**
 * Returns the stamped PDF bytes for one library document.
 *
 * Opening a document is a two-call delivery-grant flow: first
 * `{ document_id, action: "grant" }` issues a short-lived grant after the
 * role, ban, terms, quota and velocity checks, then
 * `{ document_id, grant_id }` consumes that grant exactly once. The storage
 * path is used only inside this function. The document is downloaded with
 * the service role, stamped per request with the caller's name and email
 * and a fresh per-view serial, and the stamped bytes are returned directly
 * to the browser. If stamping fails the function fails closed with a 500
 * and never returns the unstamped file. The document_views row (with its
 * view_code) is inserted before stamping, as the contract requires, so the
 * serial can be stamped into the delivered copy.
 */

import * as PDFLib from "https://esm.sh/pdf-lib@1.17.1";
import {
  adminClient,
  corsHeaders,
  getCaller,
  getRole,
  handleOptions,
  json as jsonResponse,
  setRequestOrigin,
} from "../_shared/common.ts";
import { deviceFromRequest, logActivity } from "../_shared/device.ts";
import { stampPdf } from "../_shared/stamp.ts";

/**
 * JSON errors from this function are never stored by a browser or shared
 * cache. The successful PDF response sets the same header separately.
 */
function json(status: number, body: unknown, req?: Request): Response {
  const response = jsonResponse(status, body, req);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

const MAX_BODY_BYTES = 16 * 1024;
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT_MAX_VIEWS_PER_HOUR = 120;
// The private library bucket and the upload contract both allow 50 MiB.
// Rejecting at 25 MiB made otherwise valid uploaded documents unusable.
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const GRANT_TTL_SECONDS = 60;
const VELOCITY_MAX_DISTINCT_DOCUMENTS = 15;
const VELOCITY_WINDOW_MINUTES = 10;
// Alphabet and length shared with the database `new_view_code()` helper
// (migration 107). Codes are generated here with rejection sampling from a
// cryptographic source so the serial carries no modulo bias.
const VIEW_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const VIEW_CODE_LENGTH = 8;
const MAX_VIEW_CODE_ATTEMPTS = 5;

interface DocumentRow {
  id: string;
  title: string;
  kind: string;
  storage_path: string;
}

interface StudentWatermarkRow {
  full_name: string;
  email: string;
  status: string;
}

export interface StampedPdfHeadersInput {
  title: string;
  kind: string;
  watermark: { name: string; email: string };
  viewCode?: string;
  contentLength?: number;
}

/**
 * Headers for a stamped-PDF response: the shared CORS headers plus the
 * document metadata headers, exposed to browser JavaScript via
 * `Access-Control-Expose-Headers`. When a per-view serial is supplied it
 * is exposed as `X-View-Code` as well.
 */
export function buildStampedPdfHeaders(
  input: StampedPdfHeadersInput,
): Record<string, string> {
  const viewCode = input.viewCode?.trim() ?? "";
  const headers: Record<string, string> = {
    ...corsHeaders,
    "Access-Control-Expose-Headers": viewCode
      ? "X-Doc-Title, X-Doc-Kind, X-Watermark, X-View-Code"
      : "X-Doc-Title, X-Doc-Kind, X-Watermark",
    "Cache-Control": "no-store",
    "Content-Type": "application/pdf",
    Vary: "Origin",
    "X-Doc-Kind": input.kind,
    "X-Doc-Title": encodeURIComponent(input.title),
    "X-Watermark": encodeURIComponent(
      JSON.stringify({
        name: input.watermark.name,
        email: input.watermark.email,
      }),
    ),
  };

  if (viewCode) {
    headers["X-View-Code"] = viewCode;
  }

  if (input.contentLength !== undefined) {
    headers["Content-Length"] = String(input.contentLength);
  }

  return headers;
}

/**
 * Generates one 8-character view serial from the shared alphabet using
 * rejection sampling over cryptographic random bytes (no modulo bias, no
 * predictable PRNG). Throws when no cryptographic source is available;
 * the caller fails closed.
 */
function generateViewCode(): string {
  const alphabetLength = VIEW_CODE_ALPHABET.length;
  const acceptanceLimit =
    Math.floor(256 / alphabetLength) * alphabetLength;
  const randomBytes = new Uint8Array(VIEW_CODE_LENGTH);
  let code = "";

  while (code.length < VIEW_CODE_LENGTH) {
    globalThis.crypto.getRandomValues(randomBytes);
    for (const byte of randomBytes) {
      if (byte >= acceptanceLimit) {
        continue;
      }
      const character = VIEW_CODE_ALPHABET[byte % alphabetLength];
      if (character !== undefined) {
        code += character;
      }
      if (code.length >= VIEW_CODE_LENGTH) {
        break;
      }
    }
  }

  return code;
}

type AdminClient = ReturnType<typeof adminClient>;

type BodyReadResult =
  | { ok: true; payload: unknown }
  | { ok: false; response: Response };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

function hasOversizedDeclaredBody(req: Request): boolean {
  const contentLength = req.headers.get("content-length");
  if (contentLength === null) {
    return false;
  }
  const parsedLength = Number(contentLength);
  return Number.isFinite(parsedLength) && parsedLength > MAX_BODY_BYTES;
}

async function readJsonBody(req: Request): Promise<BodyReadResult> {
  if (hasOversizedDeclaredBody(req)) {
    return {
      ok: false,
      response: json(413, { error: "Request body too large." }, req),
    };
  }

  let rawBody = "";

  if (req.body === null) {
    // Some runtimes and test doubles expose only text(). Streamed bodies
    // below are capped while they are read instead of being fully buffered
    // before their size is known.
    try {
      rawBody = await req.text();
    } catch {
      return {
        ok: false,
        response: json(400, { error: "Invalid request." }, req),
      };
    }

    if (new TextEncoder().encode(rawBody).byteLength > MAX_BODY_BYTES) {
      return {
        ok: false,
        response: json(413, { error: "Request body too large." }, req),
      };
    }
  } else {
    const reader = req.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let totalBytes = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        if (!value) {
          return {
            ok: false,
            response: json(400, { error: "Invalid request." }, req),
          };
        }

        totalBytes += value.byteLength;
        if (totalBytes > MAX_BODY_BYTES) {
          await reader.cancel().catch(() => undefined);
          return {
            ok: false,
            response: json(413, { error: "Request body too large." }, req),
          };
        }

        try {
          rawBody += decoder.decode(value, { stream: true });
        } catch {
          return {
            ok: false,
            response: json(400, { error: "Invalid request." }, req),
          };
        }
      }

      try {
        rawBody += decoder.decode();
      } catch {
        return {
          ok: false,
          response: json(400, { error: "Invalid request." }, req),
        };
      }
    } catch {
      return {
        ok: false,
        response: json(400, { error: "Invalid request." }, req),
      };
    } finally {
      reader.releaseLock();
    }
  }

  try {
    return { ok: true, payload: JSON.parse(rawBody) as unknown };
  } catch {
    return {
      ok: false,
      response: json(400, { error: "Invalid request." }, req),
    };
  }
}

interface CallerAuthLookup {
  banned: boolean;
  displayName: string | null;
}

function cleanDisplayName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, "")
    .trim()
    .slice(0, 120);
  return cleaned ? cleaned : null;
}

function displayNameFromMetadata(metadata: unknown): string | null {
  if (!isRecord(metadata)) {
    return null;
  }
  return (
    cleanDisplayName(metadata["full_name"]) ??
    cleanDisplayName(metadata["name"]) ??
    cleanDisplayName(metadata["display_name"])
  );
}

// Fail closed: a present-but-unparseable banned_until must be treated as
// banned, never as "not banned". Only an absent/empty value means no ban.
function isBannedUntil(bannedUntil: unknown): boolean {
  if (bannedUntil === null || bannedUntil === undefined) {
    return false;
  }
  if (typeof bannedUntil === "string") {
    if (bannedUntil.trim() === "") {
      return false;
    }
    const parsed = Date.parse(bannedUntil);
    return Number.isNaN(parsed) ? true : parsed > Date.now();
  }
  if (typeof bannedUntil === "number" && Number.isFinite(bannedUntil)) {
    const milliseconds =
      bannedUntil > 100_000_000_000 ? bannedUntil : bannedUntil * 1000;
    return milliseconds > Date.now();
  }
  return true;
}

async function lookupCallerAuth(
  admin: AdminClient,
  userId: string,
): Promise<CallerAuthLookup> {
  try {
    const { data, error } = await admin.auth.admin.getUserById(userId);
    if (error || !data.user) {
      console.error("get_document_caller_lookup_failed", {
        code: error?.code ?? "unknown",
      });
      return { banned: true, displayName: null };
    }

    const user: unknown = data.user;
    let bannedUntil: unknown;
    let displayName: string | null = null;

    if (user !== null && typeof user === "object") {
      const record = user as Record<string, unknown>;
      bannedUntil = record["banned_until"];
      displayName = displayNameFromMetadata(record["user_metadata"]);
    }

    return { banned: isBannedUntil(bannedUntil), displayName };
  } catch {
    console.error("get_document_caller_lookup_failed", { code: "unknown" });
    return { banned: true, displayName: null };
  }
}

type DocumentLoadResult =
  | { ok: true; document: DocumentRow }
  | { ok: false; response: Response };

async function loadDocument(
  admin: AdminClient,
  documentId: string,
  req: Request,
): Promise<DocumentLoadResult> {
  const { data: documentData, error: documentError } = await admin
    .from("documents")
    .select("id, title, kind, storage_path")
    .eq("id", documentId)
    .maybeSingle();

  if (documentError) {
    console.error("get_document_load_failed", {
      code: documentError.code ?? "unknown",
    });
    return {
      ok: false,
      response: json(
        500,
        { error: "Could not prepare that document. Try again." },
        req,
      ),
    };
  }

  const document = documentData as DocumentRow | null;
  if (!document) {
    return {
      ok: false,
      response: json(404, { error: "Document not found." }, req),
    };
  }

  if (!document.storage_path) {
    console.error("get_document_missing_storage_path");
    return {
      ok: false,
      response: json(
        500,
        { error: "Could not prepare that document. Try again." },
        req,
      ),
    };
  }

  return { ok: true, document };
}

/**
 * Runs auxiliary activity logging without delaying the response the caller
 * is waiting for when the Supabase runtime offers waitUntil. In runtimes
 * without it (tests, plain Deno) the log is awaited, preserving the
 * deterministic behaviour those environments rely on. logActivity itself
 * never throws; the catch at the call site is a second belt.
 */
async function runAfterResponseLogging(task: Promise<void>): Promise<void> {
  const runtime: unknown = (
    globalThis as unknown as { EdgeRuntime?: unknown }
  ).EdgeRuntime;

  if (runtime !== null && typeof runtime === "object" && "waitUntil" in runtime) {
    const waitUntil: unknown = (
      runtime as { waitUntil: unknown }
    ).waitUntil;
    if (typeof waitUntil === "function") {
      try {
        (runtime as { waitUntil: (promise: Promise<void>) => void }).waitUntil(
          task,
        );
        return;
      } catch {
        // Fall through and await the task in this runtime instead.
      }
    }
  }

  await task;
}

Deno.serve(async (req: Request): Promise<Response> => {
  const optionsResponse = handleOptions(req);
  if (optionsResponse) return optionsResponse;
  setRequestOrigin(req);

  if (req.method !== "POST") {
    return json(405, { error: "Method not allowed" }, req);
  }

  if (hasOversizedDeclaredBody(req)) {
    return json(413, { error: "Request body too large." }, req);
  }

  try {
    const caller = await getCaller(req);
    if (!caller) {
      return json(401, { error: "Sign in first." }, req);
    }

    const admin = adminClient();

    // Order per contract: auth -> role -> ban -> terms -> grant checks.
    // getRole resolves students through `student_access_active`, so a
    // revoked student or an inactive/expired access code fails here.
    const role = await getRole(caller.userId);
    if (role === null) {
      return json(
        403,
        { error: "You do not have access to this document." },
        req,
      );
    }

    const callerAuth = await lookupCallerAuth(admin, caller.userId);
    if (callerAuth.banned) {
      return json(
        403,
        { error: "You do not have access to this document." },
        req,
      );
    }

    // Terms gate (students only; staff are exempt). Fail closed: a lookup
    // failure is a 500, never a pass. Checked again on consume, so a terms
    // change between grant and consume is still honoured.
    if (role === "student") {
      const { data: termsData, error: termsError } = await admin.rpc(
        "student_terms_accepted",
        { p_user_id: caller.userId },
      );
      if (termsError) {
        console.error("get_document_terms_check_failed", {
          code: termsError.code ?? "unknown",
        });
        return json(
          500,
          { error: "Could not prepare that document. Try again." },
          req,
        );
      }
      const termsAccepted: unknown = termsData;
      if (termsAccepted !== true) {
        return json(
          403,
          { error: "Accept the terms first.", code: "terms_required" },
          req,
        );
      }
    }

    const body = await readJsonBody(req);
    if (!body.ok) {
      return body.response;
    }
    const payload: unknown = body.payload;

    if (!isRecord(payload)) {
      return json(400, { error: "Invalid request." }, req);
    }

    const documentIdRaw: unknown = payload.document_id;
    if (!isUuid(documentIdRaw)) {
      return json(400, { error: "Invalid request." }, req);
    }
    const documentId = documentIdRaw;

    const actionRaw: unknown = payload.action;
    const grantIdRaw: unknown = payload.grant_id;
    const consumeGrantId: string | null = isUuid(grantIdRaw)
      ? grantIdRaw
      : null;
    const device = deviceFromRequest(req);

    // ---- Grant mode: quota -> velocity -> document exists -> issue. ----
    if (actionRaw === "grant" && grantIdRaw === undefined) {
      const windowStart = new Date(
        Date.now() - RATE_LIMIT_WINDOW_MS,
      ).toISOString();

      // head:true asks PostgREST for the count only; transferring up to a
      // page of view ids just to count them wasted bandwidth on every open.
      const {
        data: viewData,
        count: viewCount,
        error: viewCountError,
      } = await admin
        .from("document_views")
        .select("id", { count: "exact", head: true })
        .eq("user_id", caller.userId)
        .gte("viewed_at", windowStart);

      if (viewCountError) {
        console.error("get_document_view_count_failed", {
          code: viewCountError.code ?? "unknown",
        });
        return json(
          500,
          { error: "Could not prepare that document. Try again." },
          req,
        );
      }

      const recentViewCount =
        viewCount ?? (Array.isArray(viewData) ? viewData.length : 0);
      if (recentViewCount >= RATE_LIMIT_MAX_VIEWS_PER_HOUR) {
        return json(
          429,
          { error: "Too many documents opened. Try again later." },
          req,
        );
      }

      // Velocity throttle (students): once 15 distinct documents have been
      // granted in the last 10 minutes, further grants are refused and the
      // attempt is recorded as a severity-2 violation. Staff are trusted
      // operators and stay under the hourly quota above instead.
      if (role === "student") {
        const { data: distinctData, error: distinctError } = await admin.rpc(
          "recent_distinct_docs",
          { p_user: caller.userId, p_minutes: VELOCITY_WINDOW_MINUTES },
        );
        if (distinctError) {
          console.error("get_document_velocity_count_failed", {
            code: distinctError.code ?? "unknown",
          });
          return json(
            500,
            { error: "Could not prepare that document. Try again." },
            req,
          );
        }

        const distinctRaw: unknown = distinctData;
        const parsedDistinct =
          typeof distinctRaw === "number"
            ? distinctRaw
            : typeof distinctRaw === "string"
              ? Number(distinctRaw)
              : Number.NaN;

        if (!Number.isFinite(parsedDistinct) || parsedDistinct < 0) {
          console.error("get_document_velocity_count_invalid");
          return json(
            500,
            { error: "Could not prepare that document. Try again." },
            req,
          );
        }

        const distinctDocuments = Math.floor(parsedDistinct);
        if (distinctDocuments >= VELOCITY_MAX_DISTINCT_DOCUMENTS) {
          try {
            const task = logActivity(admin, [
              {
                event: "violation",
                user_id: caller.userId,
                doc_id: documentId,
                path: `/view/${documentId}`,
                severity: 2,
                detail: {
                  kind: "velocity",
                  distinct_documents: distinctDocuments,
                  window_minutes: VELOCITY_WINDOW_MINUTES,
                },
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
                session_id: device.session_id,
              },
            ]).catch(() => {
              console.error("get_document_activity_log_failed");
            });
            await runAfterResponseLogging(task);
          } catch {
            console.error("get_document_activity_log_failed");
          }

          return json(
            429,
            {
              error:
                "You are opening documents very quickly. Wait a few minutes and try again.",
            },
            req,
          );
        }
      }

      // The grant is bound to a real document row (and the foreign key on
      // it); an unknown id is a plain 404 here, not a failed insert later.
      const loadedForGrant = await loadDocument(admin, documentId, req);
      if (!loadedForGrant.ok) {
        return loadedForGrant.response;
      }

      const { data: grantData, error: grantError } = await admin.rpc(
        "issue_delivery_grant",
        {
          p_user: caller.userId,
          p_doc: documentId,
          p_device: device.device_id,
          p_ttl_seconds: GRANT_TTL_SECONDS,
        },
      );
      if (grantError) {
        console.error("get_document_grant_issue_failed", {
          code: grantError.code ?? "unknown",
        });
        return json(
          500,
          { error: "Could not prepare that document. Try again." },
          req,
        );
      }

      const issuedGrantId: unknown = grantData;
      if (!isUuid(issuedGrantId)) {
        console.error("get_document_grant_issue_invalid");
        return json(
          500,
          { error: "Could not prepare that document. Try again." },
          req,
        );
      }

      return json(
        200,
        { grant_id: issuedGrantId, expires_in: GRANT_TTL_SECONDS },
        req,
      );
    }

    // ---- Consume mode: everything else must carry a valid grant_id. ----
    if (actionRaw !== undefined || consumeGrantId === null) {
      return json(400, { error: "Invalid request." }, req);
    }
    const grantId = consumeGrantId;

    // Atomic single-use consumption in the database: a missing, expired,
    // already-used or mismatched grant (user/document/device) is refused
    // here before any bytes are touched. An rpc failure fails closed.
    const { data: consumedData, error: consumeError } = await admin.rpc(
      "consume_delivery_grant",
      {
        p_grant: grantId,
        p_user: caller.userId,
        p_doc: documentId,
        p_device: device.device_id,
      },
    );
    if (consumeError) {
      console.error("get_document_grant_consume_failed", {
        code: consumeError.code ?? "unknown",
      });
      return json(
        500,
        { error: "Could not prepare that document. Try again." },
        req,
      );
    }
    const grantConsumed: unknown = consumedData;
    if (grantConsumed !== true) {
      return json(403, { error: "Open the document again." }, req);
    }

    const loadedDocument = await loadDocument(admin, documentId, req);
    if (!loadedDocument.ok) {
      return loadedDocument.response;
    }
    const document = loadedDocument.document;

    // Staff watermarks carry the council member's own name when the account
    // has one (user_metadata.full_name, set at create_council time); the
    // email is always present. Students are stamped from their students row.
    let watermarkName = callerAuth.displayName ?? caller.email;
    let watermarkEmail = caller.email;

    if (role === "student") {
      const { data: studentData, error: studentError } = await admin
        .from("students")
        .select("full_name, email, status")
        .eq("user_id", caller.userId)
        .maybeSingle();

      if (studentError) {
        console.error("get_document_student_load_failed", {
          code: studentError.code ?? "unknown",
        });
        return json(
          500,
          { error: "Could not prepare that document. Try again." },
          req,
        );
      }

      const student = studentData as StudentWatermarkRow | null;
      // Re-check status at watermark time: getRole resolved moments ago and
      // a revocation in between must not slip a stamped copy out the door.
      if (!student || student.status !== "active") {
        return json(
          403,
          { error: "You do not have access to this document." },
          req,
        );
      }

      watermarkName = student.full_name;
      watermarkEmail = student.email;
    }

    if (watermarkName.trim() === "" || watermarkEmail.trim() === "") {
      console.error("get_document_missing_watermark_identity");
      return json(
        500,
        { error: "Could not prepare that document. Try again." },
        req,
      );
    }

    // Record the view FIRST (per contract) with a fresh per-view serial:
    // the serial must exist before stamping because it is stamped into
    // the footer and metadata. Only uniqueness collisions are retried
    // (with a freshly generated serial); every other failure fails closed.
    let issuedViewCode: string | null = null;
    for (
      let attempt = 0;
      attempt < MAX_VIEW_CODE_ATTEMPTS;
      attempt += 1
    ) {
      const candidate = generateViewCode();
      const { error: viewInsertError } = await admin
        .from("document_views")
        .insert({
          document_id: document.id,
          user_id: caller.userId,
          view_code: candidate,
        });

      if (!viewInsertError) {
        issuedViewCode = candidate;
        break;
      }

      if (viewInsertError.code !== "23505") {
        console.error("get_document_view_record_failed", {
          code: viewInsertError.code ?? "unknown",
        });
        return json(
          500,
          { error: "Could not prepare that document. Try again." },
          req,
        );
      }
      // Unique violation on view_code: loop and mint a fresh serial.
    }

    if (issuedViewCode === null) {
      console.error("get_document_view_code_collision");
      return json(
        500,
        { error: "Could not prepare that document. Try again." },
        req,
      );
    }
    const viewCode = issuedViewCode;

    const { data: downloadData, error: downloadError } = await admin.storage
      .from("library")
      .download(document.storage_path);

    if (downloadError || !downloadData) {
      console.error("get_document_download_failed");
      return json(
        500,
        { error: "Could not prepare that document. Try again." },
        req,
      );
    }

    if (downloadData.size > MAX_PDF_BYTES) {
      return json(413, { error: "Document is too large." }, req);
    }

    let inputBytes: Uint8Array;
    try {
      inputBytes = new Uint8Array(await downloadData.arrayBuffer());
    } catch {
      console.error("get_document_download_failed");
      return json(
        500,
        { error: "Could not prepare that document. Try again." },
        req,
      );
    }

    if (inputBytes.byteLength > MAX_PDF_BYTES) {
      return json(413, { error: "Document is too large." }, req);
    }

    let stampedBytes: Uint8Array;
    try {
      stampedBytes = await stampPdf(PDFLib, inputBytes, {
        name: watermarkName,
        email: watermarkEmail,
        issuedAt: new Date(),
        viewCode,
      });
    } catch {
      console.error("get_document_stamp_failed");
      return json(
        500,
        { error: "Could not prepare that document. Try again." },
        req,
      );
    }

    try {
      const task = logActivity(admin, [
        {
          event: "doc_view",
          user_id: caller.userId,
          doc_id: document.id,
          doc_title: document.title,
          path: `/view/${document.id}`,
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
          session_id: device.session_id,
        },
      ]).catch(() => {
        console.error("get_document_activity_log_failed");
      });
      await runAfterResponseLogging(task);
    } catch {
      console.error("get_document_activity_log_failed");
    }

    // Re-sync the shared CORS origin immediately before building the PDF
    // response. There is no await between this call and the synchronous
    // header construction below, so another in-flight request cannot
    // replace the Origin between the two operations.
    setRequestOrigin(req);

    return new Response(stampedBytes, {
      status: 200,
      headers: buildStampedPdfHeaders({
        title: document.title,
        kind: document.kind,
        watermark: {
          name: watermarkName,
          email: watermarkEmail,
        },
        viewCode,
        contentLength: stampedBytes.byteLength,
      }),
    });
  } catch {
    console.error("get_document_unexpected_failure");
    return json(
      500,
      { error: "Could not prepare that document. Try again." },
      req,
    );
  }
});
