#!/usr/bin/env node
/**
 * Bulk import of the exam library through the Cloudflare staff API.
 *
 * Usage:
 *   PORTAL_BASE_URL=http://127.0.0.1:8788 \
 *   OWNER_EMAIL=<owner email> OWNER_PASSWORD=<owner password> \
 *   node scripts/import-library.mjs <manifest.json> [<manifest2.json> ...] \
 *     [--dry-run] [--concurrency=4]
 *
 * The script signs in as the hidden owner through POST /api/auth/signin,
 * captures the HttpOnly `es_session` cookie returned by the API, and uploads
 * every manifest file through POST /api/staff/documents (multipart fields
 * `file` and `meta`). It never talks to D1 or R2 directly and never uses a
 * service-role key. Credentials are read only from OWNER_EMAIL /
 * OWNER_PASSWORD, are never accepted as command-line arguments, and are
 * never printed.
 *
 * A manifest is a JSON array of
 *   { semester, track, course, kind, exam_type, year, title, file, sha? }
 * where `file` is a PDF path relative to the current working directory.
 * `sha` may be present for operator reconciliation; the server derives the
 * R2 key from the file bytes (`<semester>/<track>/<sha256-24>.pdf`), so the
 * script does not send it.
 *
 * Behaviour:
 *   - HTTP 409 from the upload endpoint means this exact file (same content
 *     key) is already imported and is counted as skipped, which makes a
 *     re-run idempotent.
 *   - Network errors and HTTP 5xx responses are retried up to 3 attempts
 *     with exponential backoff and jitter. Other 4xx responses fail the row.
 *   - `--dry-run` validates the manifests, file existence, sizes and the
 *     `%PDF-` magic bytes, and prints counts/totals only. It does not sign
 *     in and does not upload anything.
 *   - Default concurrency is 4 (`--concurrency=N`, clamped to 1..8).
 *
 * Exit codes: 0 = finished cleanly (or a clean dry run), 1 = some rows
 * failed or some manifest rows were invalid, 2 = usage, configuration,
 * manifest-read, or sign-in error (nothing was uploaded).
 *
 * PowerShell example (values stay in the environment, never in argv):
 *   $env:PORTAL_BASE_URL = "https://edusphere-student-portal.pages.dev"
 *   $env:OWNER_EMAIL = "<owner email>"
 *   $env:OWNER_PASSWORD = "<owner password, from the vault>"
 *   node scripts/import-library.mjs manifest.json
 *   Remove-Item Env:OWNER_PASSWORD, Env:OWNER_EMAIL
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_PDF_BYTES = 50 * 1024 * 1024;
const DEFAULT_BASE_URL = 'http://127.0.0.1:8788';
const MAX_ATTEMPTS = 3;
const KINDS = new Set(['past_exam', 'mock_exam', 'guide', 'notes', 'other']);
const TRACKS = new Set(['french', 'english', 'arabic']);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) portal-import';
const SEMESTER_RE = /^(LS[1-9]|MS[1-9]|CONCOURS|OLD)$/;   // same rule as the server
const EXAM_TYPES = new Set(['midterm', 'final', 'resit', 'other']);
const SHA_RE = /^[A-Za-z0-9_-]{8,128}$/;

function usageError(message) {
  console.error(message);
  console.error(
    'Usage: node scripts/import-library.mjs <manifest.json> [...] [--dry-run] [--concurrency=4]',
  );
  process.exit(2);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cleanField(value, max) {
  if (typeof value !== 'string') return null;
  const cleaned = value.normalize('NFC').trim().replace(/\s+/g, ' ');
  return cleaned.length >= 1 && cleaned.length <= max ? cleaned : null;
}

function parseBaseUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    usageError('PORTAL_BASE_URL is not a valid URL.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    usageError('PORTAL_BASE_URL must start with http:// or https://.');
  }
  // The API is same-origin at the root; drop any userinfo/path a pasted URL
  // might carry so the Origin header we send always equals the request origin.
  url.username = '';
  url.password = '';
  url.pathname = '/';
  url.search = '';
  url.hash = '';
  return url.origin;
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(
    'Usage: node scripts/import-library.mjs <manifest.json> [...] [--dry-run] [--concurrency=4]\n' +
      'Env: PORTAL_BASE_URL (default http://127.0.0.1:8788), OWNER_EMAIL, OWNER_PASSWORD.\n' +
      'Dry run validates manifests and files only; it does not sign in or upload.',
  );
  process.exit(0);
}
const dryRun = args.includes('--dry-run');
const concArg = args.find((a) => a.startsWith('--concurrency='));
let concurrency = 4;
if (concArg !== undefined) {
  const parsed = Number(concArg.slice('--concurrency='.length));
  if (!Number.isInteger(parsed) || parsed < 1) {
    usageError('--concurrency must be a positive integer (clamped to 1..8).');
  }
  concurrency = Math.min(8, parsed);
}
const manifests = args.filter((a) => !a.startsWith('--'));
if (manifests.length === 0) usageError('At least one manifest file is required.');

// ---- Load manifests -------------------------------------------------------
const rawRows = [];
for (const manifestPath of manifests) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (e) {
    console.error(`Cannot read manifest ${manifestPath}: ${e.message}`);
    process.exit(2);
  }
  if (!Array.isArray(parsed)) {
    console.error(`Manifest ${manifestPath} must contain a JSON array.`);
    process.exit(2);
  }
  rawRows.push(...parsed);
}
if (rawRows.length === 0) {
  console.error('Manifests contain no rows.');
  process.exit(2);
}

// ---- Validate rows and files ----------------------------------------------
const problems = [];
const valid = [];
for (const [index, row] of rawRows.entries()) {
  const label = isPlainObject(row)
    ? String(row.title ?? row.file ?? `#${index + 1}`)
    : `#${index + 1}`;
  const reject = (reason) => problems.push(`${label}: ${reason}`);

  if (!isPlainObject(row)) { reject('row is not an object'); continue; }
  if (typeof row.semester !== 'string' || !SEMESTER_RE.test(row.semester)) {
    reject('semester must be LS1-9, MS1-9, CONCOURS or OLD'); continue;
  }
  if (!TRACKS.has(row.track)) { reject('track must be french, english or arabic'); continue; }
  if (!KINDS.has(row.kind)) { reject('unknown kind'); continue; }
  if (row.exam_type !== undefined && row.exam_type !== null && !EXAM_TYPES.has(row.exam_type)) {
    reject('unknown exam_type'); continue;
  }
  if (
    row.year !== undefined && row.year !== null &&
    (!Number.isInteger(row.year) || row.year < 2000 || row.year > 2100)
  ) {
    reject('year must be an integer between 2000 and 2100 or null'); continue;
  }
  const title = cleanField(row.title, 200);
  const course = cleanField(row.course, 120);
  if (!title || !course) { reject('title (1..200) and course (1..120) are required'); continue; }
  if (typeof row.file !== 'string' || row.file.trim() === '') {
    reject('file path is required'); continue;
  }
  if (
    row.sha !== undefined && row.sha !== null &&
    (typeof row.sha !== 'string' || !SHA_RE.test(row.sha.trim()))
  ) {
    reject('sha, when present, must be 8..128 chars of [A-Za-z0-9_-]'); continue;
  }

  const filePath = path.resolve(row.file);
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    reject('file not found'); continue;
  }
  if (!stat.isFile()) { reject('file is not a regular file'); continue; }
  if (stat.size < 1 || stat.size > MAX_PDF_BYTES) {
    reject('file size must be between 1 byte and 50 MB'); continue;
  }
  let magicOk = false;
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(5);
      const read = fs.readSync(fd, buf, 0, 5, 0);
      magicOk = read === 5 && buf.toString('ascii') === '%PDF-';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    magicOk = false;
  }
  if (!magicOk) { reject('file does not start with %PDF- magic bytes'); continue; }

  valid.push({
    title,
    semester: row.semester,
    track: row.track,
    course,
    kind: row.kind,
    exam_type: row.exam_type ?? null,
    year: row.year ?? null,
    filePath,
    displayName: path.basename(filePath),
    fileSize: stat.size,
  });
}

console.log(`manifest rows ${rawRows.length}, valid ${valid.length}, problems ${problems.length}`);
for (const p of problems.slice(0, 20)) console.log('  !', p);
if (problems.length > 20) console.log(`  ! ... and ${problems.length - 20} more problems`);

if (dryRun) {
  const totalBytes = valid.reduce((n, r) => n + r.fileSize, 0);
  console.log(
    `dry run: ${valid.length} files, ${(totalBytes / 1e6).toFixed(1)} MB would be uploaded; nothing was signed in or uploaded`,
  );
  process.exit(problems.length > 0 ? 2 : 0);
}
if (valid.length === 0) {
  console.error('No valid rows to upload.');
  process.exit(2);
}

// ---- Configuration (read only; never printed) -----------------------------
const baseOrigin = parseBaseUrl(process.env.PORTAL_BASE_URL?.trim() || DEFAULT_BASE_URL);
const ownerEmailRaw = process.env.OWNER_EMAIL;
const ownerPassword = process.env.OWNER_PASSWORD;
if (!ownerEmailRaw || !ownerEmailRaw.trim() || !ownerPassword) {
  console.error('Set OWNER_EMAIL and OWNER_PASSWORD in the environment (never as arguments).');
  process.exit(2);
}
const ownerEmail = ownerEmailRaw.trim().toLowerCase();

function errorDetail(text) {
  if (!text) return '';
  try {
    const parsed = JSON.parse(text);
    if (isPlainObject(parsed) && typeof parsed.error === 'string') {
      return `: ${parsed.error.slice(0, 160)}`;
    }
  } catch {
    // Non-JSON bodies (for example a proxy error page) are never echoed.
  }
  return '';
}

function extractSessionCookie(headers) {
  const values = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
  const candidates = values.length > 0
    ? values
    : (headers.get('set-cookie') ? [headers.get('set-cookie')] : []);
  for (const candidate of candidates) {
    const pair = candidate.split(';')[0].trim();
    if (pair.startsWith('es_session=')) return pair;
  }
  return null;
}

let sessionCookie = null;

async function signIn() {
  let res;
  try {
    res = await fetch(`${baseOrigin}/api/auth/signin`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-requested-with': 'portal',
        'user-agent': UA,
        origin: baseOrigin,
      },
      body: JSON.stringify({ email: ownerEmail, secret: ownerPassword }),
    });
  } catch (e) {
    const code = e && typeof e === 'object' && 'cause' in e && e.cause && typeof e.cause === 'object' && 'code' in e.cause
      ? String(e.cause.code)
      : 'network error';
    throw new Error(`sign-in failed (${code})`);
  }
  const text = await res.text().catch(() => '');
  if (!res.ok) throw new Error(`sign-in failed (HTTP ${res.status})${errorDetail(text)}`);
  let role = null;
  try {
    const parsed = JSON.parse(text);
    if (isPlainObject(parsed) && typeof parsed.role === 'string') role = parsed.role;
  } catch {
    role = null;
  }
  if (role !== null && role !== 'owner') {
    throw new Error('the configured account signed in but is not the owner');
  }
  sessionCookie = extractSessionCookie(res.headers);
  if (!sessionCookie) throw new Error('sign-in succeeded but no es_session cookie was returned');
}

try {
  await signIn();
} catch (e) {
  console.error(`error: ${e.message}`);
  process.exit(2);
}
console.log(`signed in at ${baseOrigin}`);

// ---- Uploads --------------------------------------------------------------
const done = { uploaded: 0, skipped: 0, failed: 0 };
let nextIndex = 0;

async function uploadOnce(row, bytes) {
  // A fresh FormData per attempt: a consumed body must never be re-sent.
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: 'application/pdf' }), row.displayName);
  form.append('meta', JSON.stringify({
    title: row.title,
    semester: row.semester,
    track: row.track,
    course: row.course,
    kind: row.kind,
    exam_type: row.exam_type,
    year: row.year,
  }));
  const res = await fetch(`${baseOrigin}/api/staff/documents`, {
    method: 'POST',
    headers: {
      cookie: sessionCookie,
      'x-requested-with': 'portal',
      'user-agent': UA,
      origin: baseOrigin,
    },
    body: form,
  });
  const text = await res.text().catch(() => '');
  return { status: res.status, detail: errorDetail(text) };
}

async function importOne(row) {
  const bytes = fs.readFileSync(row.filePath);
  let lastError = 'upload failed';
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    let outcome;
    try {
      outcome = await uploadOnce(row, bytes);
    } catch (e) {
      const code = e && typeof e === 'object' && 'cause' in e && e.cause && typeof e.cause === 'object' && 'code' in e.cause
        ? String(e.cause.code)
        : 'network error';
      lastError = `network error (${code})`;
      if (attempt < MAX_ATTEMPTS) await sleep(500 * 2 ** (attempt - 1) + crypto.randomInt(0, 250));
      continue;
    }
    if (outcome.status >= 200 && outcome.status < 300) return 'uploaded';
    if (outcome.status === 409) return 'skipped';
    lastError = `HTTP ${outcome.status}${outcome.detail}`;
    if (outcome.status >= 500 && attempt < MAX_ATTEMPTS) {
      await sleep(500 * 2 ** (attempt - 1) + crypto.randomInt(0, 250));
      continue;
    }
    break;
  }
  throw new Error(lastError);
}

async function worker() {
  while (nextIndex < valid.length) {
    const row = valid[nextIndex];
    nextIndex += 1;
    try {
      const outcome = await importOne(row);
      if (outcome === 'skipped') done.skipped += 1;
      else done.uploaded += 1;
    } catch (e) {
      done.failed += 1;
      console.log(`  FAIL ${row.displayName}: ${e.message}`);
    }
    const finished = done.uploaded + done.skipped + done.failed;
    if (finished % 50 === 0) {
      console.log(
        `  ${finished}/${valid.length} (uploaded ${done.uploaded}, skipped ${done.skipped}, failed ${done.failed})`,
      );
    }
  }
}

await Promise.all(Array.from({ length: concurrency }, () => worker()));
console.log(
  `finished: uploaded ${done.uploaded}, skipped ${done.skipped}, failed ${done.failed}` +
    (problems.length > 0 ? `, invalid manifest rows ${problems.length}` : ''),
);
process.exit(done.failed > 0 || problems.length > 0 ? 1 : 0);
