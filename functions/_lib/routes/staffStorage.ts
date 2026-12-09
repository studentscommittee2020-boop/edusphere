/**
 * Staff-only storage hub: books, course material, extra PDFs and their
 * updates. Council and owner only; students have no route here and the
 * student library never reads these tables, so a book can never reach a
 * student. There are no per-account upload or download caps and no file
 * size cap (uploads are chunked straight into R2 through the binding);
 * the only brake is the global pay guard, which refuses an upload that
 * would push total storage past the free-tier ceiling.
 *
 *   GET    /api/staff/storage                      list (q, category, review=1)
 *   GET    /api/staff/storage/review               documents waiting for review
 *   POST   /api/staff/storage/uploads              start a chunked upload
 *   POST   /api/staff/storage/uploads/part         upload one chunk (multipart form)
 *   POST   /api/staff/storage/uploads/complete     finish: new file or new version
 *   POST   /api/staff/storage/uploads/abort        cancel an upload
 *   GET    /api/staff/storage/:id                  file, versions, linked documents
 *   POST   /api/staff/storage/:id                  edit title/category/course/semester
 *   DELETE /api/staff/storage/:id                  delete the file and its bytes
 *   GET    /api/staff/storage/:id/download         stream the current version (Range ok)
 *   POST   /api/staff/storage/:id/links            link student documents
 *   DELETE /api/staff/storage/:id/links/:docId     unlink
 *   POST   /api/staff/storage/:id/links/:docId/reviewed   mark checked
 */
import type { Env, RouteHandler } from '../env';
import { HttpError, assertSameSiteWrite, fail, handleError, json, readJson } from '../http';
import { requireCaller } from '../auth';
import { logActivity } from '../activity';
import { deviceFromRequest } from '../device';
import { assertPayGuard } from '../payGuard';
import { b64url, fromB64url, hmacHex, timingSafeEqual, uuid } from '../crypto';
import { cleanString, isUuid, likeEscape, oneOf } from '../validate';

export const CATEGORIES = ['book', 'course', 'extra', 'update', 'exam_source', 'other'] as const;
type Category = (typeof CATEGORIES)[number];

export const PART_SIZE = 16 * 1024 * 1024;
const MAX_PART_BYTES = 90 * 1024 * 1024;
const MAX_PARTS = 10000;
const MAX_FILE_BYTES = 50 * 1024 * 1024 * 1024;
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const LIST_LIMIT = 500;

interface UploadToken {
  k: string; // R2 key
  u: string; // R2 multipart upload id
  by: string; // uploader user id
  f: string | null; // existing file id when adding a version
  n: string; // original file name
  s: number; // declared size
  h: string | null; // sha256 hex when the client computed one
  t: string; // title (new files)
  c: Category;
  co: string | null;
  se: string | null;
  no: string | null;
  keep: boolean; // keep the previous version's bytes
  exp: number;
}

interface FileRow {
  id: string;
  title: string;
  category: string;
  course: string | null;
  semester: string | null;
  updated_at: string;
  version: number | null;
  size: number | null;
  original_name: string | null;
  version_at: string | null;
  links_total: number;
  links_review: number;
}

const CONTENT_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  txt: 'text/plain',
  md: 'text/markdown',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  epub: 'application/epub+zip',
};

function contentTypeFor(name: string): string {
  const ext = name.includes('.') ? (name.split('.').pop() ?? '').toLowerCase() : '';
  return CONTENT_TYPES[ext] ?? 'application/octet-stream';
}

function safeKeyName(name: string): string {
  const cleaned = name
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._ -]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return cleaned.length > 0 ? cleaned : 'file';
}

function cleanText(value: unknown, min: number, max: number): string | null {
  const cleaned = cleanString(value, min, max);
  if (!cleaned) return null;
  const stripped = cleaned
    .replace(/[؜​-‏‪-‮⁠-⁤⁦-⁯﻿]/g, '')
    .trim();
  return stripped.length >= min && stripped.length <= max ? stripped : null;
}

function optionalText(value: unknown, max: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  const cleaned = cleanText(value, 1, max);
  if (!cleaned) fail(400, 'One of the fields is not valid.');
  return cleaned;
}

function num(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function isUniqueError(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes('unique');
}

async function signToken(env: Env, token: UploadToken): Promise<string> {
  const body = b64url(new TextEncoder().encode(JSON.stringify(token)));
  const mac = await hmacHex(env.SESSION_SECRET, `storage-upload:${body}`);
  return `${body}.${mac}`;
}

async function readToken(env: Env, raw: unknown, callerId: string): Promise<UploadToken> {
  if (typeof raw !== 'string' || raw.length < 20 || raw.length > 6000 || !raw.includes('.')) {
    return fail(400, 'This upload is not valid any more. Start it again.');
  }
  const [body = '', mac = ''] = raw.split('.');
  const expected = await hmacHex(env.SESSION_SECRET, `storage-upload:${body}`);
  if (!timingSafeEqual(expected, mac)) return fail(400, 'This upload is not valid any more. Start it again.');
  let parsed: UploadToken;
  try {
    parsed = JSON.parse(new TextDecoder().decode(fromB64url(body))) as UploadToken;
  } catch {
    return fail(400, 'This upload is not valid any more. Start it again.');
  }
  if (parsed.by !== callerId || parsed.exp < Date.now() || !parsed.k.startsWith('storage/')) {
    return fail(400, 'This upload is not valid any more. Start it again.');
  }
  return parsed;
}

async function logStorageAction(
  env: Env,
  req: Request,
  userId: string,
  action: string,
  targetId: string,
): Promise<void> {
  await logActivity(env, [
    {
      event: 'staff_action',
      user_id: userId,
      detail: { action, target_id: targetId },
      device: deviceFromRequest(req),
    },
  ]);
}

const FILE_SELECT =
  'SELECT f.id, f.title, f.category, f.course, f.semester, f.updated_at, v.version AS version, v.size AS size, ' +
  'v.original_name AS original_name, v.created_at AS version_at, ' +
  '(SELECT COUNT(*) FROM storage_links l WHERE l.file_id = f.id) AS links_total, ' +
  '(SELECT COUNT(*) FROM storage_links l WHERE l.file_id = f.id AND l.needs_review = 1) AS links_review ' +
  'FROM storage_files f LEFT JOIN storage_versions v ON v.id = f.current_version_id ';

function shapeFile(row: FileRow) {
  return {
    id: row.id,
    title: row.title,
    category: row.category,
    course: row.course,
    semester: row.semester,
    updated_at: row.updated_at,
    version: row.version,
    size: num(row.size),
    original_name: row.original_name,
    version_at: row.version_at,
    links_total: num(row.links_total),
    links_review: num(row.links_review),
  };
}

async function handleList(env: Env, url: URL): Promise<Response> {
  const category = url.searchParams.get('category');
  if (category && !oneOf(category, CATEGORIES)) fail(400, 'Unknown category.');
  const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
  const pattern = q ? `%${likeEscape(q)}%` : null;
  const reviewOnly = url.searchParams.get('review') === '1' ? 1 : 0;
  const rows = await env.DB.prepare(
    FILE_SELECT +
      "WHERE (? IS NULL OR f.category = ?) " +
      "AND (? IS NULL OR f.title LIKE ? ESCAPE '\\' OR f.course LIKE ? ESCAPE '\\') " +
      'AND (? = 0 OR EXISTS (SELECT 1 FROM storage_links l WHERE l.file_id = f.id AND l.needs_review = 1)) ' +
      'ORDER BY f.updated_at DESC LIMIT ?',
  )
    .bind(category, category, pattern, pattern, pattern, reviewOnly, LIST_LIMIT)
    .all<FileRow>();
  const totals = await env.DB.prepare(
    'SELECT (SELECT COUNT(*) FROM storage_files) AS files, ' +
      '(SELECT COALESCE(SUM(size), 0) FROM storage_versions WHERE purged_at IS NULL) AS bytes, ' +
      '(SELECT COUNT(*) FROM storage_links WHERE needs_review = 1) AS review',
  ).first<{ files: number; bytes: number; review: number }>();
  return json(200, {
    items: (rows.results ?? []).map(shapeFile),
    totals: {
      files: num(totals?.files),
      bytes: num(totals?.bytes),
      review: num(totals?.review),
    },
  });
}

async function handleReviewQueue(env: Env): Promise<Response> {
  const rows = await env.DB.prepare(
    'SELECT l.file_id, f.title AS file_title, v.version AS file_version, l.document_id, d.title AS document_title, ' +
      'd.course, d.semester, d.kind, d.year, l.flagged_at ' +
      'FROM storage_links l JOIN storage_files f ON f.id = l.file_id ' +
      'LEFT JOIN storage_versions v ON v.id = f.current_version_id ' +
      'JOIN documents d ON d.id = l.document_id WHERE l.needs_review = 1 ' +
      'ORDER BY l.flagged_at DESC LIMIT ?',
  )
    .bind(LIST_LIMIT)
    .all();
  return json(200, { items: rows.results ?? [] });
}

async function handleInit(env: Env, req: Request, userId: string): Promise<Response> {
  const body = await readJson(req, 16 * 1024);
  const name = cleanText(body['name'], 1, 200);
  if (!name) fail(400, 'A file name is required.');
  const size = typeof body['size'] === 'number' ? Math.floor(body['size']) : 0;
  if (!Number.isFinite(size) || size < 1 || size > MAX_FILE_BYTES) fail(400, 'The file size is not valid.');
  const hash = body['sha256'];
  let sha: string | null = null;
  if (hash !== undefined && hash !== null && hash !== '') {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash)) fail(400, 'The file fingerprint is not valid.');
    sha = hash.toLowerCase();
  }

  let fileId: string | null = null;
  let title = '';
  let category: Category = 'other';
  let course: string | null = null;
  let semester: string | null = null;
  if (body['file_id'] !== undefined && body['file_id'] !== null && body['file_id'] !== '') {
    if (!isUuid(body['file_id'])) fail(400, 'Invalid file.');
    const existing = await env.DB.prepare('SELECT id, title, category FROM storage_files WHERE id = ?')
      .bind(body['file_id'])
      .first<{ id: string; title: string; category: Category }>();
    if (!existing) fail(404, 'File not found.');
    fileId = existing.id;
    title = existing.title;
    category = existing.category;
  } else {
    title = cleanText(body['title'], 1, 300) ?? '';
    if (!title) fail(400, 'A title is required.');
    const chosen = oneOf(body['category'], CATEGORIES);
    if (!chosen) fail(400, 'Choose a category.');
    category = chosen;
    course = optionalText(body['course'], 120);
    semester = optionalText(body['semester'], 16);
  }
  const note = optionalText(body['note'], 500);

  if (sha) {
    const dup = await env.DB.prepare(
      'SELECT f.id, f.title FROM storage_versions v JOIN storage_files f ON f.id = v.file_id ' +
        'WHERE v.sha256 = ? AND v.purged_at IS NULL LIMIT 1',
    )
      .bind(sha)
      .first<{ id: string; title: string }>();
    if (dup) {
      return json(409, { error: `Already stored as "${dup.title}".`, file_id: dup.id, code: 'duplicate' });
    }
  }

  await assertPayGuard(env, 'storage', size);

  const key = `storage/${uuid()}/${safeKeyName(name)}`;
  const upload = await env.LIB.createMultipartUpload(key, {
    httpMetadata: { contentType: contentTypeFor(name) },
  });
  const token = await signToken(env, {
    k: key,
    u: upload.uploadId,
    by: userId,
    f: fileId,
    n: name,
    s: size,
    h: sha,
    t: title,
    c: category,
    co: course,
    se: semester,
    no: note,
    keep: body['keep_previous'] === true,
    exp: Date.now() + TOKEN_TTL_MS,
  });
  return json(200, { token, part_size: PART_SIZE, max_parts: MAX_PARTS });
}

async function handlePart(env: Env, req: Request, userId: string): Promise<Response> {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return json(400, { error: 'Expected a multipart form upload.' });
  }
  const token = await readToken(env, form.get('token'), userId);
  const number = Number(form.get('number'));
  if (!Number.isInteger(number) || number < 1 || number > MAX_PARTS) fail(400, 'Invalid part number.');
  const piece = form.get('part');
  if (piece === null || typeof piece === 'string') fail(400, 'A file part is required.');
  const bytes = await (piece as File).arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_PART_BYTES) fail(413, 'That part is too large.');
  const upload = env.LIB.resumeMultipartUpload(token.k, token.u);
  const part = await upload.uploadPart(number, bytes);
  return json(200, { partNumber: part.partNumber, etag: part.etag });
}

async function handleAbort(env: Env, req: Request, userId: string): Promise<Response> {
  const body = await readJson(req, 16 * 1024);
  const token = await readToken(env, body['token'], userId);
  try {
    await env.LIB.resumeMultipartUpload(token.k, token.u).abort();
  } catch {
    // Already gone: nothing to clean up.
  }
  return json(200, { ok: true });
}

function safeStoragePath(path: string): boolean {
  return path.startsWith('storage/') && !path.includes('..') && !path.includes('\\') && path.length < 500;
}

async function handleComplete(env: Env, req: Request, userId: string): Promise<Response> {
  const body = await readJson(req, 512 * 1024);
  const token = await readToken(env, body['token'], userId);
  const rawParts = body['parts'];
  if (!Array.isArray(rawParts) || rawParts.length < 1 || rawParts.length > MAX_PARTS) fail(400, 'No parts to complete.');
  const parts: R2UploadedPart[] = [];
  for (const entry of rawParts) {
    const record = entry as { partNumber?: unknown; etag?: unknown };
    if (
      typeof record?.partNumber !== 'number' || !Number.isInteger(record.partNumber) ||
      typeof record.etag !== 'string' || record.etag.length < 1 || record.etag.length > 200
    ) {
      fail(400, 'A part is not valid.');
    }
    parts.push({ partNumber: record.partNumber, etag: record.etag });
  }
  parts.sort((a, b) => a.partNumber - b.partNumber);

  let object: R2Object;
  try {
    object = await env.LIB.resumeMultipartUpload(token.k, token.u).complete(parts);
  } catch {
    console.error('staff_storage_complete_failed');
    return json(500, { error: 'Could not finish the upload. Start it again.' });
  }

  const now = new Date().toISOString();
  const versionId = uuid();
  const statements: D1PreparedStatement[] = [];
  let fileId = token.f;
  let version = 1;
  let previousKey: string | null = null;
  if (fileId) {
    const current = await env.DB.prepare(
      'SELECT v.version AS version, v.r2_key AS r2_key, v.id AS id FROM storage_files f ' +
        'JOIN storage_versions v ON v.id = f.current_version_id WHERE f.id = ?',
    )
      .bind(fileId)
      .first<{ version: number; r2_key: string; id: string }>();
    const max = await env.DB.prepare('SELECT COALESCE(MAX(version), 0) AS m FROM storage_versions WHERE file_id = ?')
      .bind(fileId)
      .first<{ m: number }>();
    version = num(max?.m) + 1;
    if (current && !token.keep) {
      previousKey = current.r2_key;
      statements.push(
        env.DB.prepare('UPDATE storage_versions SET purged_at = ? WHERE id = ?').bind(now, current.id),
      );
    }
  } else {
    fileId = uuid();
    statements.push(
      env.DB.prepare(
        'INSERT INTO storage_files (id, title, category, course, semester, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      ).bind(fileId, token.t, token.c, token.co, token.se, userId, now, now),
    );
  }
  statements.push(
    env.DB.prepare(
      'INSERT INTO storage_versions (id, file_id, version, r2_key, original_name, size, sha256, note, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(versionId, fileId, version, token.k, token.n, object.size, token.h, token.no, userId, now),
  );
  statements.push(
    env.DB.prepare('UPDATE storage_files SET current_version_id = ?, updated_at = ? WHERE id = ?').bind(versionId, now, fileId),
  );
  let flagged = 0;
  if (token.f) {
    const flag = env.DB.prepare(
      'UPDATE storage_links SET needs_review = 1, flagged_at = ?, reviewed_at = NULL, reviewed_by = NULL WHERE file_id = ?',
    ).bind(now, fileId);
    statements.push(flag);
  }
  try {
    const results = await env.DB.batch(statements);
    if (token.f) flagged = results[results.length - 1]?.meta?.changes ?? 0;
  } catch (error) {
    try {
      await env.LIB.delete(token.k);
    } catch {
      console.error('staff_storage_rollback_failed');
    }
    if (isUniqueError(error)) {
      return json(409, { error: 'This content is already stored.', code: 'duplicate' });
    }
    console.error('staff_storage_record_failed');
    return json(500, { error: 'Could not save the file. Please try again.' });
  }
  if (previousKey && safeStoragePath(previousKey)) {
    try {
      await env.LIB.delete(previousKey);
    } catch {
      console.error('staff_storage_purge_failed');
    }
  }
  await logStorageAction(env, req, userId, token.f ? 'storage_version' : 'storage_upload', fileId);
  return json(200, { file_id: fileId, version, size: object.size, flagged });
}

async function loadFile(env: Env, id: string): Promise<FileRow | null> {
  return env.DB.prepare(FILE_SELECT + 'WHERE f.id = ?').bind(id).first<FileRow>();
}

async function handleDetail(env: Env, id: string): Promise<Response> {
  const file = await loadFile(env, id);
  if (!file) return json(404, { error: 'File not found.' });
  const versions = await env.DB.prepare(
    'SELECT version, original_name, size, note, created_at, purged_at, ' +
      '(SELECT email FROM users WHERE id = storage_versions.uploaded_by) AS uploaded_by ' +
      'FROM storage_versions WHERE file_id = ? ORDER BY version DESC',
  )
    .bind(id)
    .all();
  const links = await env.DB.prepare(
    'SELECT d.id AS document_id, d.title, d.course, d.semester, d.kind, d.year, l.needs_review, l.flagged_at, l.reviewed_at ' +
      'FROM storage_links l JOIN documents d ON d.id = l.document_id WHERE l.file_id = ? ORDER BY d.semester, d.course, d.title',
  )
    .bind(id)
    .all();
  return json(200, { file: shapeFile(file), versions: versions.results ?? [], links: links.results ?? [] });
}

async function handleUpdate(env: Env, req: Request, id: string): Promise<Response> {
  const body = await readJson(req, 16 * 1024);
  const existing = await env.DB.prepare('SELECT id, title, category, course, semester FROM storage_files WHERE id = ?')
    .bind(id)
    .first<{ id: string; title: string; category: Category; course: string | null; semester: string | null }>();
  if (!existing) return json(404, { error: 'File not found.' });
  let title = existing.title;
  if (body['title'] !== undefined) {
    const t = cleanText(body['title'], 1, 300);
    if (!t) fail(400, 'A title is required.');
    title = t;
  }
  let category = existing.category;
  if (body['category'] !== undefined) {
    const c = oneOf(body['category'], CATEGORIES);
    if (!c) fail(400, 'Choose a category.');
    category = c;
  }
  const course = body['course'] !== undefined ? optionalText(body['course'], 120) : existing.course;
  const semester = body['semester'] !== undefined ? optionalText(body['semester'], 16) : existing.semester;
  await env.DB.prepare(
    'UPDATE storage_files SET title = ?, category = ?, course = ?, semester = ?, updated_at = ? WHERE id = ?',
  )
    .bind(title, category, course, semester, new Date().toISOString(), id)
    .run();
  return json(200, { ok: true });
}

async function handleDelete(env: Env, req: Request, userId: string, id: string): Promise<Response> {
  const keys = await env.DB.prepare('SELECT r2_key FROM storage_versions WHERE file_id = ? AND purged_at IS NULL')
    .bind(id)
    .all<{ r2_key: string }>();
  const exists = await env.DB.prepare('SELECT id FROM storage_files WHERE id = ?').bind(id).first<{ id: string }>();
  if (!exists) return json(404, { error: 'File not found.' });
  await env.DB.prepare('DELETE FROM storage_files WHERE id = ?').bind(id).run();
  for (const row of keys.results ?? []) {
    if (!safeStoragePath(row.r2_key)) continue;
    try {
      await env.LIB.delete(row.r2_key);
    } catch {
      console.error('staff_storage_delete_object_failed');
    }
  }
  await logStorageAction(env, req, userId, 'storage_delete', id);
  return json(200, { ok: true });
}

async function handleDownload(env: Env, req: Request, id: string, url: URL): Promise<Response> {
  const wanted = url.searchParams.get('version');
  const row = wanted
    ? await env.DB.prepare(
        'SELECT r2_key, original_name FROM storage_versions WHERE file_id = ? AND version = ? AND purged_at IS NULL',
      )
        .bind(id, Number(wanted))
        .first<{ r2_key: string; original_name: string }>()
    : await env.DB.prepare(
        'SELECT v.r2_key AS r2_key, v.original_name AS original_name FROM storage_files f ' +
          'JOIN storage_versions v ON v.id = f.current_version_id WHERE f.id = ?',
      )
        .bind(id)
        .first<{ r2_key: string; original_name: string }>();
  if (!row || !safeStoragePath(row.r2_key)) return json(404, { error: 'File not found.' });
  const object = await env.LIB.get(row.r2_key, { range: req.headers });
  if (object === null) return json(404, { error: 'File not found.' });
  const headers = new Headers();
  headers.set('Content-Type', contentTypeFor(row.original_name));
  headers.set('Accept-Ranges', 'bytes');
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set(
    'Content-Disposition',
    `attachment; filename="${safeKeyName(row.original_name).replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(row.original_name)}`,
  );
  const body = 'body' in object ? (object as R2ObjectBody).body : null;
  const range = (object as R2ObjectBody).range;
  if (req.headers.has('range') && range && 'offset' in range && typeof range.offset === 'number') {
    const offset = range.offset;
    const length = 'length' in range && typeof range.length === 'number' ? range.length : object.size - offset;
    headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${object.size}`);
    headers.set('Content-Length', String(length));
    return new Response(body, { status: 206, headers });
  }
  headers.set('Content-Length', String(object.size));
  return new Response(body, { status: 200, headers });
}

async function handleAddLinks(env: Env, req: Request, id: string): Promise<Response> {
  const body = await readJson(req, 64 * 1024);
  const raw = body['document_ids'];
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 200 || !raw.every((v) => isUuid(v))) {
    fail(400, 'Choose at least one document.');
  }
  const ids = Array.from(new Set(raw as string[]));
  const exists = await env.DB.prepare('SELECT id FROM storage_files WHERE id = ?').bind(id).first<{ id: string }>();
  if (!exists) return json(404, { error: 'File not found.' });
  const found = new Set<string>();
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const rows = await env.DB.prepare(
      `SELECT id FROM documents WHERE id IN (${chunk.map(() => '?').join(',')})`,
    )
      .bind(...chunk)
      .all<{ id: string }>();
    for (const r of rows.results ?? []) found.add(r.id);
  }
  const valid = ids.filter((v) => found.has(v));
  if (valid.length === 0) fail(404, 'Those documents were not found.');
  await env.DB.batch(
    valid.map((docId) =>
      env.DB.prepare('INSERT OR IGNORE INTO storage_links (file_id, document_id) VALUES (?, ?)').bind(id, docId),
    ),
  );
  return json(200, { ok: true, linked: valid.length });
}

async function handleRemoveLink(env: Env, id: string, docId: string): Promise<Response> {
  if (!isUuid(docId)) fail(400, 'Invalid document.');
  await env.DB.prepare('DELETE FROM storage_links WHERE file_id = ? AND document_id = ?').bind(id, docId).run();
  return json(200, { ok: true });
}

async function handleReviewed(env: Env, userId: string, id: string, docId: string): Promise<Response> {
  if (!isUuid(docId)) fail(400, 'Invalid document.');
  const result = await env.DB.prepare(
    'UPDATE storage_links SET needs_review = 0, reviewed_at = ?, reviewed_by = ? WHERE file_id = ? AND document_id = ?',
  )
    .bind(new Date().toISOString(), userId, id, docId)
    .run();
  if ((result.meta?.changes ?? 0) === 0) return json(404, { error: 'Link not found.' });
  return json(200, { ok: true });
}

export const handle: RouteHandler = async ({ env, req, url, segments }) => {
  if (segments[0] !== 'staff' || segments[1] !== 'storage') return null;
  try {
    const caller = await requireCaller(env, req, ['council', 'owner']);
    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') assertSameSiteWrite(req);
    const parts = segments.slice(2);

    if (parts.length === 0) {
      if (method !== 'GET') return json(405, { error: 'Method not allowed.' });
      return await handleList(env, url);
    }
    if (parts[0] === 'review' && parts.length === 1) {
      if (method !== 'GET') return json(405, { error: 'Method not allowed.' });
      return await handleReviewQueue(env);
    }
    if (parts[0] === 'uploads') {
      if (method !== 'POST') return json(405, { error: 'Method not allowed.' });
      if (parts.length === 1) return await handleInit(env, req, caller.userId);
      if (parts.length === 2 && parts[1] === 'part') return await handlePart(env, req, caller.userId);
      if (parts.length === 2 && parts[1] === 'complete') return await handleComplete(env, req, caller.userId);
      if (parts.length === 2 && parts[1] === 'abort') return await handleAbort(env, req, caller.userId);
      return null;
    }
    const id = parts[0] ?? '';
    if (!isUuid(id)) return json(404, { error: 'File not found.' });
    if (parts.length === 1) {
      if (method === 'GET') return await handleDetail(env, id);
      if (method === 'POST') return await handleUpdate(env, req, id);
      if (method === 'DELETE') return await handleDelete(env, req, caller.userId, id);
      return json(405, { error: 'Method not allowed.' });
    }
    if (parts.length === 2 && parts[1] === 'download') {
      if (method !== 'GET') return json(405, { error: 'Method not allowed.' });
      return await handleDownload(env, req, id, url);
    }
    if (parts[1] === 'links') {
      if (parts.length === 2) {
        if (method !== 'POST') return json(405, { error: 'Method not allowed.' });
        return await handleAddLinks(env, req, id);
      }
      if (parts.length === 3) {
        if (method !== 'DELETE') return json(405, { error: 'Method not allowed.' });
        return await handleRemoveLink(env, id, parts[2] ?? '');
      }
      if (parts.length === 4 && parts[3] === 'reviewed') {
        if (method !== 'POST') return json(405, { error: 'Method not allowed.' });
        return await handleReviewed(env, caller.userId, id, parts[2] ?? '');
      }
    }
    return null;
  } catch (error) {
    if (!(error instanceof HttpError)) console.error('staff_storage_unhandled');
    return handleError(error);
  }
};
