#!/usr/bin/env node
// End-to-end check of the staff storage hub against a running portal.
//   PORTAL_BASE_URL=https://edusphere-portal.pages.dev OWNER_EMAIL=... node scripts/e2e-storage.mjs <owner-password-file>
// The password is read from the file and never printed. Everything the
// script creates is deleted again before it exits.
import { readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';

const base = (process.env.PORTAL_BASE_URL ?? '').replace(/\/$/, '');
const email = process.env.OWNER_EMAIL ?? '';
const passwordFile = process.argv[2];
if (!base || !email || !passwordFile) {
  console.error('Usage: PORTAL_BASE_URL=... OWNER_EMAIL=... node scripts/e2e-storage.mjs <password-file>');
  process.exit(2);
}
const secret = readFileSync(passwordFile, 'utf8').trim();
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppData/Chrome/124.0.0.0 Safari/537.36';
let cookie = '';
let failures = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` ${detail}`}`);
  if (!ok) failures += 1;
};
async function api(path, { method = 'GET', json, form, headers = {} } = {}) {
  const h = { 'X-Requested-With': 'portal', Origin: base, 'User-Agent': UA, cookie, ...headers };
  let body;
  if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  else if (form) body = form;
  const res = await fetch(base + path, { method, headers: h, body, redirect: 'manual' });
  return res;
}
async function jsonOf(res) { try { return await res.json(); } catch { return {}; } }

async function upload(bytes, name, meta) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const init = await api('/api/staff/storage/uploads', { method: 'POST', json: { name, size: bytes.length, sha256, ...meta } });
  const initData = await jsonOf(init);
  if (init.status !== 200) return { status: init.status, data: initData };
  const partSize = 5 * 1024 * 1024; // R2 minimum part size; the real client uses 16 MB
  const parts = [];
  const total = Math.max(1, Math.ceil(bytes.length / partSize));
  for (let i = 0; i < total; i += 1) {
    const chunk = bytes.subarray(i * partSize, Math.min(bytes.length, (i + 1) * partSize));
    const form = new FormData();
    form.set('token', initData.token);
    form.set('number', String(i + 1));
    form.set('part', new Blob([chunk]), 'part.bin');
    const res = await api('/api/staff/storage/uploads/part', { method: 'POST', form });
    const data = await jsonOf(res);
    if (res.status !== 200) return { status: res.status, data };
    parts.push(data);
  }
  const done = await api('/api/staff/storage/uploads/complete', { method: 'POST', json: { token: initData.token, parts } });
  return { status: done.status, data: await jsonOf(done) };
}

const signin = await api('/api/auth/signin', { method: 'POST', json: { email, secret } });
check('owner signs in', signin.status === 200, `status=${signin.status}`);
cookie = (signin.headers.get('set-cookie') ?? '').split(';')[0];

const unauth = await fetch(base + '/api/staff/storage', { headers: { 'User-Agent': UA } });
check('no cookie: 401', unauth.status === 401, `status=${unauth.status}`);

const first = randomBytes(1024 * 100);
const marker = Date.now().toString(36);
const a = await upload(first, `e2e-${marker}.pdf`, { title: `E2E book ${marker}`, category: 'book', course: 'E2E', semester: 'LS1' });
check('upload a new file', a.status === 200 && a.data.version === 1, JSON.stringify(a));
const fileId = a.data.file_id;

const dup = await upload(first, `again-${marker}.pdf`, { title: `E2E copy ${marker}`, category: 'book' });
check('same content is refused (409)', dup.status === 409, `status=${dup.status}`);

const list = await jsonOf(await api(`/api/staff/storage?q=${encodeURIComponent(`E2E book ${marker}`)}`));
check('listed with size and totals', list.items?.length === 1 && list.items[0].size === first.length && list.totals.files >= 1);

const dl = await api(`/api/staff/storage/${fileId}/download`);
const dlBytes = Buffer.from(await dl.arrayBuffer());
check('download returns the exact bytes, attachment, no-store', dl.status === 200 && dlBytes.equals(first) &&
  (dl.headers.get('content-disposition') ?? '').startsWith('attachment') && (dl.headers.get('cache-control') ?? '').includes('no-store'));

const ranged = await api(`/api/staff/storage/${fileId}/download`, { headers: { Range: 'bytes=10-19' } });
const rangedBytes = Buffer.from(await ranged.arrayBuffer());
check('range request: 206 with the right slice', ranged.status === 206 && rangedBytes.equals(first.subarray(10, 20)), `status=${ranged.status}`);

// Link to a student document, then replace the book: the link must be flagged.
const docs = await jsonOf(await api('/api/documents?limit=1'));
if (Array.isArray(docs) && docs.length > 0) {
  const link = await api(`/api/staff/storage/${fileId}/links`, { method: 'POST', json: { document_ids: [docs[0].id] } });
  check('link a student document', link.status === 200, `status=${link.status}`);
  const second = randomBytes(1024 * 80);
  const b = await upload(second, `e2e-${marker}-v2.pdf`, { file_id: fileId, title: 'ignored', category: 'book' });
  check('new version replaces the old one and flags 1 document', b.status === 200 && b.data.version === 2 && b.data.flagged === 1, JSON.stringify(b));
  const detail = await jsonOf(await api(`/api/staff/storage/${fileId}`));
  check('old version bytes are purged, only one live copy', detail.versions?.length === 2 && detail.versions[1].purged_at !== null && detail.versions[0].purged_at === null);
  const queue = await jsonOf(await api('/api/staff/storage/review'));
  check('review queue lists the flagged document', (queue.items ?? []).some((i) => i.file_id === fileId));
  const reviewed = await api(`/api/staff/storage/${fileId}/links/${docs[0].id}/reviewed`, { method: 'POST', json: {} });
  check('mark checked clears the flag', reviewed.status === 200);
  const after = await jsonOf(await api(`/api/staff/storage?q=${encodeURIComponent(`E2E book ${marker}`)}`));
  check('flag count is back to 0', after.items?.[0]?.links_review === 0);
  const old = await api(`/api/staff/storage/${fileId}/download?version=1`);
  check('purged version cannot be downloaded', old.status === 404, `status=${old.status}`);
} else {
  console.log('SKIP  no student document to link to');
}

// A multi-part upload (over the 5 MB part minimum) to prove chunking works.
const big = randomBytes(11 * 1024 * 1024);
const c = await upload(big, `e2e-${marker}-big.pdf`, { title: `E2E big ${marker}`, category: 'extra' });
check('11 MB file uploads in 3 parts', c.status === 200, JSON.stringify(c));
if (c.status === 200) {
  const r = await api(`/api/staff/storage/${c.data.file_id}/download`);
  const got = Buffer.from(await r.arrayBuffer());
  check('multi-part download matches byte for byte', r.status === 200 && got.equals(big));
  const del2 = await api(`/api/staff/storage/${c.data.file_id}`, { method: 'DELETE' });
  check('delete the big file', del2.status === 200);
}

const del = await api(`/api/staff/storage/${fileId}`, { method: 'DELETE' });
check('delete the test file', del.status === 200, `status=${del.status}`);
const gone = await api(`/api/staff/storage/${fileId}`);
check('deleted file is gone', gone.status === 404);

const guard = await jsonOf(await api('/api/staff/pay-guard'));
check('pay guard counts storage and is not locked', typeof guard.usage?.storageBytes === 'number' && guard.locked === false);

console.log(failures === 0 ? '\nALL PASSED' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
