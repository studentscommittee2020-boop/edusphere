import type { Caller, Env, RouteHandler } from "../env";
import {
  HttpError,
  assertSameSiteWrite,
  fail,
  json,
  readJson,
} from "../http";
import { requireCaller } from "../auth";
import { generateViewCode } from "../crypto";
import {
  cleanString,
  intInRange,
  isUuid,
  likeEscape,
  oneOf,
} from "../validate";
import { deviceFromRequest } from "../device";
import { logActivity } from "../activity";
import { consumeGrant, recentDistinctDocs, tryIssueGrant } from "../grants";
import { stampPdf } from "../stamp";
import { assertPayGuard } from "../payGuard";

/**
 * Document delivery (grant + open) and library listing:
 *   POST /api/documents/grant { document_id }            -> { grant_id }
 *   POST /api/documents/open  { document_id, grant_id }  -> stamped PDF
 * Order: auth -> CSRF -> terms (students) -> quota + pending grants ->
 * velocity (students) -> grant issue/consume -> document_views row ->
 * R2 read -> stamp -> bytes. Fail closed: unstamped bytes are
 * never returned. Quota is enforced both when a grant is issued
 * (views already delivered plus still-valid unused grants, checked
 * atomically in grants.ts) and again with an atomic conditional
 * view-row insert at open time, so pre-issued grants cannot be
 * spent past the hourly cap and concurrent opens cannot race it.
 */

const PREPARE_ERROR = "Could not prepare that document. Try again.";
const ACCESS_ERROR = "You do not have access to this document.";
const LOAD_ERROR = "Could not load documents.";
const CURRENT_TERMS_VERSION = "v1";
const GRANT_TTL_SECONDS = 60;
const QUOTA_MAX_VIEWS_PER_HOUR = 120;
const QUOTA_MSG = "Too many documents opened. Try again later.";
const QUOTA_WINDOW_MS = 60 * 60 * 1000;
const VELOCITY_MAX_DISTINCT_DOCUMENTS = 15;
const VELOCITY_WINDOW_MINUTES = 10;
const MAX_PDF_BYTES = 50 * 1024 * 1024;
const MAX_VIEW_CODE_ATTEMPTS = 5;
const SEMESTER_PATTERN = /^(LS[1-9]|MS[1-9]|CONCOURS|OLD)$/;
const TRACKS = ["french", "english", "arabic"] as const;
const KINDS = ["past_exam", "mock_exam", "guide", "notes", "other"] as const;
const EXAM_TYPES = ["midterm", "final", "resit", "other"] as const;

interface DocumentListRow {
  id: string;
  title: string;
  semester: string;
  track: string;
  course: string;
  kind: string;
  exam_type: string | null;
  year: number | null;
  file_size: number;
  created_at: string;
}

interface CourseRow {
  semester: string;
  track: string;
  course: string;
  kind: string;
  count: number;
}

interface DocumentCoreRow {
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

interface CountRow {
  c: number;
}

type DbParam = string | number | null;

function nonEmptyParam(url: URL, name: string): string | null {
  const raw = url.searchParams.get(name);
  return raw === null || raw.trim() === "" ? null : raw;
}

function parseBoundedIntParam(
  url: URL,
  name: string,
  min: number,
  max: number,
  fallback: number,
): number {
  const raw = nonEmptyParam(url, name);
  if (raw === null) {
    return fallback;
  }
  if (!/^\d+$/.test(raw.trim())) {
    fail(400, "Invalid request.");
  }
  const parsed = intInRange(Number(raw.trim()), min, max);
  if (parsed === null) {
    fail(400, "Invalid request.");
  }
  return parsed;
}

/**
 * A storage_path comes from a DB row, so treat it as untrusted even
 * though the upload route is the only writer: refuse anything that
 * could escape the bucket layout (traversal segments, backslashes,
 * schemes, control characters) instead of handing it to R2.
 */
function isSafeStoragePath(path: string): boolean {
  if (path.length === 0 || path.length > 500) return false;
  if (path.startsWith("/") || path.includes("\\") || path.includes("://")) return false;
  if (/[\u0000-\u001F\u007F]/.test(path)) return false;
  return path.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

/**
 * Watermark identity hardening: bound the length and remove control
 * characters and lone surrogates (which would make
 * encodeURIComponent throw for the header value) before the name /
 * email is stamped into the PDF or echoed in X-Watermark.
 */
function cleanWatermarkIdentity(value: string, maxCodePoints: number): string {
  let result = "";
  let count = 0;
  for (const character of value.normalize("NFC")) {
    if (count >= maxCodePoints) break;
    const codePoint = character.codePointAt(0) ?? 63;
    if (codePoint < 32 || codePoint === 127) {
      result += " ";
    } else if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      result += "?";
    } else {
      result += character;
    }
    count += 1;
  }
  return result.trim();
}

/** Header-safe encoding for DB-sourced text (titles): same cleanup as
 *  the watermark identity, then URI-encoded so CR/LF can never break
 *  out of the header value. */
function encodeHeaderValue(value: string, maxCodePoints = 500): string {
  return encodeURIComponent(cleanWatermarkIdentity(value, maxCodePoints));
}

async function assertTermsAccepted(env: Env, caller: Caller): Promise<void> {
  if (caller.role !== "student") {
    return;
  }
  const row = await env.DB.prepare(
    "SELECT 1 AS present FROM terms_acceptances WHERE user_id = ? AND version = ? LIMIT 1",
  )
    .bind(caller.userId, CURRENT_TERMS_VERSION)
    .first<{ present: number }>();
  if (!row) {
    fail(403, "Accept the terms first.", "terms_required");
  }
}

async function loadDocument(env: Env, documentId: string): Promise<DocumentCoreRow | null> {
  const row = await env.DB.prepare(
    "SELECT id, title, kind, storage_path FROM documents WHERE id = ? LIMIT 1",
  )
    .bind(documentId)
    .first<DocumentCoreRow>();
  return row ?? null;
}

function isViewCodeCollision(error: unknown): boolean {
  // D1/SQLite reports a partial unique-index violation by index name
  // (uq_document_views_view_code) rather than table.column, so match
  // either signal; document_views has no other unique constraint to
  // confuse this with, and a false retry only burns one attempt.
  return (
    error instanceof Error &&
    /unique/i.test(error.message) &&
    /(view_code|document_views)/i.test(error.message)
  );
}

async function countViewsSince(env: Env, userId: string, sinceIso: string): Promise<number> {
  const countRow = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM document_views WHERE user_id = ? AND viewed_at >= ?",
  )
    .bind(userId, sinceIso)
    .first<CountRow>();
  const count = countRow ? Number(countRow.c) : 0;
  if (!Number.isFinite(count)) {
    fail(500, PREPARE_ERROR);
  }
  return count;
}

async function countPendingGrants(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS c FROM delivery_grants WHERE user_id = ? AND used_at IS NULL AND expires_at > ?",
  )
    .bind(userId, new Date().toISOString())
    .first<CountRow>();
  const count = row ? Number(row.c) : 0;
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

async function handleListDocuments(env: Env, url: URL): Promise<Response> {
  const clauses: string[] = [];
  const params: DbParam[] = [];
  const addEnum = <T extends string>(
    name: string,
    clause: string,
    values: readonly T[],
  ): void => {
    const raw = nonEmptyParam(url, name);
    if (raw === null) {
      return;
    }
    const value = oneOf(raw, values);
    if (value === null) {
      fail(400, "Invalid request.");
    }
    clauses.push(clause);
    params.push(value);
  };

  const semester = nonEmptyParam(url, "semester");
  if (semester !== null) {
    if (!SEMESTER_PATTERN.test(semester)) {
      fail(400, "Invalid request.");
    }
    clauses.push("semester = ?");
    params.push(semester);
  }

  addEnum("track", "track = ?", TRACKS);

  const courseRaw = nonEmptyParam(url, "course");
  if (courseRaw !== null) {
    const course = cleanString(courseRaw, 1, 200);
    if (course === null) {
      fail(400, "Invalid request.");
    }
    clauses.push("course = ?");
    params.push(course);
  }

  addEnum("kind", "kind = ?", KINDS);
  addEnum("exam_type", "exam_type = ?", EXAM_TYPES);

  // Fallback is unused: presence was just checked, so parseBoundedIntParam validates.
  if (nonEmptyParam(url, "year") !== null) {
    clauses.push("year = ?");
    params.push(parseBoundedIntParam(url, "year", 2000, 2100, 0));
  }

  const searchRaw = nonEmptyParam(url, "search");
  if (searchRaw !== null) {
    const search = cleanString(searchRaw, 1, 200);
    if (search === null) {
      fail(400, "Invalid request.");
    }
    const pattern = `%${likeEscape(search)}%`;
    clauses.push("(title LIKE ? ESCAPE '\\' OR course LIKE ? ESCAPE '\\')");
    params.push(pattern, pattern);
  }

  const limit = parseBoundedIntParam(url, "limit", 1, 500, 200);
  const offset = parseBoundedIntParam(url, "offset", 0, 1000000, 0);
  const whereSql = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
  const sql = `SELECT id, title, semester, track, course, kind, exam_type, year, file_size, created_at FROM documents${whereSql} ORDER BY semester ASC, track ASC, course ASC, kind ASC, exam_type ASC, year DESC, title ASC, id ASC LIMIT ? OFFSET ?`;
  params.push(limit, offset);

  const result = await env.DB.prepare(sql).bind(...params).all<DocumentListRow>();
  return json(
    200,
    result.results.map((row) => ({
      id: row.id,
      title: row.title,
      semester: row.semester,
      track: row.track,
      course: row.course,
      kind: row.kind,
      exam_type: row.exam_type,
      year: row.year === null ? null : Number(row.year),
      file_size: Number(row.file_size ?? 0),
      created_at: row.created_at,
    })),
  );
}

async function handleListCourses(env: Env): Promise<Response> {
  const result = await env.DB.prepare(
    "SELECT semester, track, course, kind, COUNT(*) AS count FROM documents GROUP BY semester, track, course, kind ORDER BY semester ASC, track ASC, course ASC, kind ASC",
  ).all<CourseRow>();
  return json(
    200,
    result.results.map((row) => ({
      semester: row.semester,
      track: row.track,
      course: row.course,
      kind: row.kind,
      count: Number(row.count ?? 0),
      doc_count: Number(row.count ?? 0),
    })),
  );
}

async function handleGrant(env: Env, req: Request, caller: Caller): Promise<Response> {
  await assertTermsAccepted(env, caller);

  const body = await readJson(req);
  const documentIdRaw: unknown = body["document_id"];
  if (!isUuid(documentIdRaw)) {
    fail(400, "Invalid request.");
  }
  const documentId = documentIdRaw;
  const device = deviceFromRequest(req);

  const windowStart = new Date(Date.now() - QUOTA_WINDOW_MS).toISOString();
  const recentViewCount = await countViewsSince(env, caller.userId, windowStart);
  // Count still-valid unused grants as well as delivered views:
  // otherwise a caller can mint a large burst of grants while the
  // view count is low and then spend all of them past the cap.
  const pendingGrantCount = await countPendingGrants(env, caller.userId);
  if (recentViewCount + pendingGrantCount >= QUOTA_MAX_VIEWS_PER_HOUR) {
    fail(429, QUOTA_MSG);
  }

  if (caller.role === "student") {
    const distinctDocuments = await recentDistinctDocs(
      env,
      caller.userId,
      VELOCITY_WINDOW_MINUTES,
    );
    if (distinctDocuments >= VELOCITY_MAX_DISTINCT_DOCUMENTS) {
      // logActivity never throws (activity.ts catches internally), so no wrapper is needed.
      await logActivity(env, [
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
          device,
        },
      ]);
      fail(429, "You are opening documents very quickly. Wait a few minutes and try again.");
    }
  }

  const document = await loadDocument(env, documentId);
  if (document === null) {
    fail(404, "Document not found.");
  }

  // Atomic backstop: the INSERT only lands while (delivered views +
  // live unused grants) is under the cap and, for students, distinct
  // documents in the velocity window is under its cap, so concurrent
  // grant requests cannot race past either limit between the checks
  // above and the insert.
  const grantId = await tryIssueGrant(
    env,
    caller.userId,
    documentId,
    device.device_id,
    GRANT_TTL_SECONDS,
    {
      maxActivePerHour: QUOTA_MAX_VIEWS_PER_HOUR,
      ...(caller.role === "student"
        ? {
            maxDistinctDocuments: VELOCITY_MAX_DISTINCT_DOCUMENTS,
            distinctWindowMinutes: VELOCITY_WINDOW_MINUTES,
          }
        : {}),
    },
  );
  if (grantId === null) {
    fail(429, QUOTA_MSG);
  }
  return json(200, { grant_id: grantId, expires_in: GRANT_TTL_SECONDS });
}

async function handleOpen(env: Env, req: Request, caller: Caller): Promise<Response> {
  await assertTermsAccepted(env, caller);

  const body = await readJson(req);
  const documentIdRaw: unknown = body["document_id"];
  const grantIdRaw: unknown = body["grant_id"];
  if (!isUuid(documentIdRaw) || !isUuid(grantIdRaw)) {
    fail(400, "Invalid request.");
  }
  const documentId = documentIdRaw;
  const grantId = grantIdRaw;
  const device = deviceFromRequest(req);

  // Pay guard: refuse before any R2 read once a daily ceiling is hit.
  await assertPayGuard(env, "open");

  // Re-check the hourly quota before consuming the grant so a burst
  // of grants minted earlier cannot be spent past the cap; the
  // view-row insert below re-checks atomically as well.
  const quotaWindowStart = new Date(Date.now() - QUOTA_WINDOW_MS).toISOString();
  const recentViewCount = await countViewsSince(env, caller.userId, quotaWindowStart);
  if (recentViewCount >= QUOTA_MAX_VIEWS_PER_HOUR) {
    fail(429, QUOTA_MSG);
  }

  const consumed = await consumeGrant(env, grantId, caller.userId, documentId, device.device_id);
  if (!consumed) {
    fail(403, "Open the document again.");
  }

  const document = await loadDocument(env, documentId);
  if (document === null) {
    fail(404, "Document not found.");
  }
  if (document.storage_path.trim() === "") {
    console.error("documents_open_missing_storage_path");
    fail(500, PREPARE_ERROR);
  }
  if (!isSafeStoragePath(document.storage_path)) {
    console.error("documents_open_unsafe_storage_path");
    fail(500, PREPARE_ERROR);
  }
  if (!(KINDS as readonly string[]).includes(document.kind)) {
    // kind is echoed in a response header; only contract enum values
    // may reach it, even if a row was written outside the CHECK.
    console.error("documents_open_invalid_kind");
    fail(500, PREPARE_ERROR);
  }

  let watermarkName = caller.fullName.trim() === "" ? caller.email : caller.fullName;
  let watermarkEmail = caller.email;
  if (caller.role === "student") {
    const student = await env.DB.prepare(
      "SELECT full_name, email, status FROM students WHERE user_id = ? LIMIT 1",
    )
      .bind(caller.userId)
      .first<StudentWatermarkRow>();
    if (!student || student.status !== "active") {
      fail(403, ACCESS_ERROR);
    }
    watermarkName = student.full_name;
    watermarkEmail = student.email;
  }
  watermarkName = cleanWatermarkIdentity(watermarkName, 120);
  watermarkEmail = cleanWatermarkIdentity(watermarkEmail, 254);
  if (watermarkName === "" || watermarkEmail === "") {
    console.error("documents_open_missing_watermark_identity");
    fail(500, PREPARE_ERROR);
  }

  let issuedViewCode: string | null = null;
  for (let attempt = 0; attempt < MAX_VIEW_CODE_ATTEMPTS; attempt += 1) {
    const candidate = generateViewCode();
    try {
      // Conditional insert: the view only lands while the rolling
      // hourly count is below the cap, atomically with the insert,
      // so concurrent opens cannot overshoot the quota. The grant
      // is already consumed at this point, so a quota rejection
      // here burns it (fail closed) rather than delivering bytes.
      const insertion = await env.DB.prepare(
        "INSERT INTO document_views (document_id, user_id, view_code, viewed_at) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM document_views WHERE user_id = ? AND viewed_at >= ?) < ?",
      )
        .bind(
          document.id,
          caller.userId,
          candidate,
          new Date().toISOString(),
          caller.userId,
          quotaWindowStart,
          QUOTA_MAX_VIEWS_PER_HOUR,
        )
        .run();
      if ((insertion.meta?.changes ?? 0) !== 1) {
        fail(429, QUOTA_MSG);
      }
      issuedViewCode = candidate;
      break;
    } catch (error) {
      if (error instanceof HttpError) {
        throw error;
      }
      if (isViewCodeCollision(error)) {
        continue;
      }
      console.error("documents_open_view_record_failed");
      fail(500, PREPARE_ERROR);
    }
  }
  if (issuedViewCode === null) {
    console.error("documents_open_view_code_collision");
    fail(500, PREPARE_ERROR);
  }
  const viewCode = issuedViewCode;

  const object = await env.LIB.get(document.storage_path);
  if (object === null) {
    console.error("documents_open_object_missing");
    fail(500, PREPARE_ERROR);
  }
  if (object.size > MAX_PDF_BYTES) {
    fail(413, "Document is too large.");
  }

  let inputBytes: Uint8Array;
  try {
    inputBytes = new Uint8Array(await object.arrayBuffer());
  } catch {
    console.error("documents_open_read_failed");
    fail(500, PREPARE_ERROR);
  }
  if (inputBytes.byteLength > MAX_PDF_BYTES) {
    fail(413, "Document is too large.");
  }
  if (![0x25, 0x50, 0x44, 0x46, 0x2d].every((byte, index) => inputBytes[index] === byte)) {
    console.error("documents_open_not_pdf");
    fail(500, PREPARE_ERROR);
  }

  let stampedBytes: Uint8Array;
  try {
    stampedBytes = await stampPdf(inputBytes, {
      name: watermarkName,
      email: watermarkEmail,
      issuedAt: new Date(),
      viewCode,
    });
  } catch {
    console.error("documents_open_stamp_failed");
    fail(500, PREPARE_ERROR);
  }

  // logActivity never throws, so no wrapper is needed here either.
  await logActivity(env, [
    {
      event: "doc_view",
      user_id: caller.userId,
      doc_id: document.id,
      doc_title: document.title,
      path: `/view/${document.id}`,
      device,
    },
  ]);

  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
    "Content-Disposition": "inline",
    "Content-Length": String(stampedBytes.byteLength),
    "Content-Type": "application/pdf",
    "X-Content-Type-Options": "nosniff",
    "X-Doc-Kind": document.kind,
    "X-Doc-Title": encodeHeaderValue(document.title),
    "X-View-Code": viewCode,
    "X-Watermark": encodeURIComponent(
      JSON.stringify({ name: watermarkName, email: watermarkEmail }),
    ),
  };
  return new Response(stampedBytes.slice().buffer, { status: 200, headers });
}

export const handle: RouteHandler = async (ctx) => {
  const { env, req, url, segments } = ctx;
  const documents = segments.length === 1 && segments[0] === "documents";
  const courses = segments.length === 1 && segments[0] === "courses";
  const grant = segments.length === 2 && segments[0] === "documents" && segments[1] === "grant";
  const open = segments.length === 2 && segments[0] === "documents" && segments[1] === "open";

  if (!documents && !courses && !grant && !open) {
    return null;
  }

  try {
    if (documents || courses) {
      if (req.method !== "GET") {
        return json(405, { error: "Method not allowed." });
      }
      await requireCaller(env, req);
      return documents ? await handleListDocuments(env, url) : await handleListCourses(env);
    }

    if (req.method !== "POST") {
      return json(405, { error: "Method not allowed." });
    }
    const caller = await requireCaller(env, req);
    assertSameSiteWrite(req);
    return grant ? await handleGrant(env, req, caller) : await handleOpen(env, req, caller);
  } catch (error) {
    if (error instanceof HttpError) {
      return json(
        error.status,
        error.code ? { error: error.message, code: error.code } : { error: error.message },
      );
    }
    console.error("documents_route_failed");
    return json(500, { error: documents || courses ? LOAD_ERROR : PREPARE_ERROR });
  }
};
