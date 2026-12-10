#!/usr/bin/env node
/**
 * Delete the test documents ("[TEST]..." titles) from a portal and, with --revoke-test-students,
 * revoke students whose email contains "test". Run by the operator:
 *   $env:PORTAL_BASE_URL='https://...'; $env:OWNER_EMAIL='...'; $env:OWNER_PASSWORD=(Get-Content <file> -Raw).Trim()
 *   node scripts/purge-test-data.mjs [--dry-run] [--revoke-test-students]
 * Credentials come only from the environment and are never printed.
 */
const base = (process.env.PORTAL_BASE_URL ?? '').replace(/\/$/, '');
const email = process.env.OWNER_EMAIL ?? '';
const secret = process.env.OWNER_PASSWORD ?? '';
const dry = process.argv.includes('--dry-run');
const revoke = process.argv.includes('--revoke-test-students');
if (!base || !email || !secret) { console.error('PORTAL_BASE_URL, OWNER_EMAIL and OWNER_PASSWORD are required.'); process.exit(2); }
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) portal-purge';
let cookie = '';
async function req(method, path, json) {
  const headers = { 'x-requested-with': 'portal', origin: base, 'user-agent': UA, ...(cookie ? { cookie } : {}) };
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  const res = await fetch(base + path, { method, headers, body });
  for (const c of res.headers.getSetCookie?.() ?? []) { const kv = c.split(';')[0]; if (kv.startsWith('es_session=')) cookie = kv; }
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = {}; }
  return { status: res.status, data };
}
let r = await req('POST', '/api/auth/signin', { email, secret });
if (r.status !== 200) { console.error('sign-in failed (HTTP ' + r.status + ')'); process.exit(1); }
const docs = [];
for (let offset = 0; offset < 5000; offset += 200) {
  r = await req('GET', `/api/documents?limit=200&offset=${offset}`);
  const rows = r.data.documents ?? r.data.items ?? r.data.data ?? (Array.isArray(r.data) ? r.data : []);
  docs.push(...rows);
  if (rows.length < 200) break;
}
const test = docs.filter((d) => /^\s*\[test\]/i.test(String(d.title ?? '')));
console.log(`documents ${docs.length}, test documents ${test.length}`);
for (const d of test) {
  if (dry) { console.log('would delete', d.id, d.title); continue; }
  const x = await req('DELETE', `/api/staff/documents/${encodeURIComponent(d.id)}`);
  console.log(x.status >= 200 && x.status < 300 ? 'deleted' : 'FAILED ' + x.status, d.title);
}
r = await req('GET', '/api/staff/students?limit=500');
const students = r.data.students ?? r.data.items ?? r.data.data ?? (Array.isArray(r.data) ? r.data : []);
const ts = students.filter((s) => /test/i.test(String(s.email ?? '')));
console.log(`students ${students.length}, with "test" in the email: ${ts.length}`);
for (const s of ts) {
  const uid = s.user_id ?? s.id;
  if (!revoke || dry) { console.log('test student:', s.email, '(' + (s.status ?? '') + ')', revoke ? '(dry)' : '(use --revoke-test-students to revoke)'); continue; }
  const x = await req('POST', `/api/staff/students/${encodeURIComponent(uid)}/status`, { status: 'revoked' });
  console.log(x.status >= 200 && x.status < 300 ? 'revoked' : 'FAILED ' + x.status, s.email);
}
