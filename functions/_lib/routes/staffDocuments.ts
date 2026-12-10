import type { Env, RouteHandler } from '../env';
import { assertSameSiteWrite, fail, handleError, HttpError, json, readJson } from '../http';
import { requireCaller } from '../auth';
import { logActivity } from '../activity';
import { deviceFromRequest } from '../device';
import { cleanString, intInRange, isUuid, oneOf } from '../validate';
import { uuid } from '../crypto';
import { assertPayGuard } from '../payGuard';

type RouteCtx = Parameters<RouteHandler>[0];

const MAX_FILE_BYTES = 50 * 1024 * 1024;
// The whole multipart request (file + meta + boundaries) is capped
// before formData() buffers it in memory; the meta JSON is tiny, so
// 2 MB of slack over the file limit is generous for honest clients.
// 50 MiB file + 2 MiB multipart overhead = 52 MiB exactly.
const MAX_UPLOAD_REQUEST_BYTES = 52 * 1024 * 1024;
const MAX_META_CHARS = 16384;
const SEMESTER_PATTERN = /^(LS[1-9]|MS[1-9]|CONCOURS|OLD)$/;
const TRACKS = ['french', 'english', 'arabic'] as const;
const KINDS = ['past_exam', 'mock_exam', 'guide', 'notes', 'other'] as const;
const EXAM_TYPES = ['midterm', 'final', 'resit', 'other'] as const;
const UPLOAD_ERROR = 'Could not upload that document. Try again.';
const DELETE_ERROR = 'Could not delete that document. Try again.';
// Per-caller rolling 24-hour upload budget. A compromised or careless
// staff account must not be able to burn unbounded R2 storage or
// Class A writes, so the budget is checked before any R2 put.
const UPLOAD_WINDOW_MS = 24 * 60 * 60 * 1000;
const COUNCIL_MAX_FILES_PER_24H = 400;
const COUNCIL_MAX_BYTES_PER_24H = 3 * 1024 * 1024 * 1024;
const OWNER_MAX_FILES_PER_24H = 1200;
const OWNER_MAX_BYTES_PER_24H = 9 * 1024 * 1024 * 1024;
const UPLOAD_LIMIT_ERROR = 'Daily upload limit reached. Try again tomorrow.';

interface UploadMeta {
  title: string;
  semester: string;
  track: (typeof TRACKS)[number];
  course: string;
  kind: (typeof KINDS)[number];
  exam_type: (typeof EXAM_TYPES)[number] | null;
  year: number | null;
}

interface UploadBudgetRow {
  doc_count: number | string | null;
  total_bytes: number | string | null;
}

interface FileLike {
  size: number;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUniqueError(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes('unique');
}

/**
 * D1 integer aggregates normally arrive as numbers, but tolerate a
 * numeric string from any driver or test double. Anything else
 * (null aggregate, non-finite) counts as zero.
 */
function budgetNumber(value: number | string | null): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function asFileLike(value: string | File | null): FileLike | null {
  if (value === null || typeof value !== 'object') return null;
  const candidate = value as { size?: unknown; arrayBuffer?: unknown };
  if (typeof candidate.arrayBuffer !== 'function') return null;
  const arrayBuffer = candidate.arrayBuffer as () => Promise<ArrayBuffer>;
  return {
    size:
      typeof candidate.size === 'number' && Number.isFinite(candidate.size)
        ? candidate.size
        : 0,
    arrayBuffer: () => arrayBuffer.call(value),
  };
}

async function sha256HexOfBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function rollbackObject(env: Env, storagePath: string): Promise<void> {
  try {
    await env.LIB.delete(storagePath);
  } catch {
    console.error('staff_documents_r2_rollback_failed');
  }
}

/**
 * A storage_path is only ever written by this route (validated
 * semester/track plus a hex digest), but delete must not hand an
 * arbitrary DB value to R2: refuse traversal segments, backslashes,
 * schemes and control characters before deleting a key.
 */
function isSafeStoragePath(path: string): boolean {
  if (path.length === 0 || path.length > 500) return false;
  if (path.startsWith('/') || path.includes('\\') || path.includes('://')) return false;
  if (/[\u0000-\u001F\u007F]/.test(path)) return false;
  return path
    .split('/')
    .every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

function replaceLoneSurrogates(value: string): string {
  let result = '';
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 63;
    result += codePoint >= 0xd800 && codePoint <= 0xdfff ? '?' : character;
  }
  return result;
}

/**
 * Title/course hygiene beyond cleanString: lone surrogates (possible
 * via JSON \uXXXX escapes) become ?, and invisible formatting
 * characters (bidi overrides, zero-width marks) are stripped so a
 * title cannot visually spoof its displayed text in the library.
 */
function cleanMetaText(value: unknown, min: number, max: number): string | null {
  const cleaned = cleanString(value, min, max);
  if (!cleaned) return null;
  const stripped = replaceLoneSurrogates(cleaned)
    .replace(/[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g, '')
    .trim();
  return stripped.length >= min && stripped.length <= max ? stripped : null;
}

/** Cheap structural PDF check beyond the magic bytes: a real PDF
 *  carries %%EOF near its end. Junk that merely starts with %PDF-
 *  is rejected at upload instead of failing later at stamp time. */
function hasPdfEofMarker(bytes: Uint8Array): boolean {
  const start = Math.max(0, bytes.byteLength - 8192);
  let tail = '';
  for (let index = start; index < bytes.byteLength; index += 1) {
    tail += String.fromCharCode(bytes[index] ?? 0);
  }
  return tail.includes('%%EOF');
}

function parseMeta(raw: unknown): UploadMeta {
  if (!isRecord(raw)) {
    fail(400, 'Document details are required.');
  }
  const title = cleanMetaText(raw.title, 1, 300);
  if (!title) fail(400, 'A valid title is required.');

  const semester = cleanString(raw.semester, 1, 16);
  if (!semester || !SEMESTER_PATTERN.test(semester)) {
    fail(400, 'A valid semester is required.');
  }

  const track = oneOf(raw.track, TRACKS);
  if (!track) fail(400, 'A valid track is required.');

  const course = cleanMetaText(raw.course, 1, 120);
  if (!course) fail(400, 'A valid course is required.');

  const kind = oneOf(raw.kind, KINDS);
  if (!kind) fail(400, 'A valid kind is required.');

  let examType: UploadMeta['exam_type'] = null;
  if (raw.exam_type !== undefined && raw.exam_type !== null) {
    examType = oneOf(raw.exam_type, EXAM_TYPES);
    if (!examType) fail(400, 'A valid exam session is required.');
  }

  let year: number | null = null;
  if (raw.year !== undefined && raw.year !== null) {
    year = intInRange(raw.year, 2000, 2100);
    if (year === null) fail(400, 'Year must be between 2000 and 2100.');
  }

  return { title, semester, track, course, kind, exam_type: examType, year };
}

// logActivity never throws (activity.ts catches internally), so no wrapper is needed.
async function logStaffDocumentAction(
  env: Env,
  req: Request,
  callerUserId: string,
  action: 'upload' | 'delete' | 'update',
  targetId: string,
  meta?: UploadMeta,
): Promise<void> {
  const detail: Record<string, string | number | boolean | null> = {
    action,
    target_id: targetId,
    ...(meta ? { kind: meta.kind, semester: meta.semester, track: meta.track } : {}),
  };
  await logActivity(env, [
    {
      event: 'staff_action',
      user_id: callerUserId,
      detail,
      device: deviceFromRequest(req),
    },
  ]);
}

async function handleUpload(ctx: RouteCtx): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);

  // Bound the request before the multipart parser buffers it: a
  // declared Content-Length over 52 MiB is rejected without
  // reading the body into memory. (Chunked bodies without a length
  // are bounded by the platform parser instead; see audit k3_upload.)
  const declaredLengthHeader = req.headers.get('content-length');
  const declaredLength =
    declaredLengthHeader === null ? Number.NaN : Number(declaredLengthHeader);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_UPLOAD_REQUEST_BYTES) {
    return json(413, { error: 'That file is too large. The limit is 50 MB.' });
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, { error: 'Expected a multipart form upload.' });
  }

  const file = asFileLike(form.get('file'));
  if (!file) return json(400, { error: 'A PDF file is required.' });
  if (file.size > MAX_FILE_BYTES) {
    return json(413, { error: 'That file is too large. The limit is 50 MB.' });
  }

  // Validate metadata before copying the file bytes into memory.
  const metaText = form.get('meta');
  if (typeof metaText !== 'string') {
    return json(400, { error: 'Document details are required.' });
  }
  if (metaText.length > MAX_META_CHARS) {
    return json(400, { error: 'Document details are required.' });
  }
  let metaRaw: unknown;
  try {
    metaRaw = JSON.parse(metaText) as unknown;
  } catch {
    return json(400, { error: 'Document details are required.' });
  }
  const meta = parseMeta(metaRaw);

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength === 0) return json(400, { error: 'A PDF file is required.' });
  if (bytes.byteLength > MAX_FILE_BYTES) {
    return json(413, { error: 'That file is too large. The limit is 50 MB.' });
  }
  const hasPdfMagic =
    bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
  if (!hasPdfMagic || !hasPdfEofMarker(bytes)) {
    return json(400, { error: 'Only PDF files can be uploaded.' });
  }

  // Daily per-caller upload budget, enforced with ONE indexed query
  // (idx_documents_uploaded_by) before any R2 work and before the
  // duplicate lookup, so an over-budget account is rejected cheaply
  // and cannot make the Function touch LIB at all. The current file
  // counts against the byte budget: uploadedBytes + this file must
  // stay within the caller's 24-hour cap. Invalid files never reach
  // this query (magic/EOF/size checks above run first).
  // Pay guard: global daily/storage ceiling, checked before any R2 write.
  await assertPayGuard(env, 'upload', bytes.byteLength);

  const isOwner = caller.role === 'owner';
  const maxFilesPer24h = isOwner ? OWNER_MAX_FILES_PER_24H : COUNCIL_MAX_FILES_PER_24H;
  const maxBytesPer24h = isOwner ? OWNER_MAX_BYTES_PER_24H : COUNCIL_MAX_BYTES_PER_24H;
  const windowStart = new Date(Date.now() - UPLOAD_WINDOW_MS).toISOString();
  let budget: UploadBudgetRow | null;
  try {
    budget = await env.DB.prepare(
      'SELECT COUNT(*) AS doc_count, COALESCE(SUM(file_size), 0) AS total_bytes FROM documents WHERE uploaded_by = ? AND created_at > ?',
    )
      .bind(caller.userId, windowStart)
      .first<UploadBudgetRow>();
  } catch {
    // Fail closed: without a budget answer we do not put to R2.
    console.error('staff_documents_upload_budget_failed');
    return json(500, { error: UPLOAD_ERROR });
  }
  const uploadedCount = budget ? budgetNumber(budget.doc_count) : 0;
  const uploadedBytes = budget ? budgetNumber(budget.total_bytes) : 0;
  if (
    uploadedCount >= maxFilesPer24h ||
    uploadedBytes + bytes.byteLength > maxBytesPer24h
  ) {
    return json(429, { error: UPLOAD_LIMIT_ERROR });
  }

  const documentId = uuid();
  const digest = await sha256HexOfBytes(bytes);
  const storagePath = `${meta.semester}/${meta.track}/${digest.slice(0, 24)}.pdf`;
  const createdAt = new Date().toISOString();

  let existing: { id: string } | null;
  try {
    existing = await env.DB.prepare('SELECT id FROM documents WHERE storage_path = ?')
      .bind(storagePath)
      .first<{ id: string }>();
  } catch {
    console.error('staff_documents_lookup_failed');
    return json(500, { error: UPLOAD_ERROR });
  }
  if (existing) {
    return json(409, { error: 'That file is already in the library.' });
  }

  try {
    await env.LIB.put(storagePath, bytes, {
      httpMetadata: { contentType: 'application/pdf' },
    });
  } catch {
    console.error('staff_documents_r2_put_failed');
    return json(500, { error: UPLOAD_ERROR });
  }

  try {
    await env.DB.prepare(
      `INSERT INTO documents
         (id, title, semester, track, course, kind, exam_type, year, storage_path, file_size, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        documentId,
        meta.title,
        meta.semester,
        meta.track,
        meta.course,
        meta.kind,
        meta.exam_type,
        meta.year,
        storagePath,
        bytes.byteLength,
        caller.userId,
        createdAt,
      )
      .run();
  } catch (error) {
    if (isUniqueError(error)) {
      // A concurrent identical upload may own the row now; its object shares
      // this deterministic path and must survive, so only roll back if absent.
      const rowNowExists = !!(
        await env.DB.prepare('SELECT id FROM documents WHERE storage_path = ?')
          .bind(storagePath)
          .first<{ id: string }>()
          .catch(() => null)
      );
      if (!rowNowExists) {
        await rollbackObject(env, storagePath);
      }
      return json(409, { error: 'That file is already in the library.' });
    }
    await rollbackObject(env, storagePath);
    console.error('staff_documents_insert_failed');
    return json(500, { error: UPLOAD_ERROR });
  }

  await logStaffDocumentAction(env, req, caller.userId, 'upload', documentId, meta);
  return json(201, {
    id: documentId,
    title: meta.title,
    semester: meta.semester,
    track: meta.track,
    course: meta.course,
    kind: meta.kind,
    exam_type: meta.exam_type,
    year: meta.year,
    file_size: bytes.byteLength,
    created_at: createdAt,
  });
}

async function handleDelete(ctx: RouteCtx, documentId: string): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);

  if (!isUuid(documentId)) {
    return json(400, { error: 'A valid document id is required.' });
  }

  let row: { storage_path: string } | null;
  try {
    row = await env.DB.prepare('SELECT storage_path FROM documents WHERE id = ?')
      .bind(documentId)
      .first<{ storage_path: string }>();
  } catch {
    console.error('staff_documents_lookup_failed');
    return json(500, { error: DELETE_ERROR });
  }
  if (!row) return json(404, { error: 'Document not found.' });

  let changes: number;
  try {
    const result = await env.DB.prepare('DELETE FROM documents WHERE id = ?').bind(documentId).run();
    changes = result.meta?.changes ?? 0;
  } catch {
    console.error('staff_documents_delete_failed');
    return json(500, { error: DELETE_ERROR });
  }
  if (changes === 0) return json(404, { error: 'Document not found.' });

  // The storage path is deterministic per file content, so a
  // concurrent re-upload of the same file could have inserted a
  // new row for this path after our row was deleted. Re-check
  // before removing the object, and never delete through an
  // unsafe path value. (D1 and R2 cannot transact together, so a
  // narrow race remains; see audit r3 D-15.)
  let replacementExists = false;
  try {
    replacementExists = !!(
      await env.DB.prepare('SELECT id FROM documents WHERE storage_path = ? LIMIT 1')
        .bind(row.storage_path)
        .first<{ id: string }>()
    );
  } catch {
    replacementExists = false;
  }
  if (replacementExists) {
    console.error('staff_documents_r2_delete_skipped_replacement');
  } else if (!isSafeStoragePath(row.storage_path)) {
    console.error('staff_documents_r2_delete_skipped_unsafe_path');
  } else {
    try {
      await env.LIB.delete(row.storage_path);
    } catch {
      // The row is the authoritative library record and is already gone;
      // report the orphan risk via the static log line, not to the client.
      console.error('staff_documents_r2_delete_failed');
    }
  }

  await logStaffDocumentAction(env, req, caller.userId, 'delete', documentId);
  return json(200, { ok: true });
}

const UPDATE_ERROR = 'Could not update that document. Try again.';
const EDITABLE = ['title', 'semester', 'track', 'course', 'kind', 'exam_type', 'year'] as const;

/** PATCH /api/staff/documents/:id: edit the library details of one document (never the file or its storage key). */
async function handleUpdate(ctx: RouteCtx, documentId: string): Promise<Response> {
  const { env, req } = ctx;
  const caller = await requireCaller(env, req, ['council', 'owner']);
  assertSameSiteWrite(req);
  if (!isUuid(documentId)) return json(400, { error: 'A valid document id is required.' });

  const patch = await readJson(req);
  let row: Record<string, unknown> | null;
  try {
    row = await env.DB.prepare('SELECT title, semester, track, course, kind, exam_type, year FROM documents WHERE id = ?')
      .bind(documentId)
      .first<Record<string, unknown>>();
  } catch {
    console.error('staff_documents_update_lookup_failed');
    return json(500, { error: UPDATE_ERROR });
  }
  if (!row) return json(404, { error: 'Document not found.' });

  const merged: Record<string, unknown> = { ...row };
  for (const key of EDITABLE) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) merged[key] = patch[key];
  }
  const meta = parseMeta(merged); // same validation as an upload; throws a 400 for a bad value

  try {
    const result = await env.DB.prepare(
      'UPDATE documents SET title = ?, semester = ?, track = ?, course = ?, kind = ?, exam_type = ?, year = ? WHERE id = ?',
    )
      .bind(meta.title, meta.semester, meta.track, meta.course, meta.kind, meta.exam_type, meta.year, documentId)
      .run();
    if ((result.meta?.changes ?? 0) === 0) return json(404, { error: 'Document not found.' });
  } catch {
    console.error('staff_documents_update_failed');
    return json(500, { error: UPDATE_ERROR });
  }
  await logStaffDocumentAction(env, req, caller.userId, 'update', documentId, meta);
  return json(200, { ok: true });
}

export const handle: RouteHandler = async (ctx) => {
  try {
    if (ctx.segments[0] !== 'staff' || ctx.segments[1] !== 'documents') return null;
    if (ctx.segments.length === 2) {
      if (ctx.req.method !== 'POST') return json(405, { error: 'Method not allowed.' });
      return await handleUpload(ctx);
    }
    if (ctx.segments.length === 3) {
      if (ctx.req.method === 'PATCH') return await handleUpdate(ctx, ctx.segments[2] ?? '');
      if (ctx.req.method !== 'DELETE') return json(405, { error: 'Method not allowed.' });
      return await handleDelete(ctx, ctx.segments[2] ?? '');
    }
    return null;
  } catch (error) {
    if (!(error instanceof HttpError)) console.error('staff_documents_unhandled');
    return handleError(error);
  }
};
