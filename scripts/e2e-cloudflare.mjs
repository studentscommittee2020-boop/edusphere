#!/usr/bin/env node
// End-to-end test of the EduSphere portal against the Cloudflare backend
// (Pages Functions + D1 + R2) served by `wrangler pages dev`.
//
// Prerequisite runbook (fresh local state):
//   npm run build
//   npx wrangler d1 migrations apply DB --local
//   node scripts/bootstrap-owner.mjs owner@example.test <password-file> --local
//   npx wrangler pages dev dist --d1=DB --r2=LIB --port 8788 --persist-to .wrangler/state/e2e
//   E2E_OWNER_PASSWORD_FILE=<same password file outside the repo> \
//     node scripts/e2e-cloudflare.mjs
//
// BASE_URL defaults to http://127.0.0.1:8788. Non-local hosts are refused
// unless E2E_ALLOW_REMOTE=1 is set explicitly. The owner credentials are
// read from E2E_OWNER_EMAIL/OWNER_EMAIL (default owner@example.test) and
// E2E_OWNER_PASSWORD_FILE, OWNER_PASSWORD_FILE, E2E_OWNER_PASSWORD or
// OWNER_PASSWORD. They are never printed.
// Do NOT set TURNSTILE_SECRET on the dev server for this script: the
// optional bot check would require Turnstile tokens the script does not mint.
//
// The script reproduces every check of the former Supabase e2e-local script
// over same-origin HTTP with a per-actor cookie jar, plus the v4/v5 checks:
// CSRF header on writes, personal/per-student codes and binding, device
// allowance with staff reset, terms acceptance, single-use delivery grants,
// per-view codes in the header and the stamped PDF text, velocity throttle,
// batch codes, owner-only council management, instant session invalidation
// on code deactivation and student revocation, and the v5.11 resend /
// regenerate access-code and owner council password-reset checks.
// Node >= 20 (global fetch/FormData/Blob). PDF text extraction uses
// pdfjs-dist when installed; sample PDFs are generated in memory below.

import { readFileSync } from "node:fs";

const BASE_URL_RAW = process.env.BASE_URL ?? "http://127.0.0.1:8788";
let BASE;
try {
  BASE = new URL(BASE_URL_RAW);
} catch {
  console.error("Refusing to run: BASE_URL is not a valid URL.");
  process.exit(2);
}
if (!["127.0.0.1", "localhost", "::1"].includes(BASE.hostname) && process.env.E2E_ALLOW_REMOTE !== "1") {
  console.error("Refusing to run against a non-local BASE_URL. Set E2E_ALLOW_REMOTE=1 only for a disposable staging stack.");
  process.exit(2);
}
const BASE_URL = BASE.origin;

function readPasswordFile(path) {
  return readFileSync(path, "utf8").replace(/[\r\n]+$/, "");
}
const OWNER_EMAIL = (process.env.E2E_OWNER_EMAIL ?? process.env.OWNER_EMAIL ?? "owner@example.test").trim().toLowerCase();
let OWNER_PASSWORD = "";
try {
  if (process.env.E2E_OWNER_PASSWORD_FILE) OWNER_PASSWORD = readPasswordFile(process.env.E2E_OWNER_PASSWORD_FILE);
  else if (process.env.OWNER_PASSWORD_FILE) OWNER_PASSWORD = readPasswordFile(process.env.OWNER_PASSWORD_FILE);
  else OWNER_PASSWORD = process.env.E2E_OWNER_PASSWORD ?? process.env.OWNER_PASSWORD ?? "";
} catch {
  console.error("Could not read the owner password file. Point E2E_OWNER_PASSWORD_FILE at the file used for bootstrap-owner.mjs.");
  process.exit(2);
}
if (!OWNER_PASSWORD) {
  console.error("No owner password configured. Set E2E_OWNER_PASSWORD_FILE (recommended) or E2E_OWNER_PASSWORD, matching scripts/bootstrap-owner.mjs.");
  process.exit(2);
}

const GENERIC_SIGNIN_ERROR = "We could not sign you in. Check your email, your full name (students only) and your password or access code. If you pasted it, remove any extra spaces.";
const VIEW_CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;

let pass = 0;
let fail = 0;
let lastErrorSnippet = "";
function errSnippet(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "";
  const value = body.error;
  if (typeof value !== "string" || !value) return "";
  return value.replace(/[\r\n\t]+/g, " ").slice(0, 120);
}
function detailWithErr(detail, body) {
  const snippet = errSnippet(body);
  if (!snippet) return detail;
  return typeof detail === "string" && detail.includes(snippet) ? detail : `${detail} error="${snippet}"`;
}
function check(name, ok, detail = "") {
  if (ok) pass += 1;
  else fail += 1;
  const extra = !ok && lastErrorSnippet && !(typeof detail === "string" && detail.includes(lastErrorSnippet)) ? ` error="${lastErrorSnippet}"` : "";
  const line = `${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}${extra}`}`;
  console.log(line);
  lastErrorSnippet = "";
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const is2xx = (status) => status >= 200 && status < 300;

async function readJson(res) {
  const text = await res.text().catch(() => "");
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    const snippet = errSnippet(parsed);
    if (snippet) lastErrorSnippet = snippet;
    return parsed;
  } catch {
    return { raw: text.slice(0, 200) };
  }
}
async function discard(res) {
  if (!res) return;
  try {
    const buffer = await res.arrayBuffer();
    const contentType = typeof res.headers?.get === "function" ? res.headers.get("content-type") ?? "" : "";
    if (contentType.includes("application/json") && buffer.byteLength > 0 && buffer.byteLength <= 65536) {
      try {
        const parsed = JSON.parse(new TextDecoder().decode(buffer));
        const snippet = errSnippet(parsed);
        if (snippet) lastErrorSnippet = snippet;
      } catch {
        // Non-JSON bodies (for example PDFs) are simply consumed.
      }
    }
  } catch {
    // Best effort: discarding a response must never abort the run.
  }
}
function asArray(body, keys = []) {
  if (Array.isArray(body)) return body;
  if (body && typeof body === "object") {
    for (const key of keys) {
      if (Array.isArray(body[key])) return body[key];
    }
    if (Array.isArray(body.data)) return body.data;
  }
  return [];
}
function asObject(body, keys = []) {
  if (body && typeof body === "object" && !Array.isArray(body)) {
    for (const key of keys) {
      const value = body[key];
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    }
    return body;
  }
  return {};
}
function detailOf(row) {
  const detail = row && typeof row === "object" ? row.detail : undefined;
  if (detail && typeof detail === "object") return detail;
  if (typeof detail === "string" && detail) {
    try {
      const parsed = JSON.parse(detail);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}
function rowUserId(row) {
  return row?.user_id ?? row?.userId ?? row?.device?.user_id ?? row?.id ?? null;
}
function rowDeviceId(row) {
  return row?.device_id ?? row?.device?.device_id ?? null;
}
function rowEmail(row) {
  return row?.email ?? row?.device?.email ?? null;
}
function rowDocId(row) {
  return row?.doc_id ?? row?.document_id ?? row?.docId ?? null;
}
function extractUserId(body) {
  const obj = asObject(body, ["user", "council", "member", "data"]);
  return obj.user_id ?? obj.userId ?? obj.id ?? (typeof body === "object" && body !== null ? body.user_id ?? body.id ?? null : null);
}
function extractCodeFields(body) {
  const obj = asObject(body, ["created", "access_code", "record", "item", "data"]);
  return { id: typeof obj.id === "string" ? obj.id : null, code: typeof obj.code === "string" ? obj.code : null, row: obj };
}
function deletedCount(body) {
  if (typeof body === "number") return body;
  if (typeof body?.deleted === "number") return body.deleted;
  if (typeof body?.count === "number") return body.count;
  return null;
}
async function pollRows(fetchRows, predicate, attempts = 20) {
  let rows = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      rows = await fetchRows();
    } catch {
      rows = [];
    }
    if (predicate(rows)) return rows;
    await sleep(250);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Minimal valid PDF generator (no pdf-lib dependency in this script).
// ---------------------------------------------------------------------------
function makePdf(title, pageTexts) {
  const enc = new TextEncoder();
  const esc = (s) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)").replace(/[^\x20-\x7E]/g, "?");
  const texts = pageTexts.length > 0 ? pageTexts : ["E2E sample page"];
  const pageCount = texts.length;
  const contentStart = 3 + pageCount;
  const fontObj = contentStart + pageCount;
  const infoObj = fontObj + 1;
  const objects = new Array(infoObj + 1);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${texts.map((_, i) => `${3 + i} 0 R`).join(" ")}] /Count ${pageCount} >>`;
  texts.forEach((text, i) => {
    objects[3 + i] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${contentStart + i} 0 R /Resources << /Font << /F1 ${fontObj} 0 R >> >> >>`;
    const stream = `BT /F1 24 Tf 60 760 Td (${esc(text)}) Tj ET`;
    objects[contentStart + i] = `<< /Length ${enc.encode(stream).length} >>\nstream\n${stream}\nendstream`;
  });
  objects[fontObj] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>";
  objects[infoObj] = `<< /Title (${esc(title)}) /Creator (e2e-cloudflare) >>`;

  const chunks = [];
  const offsets = new Array(infoObj + 1).fill(0);
  let offset = 0;
  const push = (text) => {
    const bytes = enc.encode(text);
    chunks.push(bytes);
    offset += bytes.length;
  };
  push("%PDF-1.4\n");
  for (let idx = 1; idx <= infoObj; idx += 1) {
    offsets[idx] = offset;
    push(`${idx} 0 obj\n${objects[idx]}\nendobj\n`);
  }
  const xrefOffset = offset;
  push(`xref\n0 ${infoObj + 1}\n`);
  push("0000000000 65535 f \n");
  for (let idx = 1; idx <= infoObj; idx += 1) {
    push(`${String(offsets[idx]).padStart(10, "0")} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${infoObj + 1} /Root 1 0 R /Info ${infoObj} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`);
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let position = 0;
  for (const chunk of chunks) {
    out.set(chunk, position);
    position += chunk.length;
  }
  return out;
}

let pdfjsPromise = null;
async function extractPdf(bytes) {
  const raw = new TextDecoder("latin1").decode(bytes);
  try {
    pdfjsPromise ??= import("pdfjs-dist/legacy/build/pdf.mjs");
    const pdfjs = await pdfjsPromise;
    const doc = await pdfjs.getDocument({ data: bytes.slice(), useSystemFonts: true, disableFontFace: true, verbosity: 0 }).promise;
    let text = "";
    for (let n = 1; n <= doc.numPages; n += 1) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      text += content.items.map((it) => ("str" in it ? it.str : "")).join(" ") + "\n";
    }
    let info = {};
    try {
      const metadata = await doc.getMetadata();
      info = metadata?.info ?? metadata ?? {};
    } catch {
      info = {};
    }
    return { text, numPages: doc.numPages, info, raw };
  } catch {
    return { text: raw, numPages: null, info: {}, raw };
  }
}
function infoValue(info, key) {
  const value = info?.[key] ?? info?.[key.toLowerCase()];
  return typeof value === "string" ? value : "";
}

// ---------------------------------------------------------------------------
// Per-actor cookie jar over same-origin HTTP.
// ---------------------------------------------------------------------------
class Actor {
  constructor(label, ipSuffix) {
    this.label = label;
    this.ip = `203.0.113.${ipSuffix}`;
    this.cookies = new Map();
  }
  storeCookies(res) {
    let list = [];
    try {
      list = res.headers.getSetCookie();
    } catch {
      list = [];
    }
    if (!list || list.length === 0) {
      const single = res.headers.get("set-cookie");
      if (single) list = [single];
    }
    for (const entry of list) {
      const first = entry.split(";")[0];
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (value) this.cookies.set(name, value);
      else this.cookies.delete(name);
    }
  }
  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  hasSessionCookie() {
    return this.cookies.has("es_session");
  }
  async req(method, path, options = {}) {
    const { json, form, headers = {}, csrf = true, origin = "same" } = options;
    const finalHeaders = { "cf-connecting-ip": this.ip, ...headers };
    if (csrf) finalHeaders["X-Requested-With"] = "portal";
    const cookie = this.cookieHeader();
    if (cookie) finalHeaders.Cookie = cookie;
    if (method !== "GET" && origin !== null) {
      finalHeaders.Origin = origin === "evil" ? "https://evil.example" : BASE_URL;
    }
    let body;
    if (form) {
      body = form;
    } else if (json !== undefined) {
      body = JSON.stringify(json);
      finalHeaders["Content-Type"] = "application/json";
    }
    const res = await fetch(`${BASE_URL}${path}`, { method, headers: finalHeaders, body, redirect: "manual" });
    this.storeCookies(res);
    return res;
  }
  async signin(payload, headers = {}) {
    const res = await this.req("POST", "/api/auth/signin", { json: payload, headers });
    const data = await readJson(res);
    return { res, data };
  }
  async me() {
    const res = await this.req("GET", "/api/me");
    const data = await readJson(res);
    return { res, data };
  }
  async signout() {
    const res = await this.req("POST", "/api/auth/signout", { json: {} });
    await discard(res);
  }
}

async function fetchStudents(actor) {
  const res = await actor.req("GET", "/api/staff/students?limit=500");
  const body = await readJson(res);
  return asArray(body, ["students"]);
}
async function fetchStudentId(actor, email) {
  const rows = await fetchStudents(actor);
  const row = rows.find((r) => String(r?.email ?? "").toLowerCase() === email.toLowerCase());
  return row ? rowUserId(row) : null;
}
async function fetchCodes(actor) {
  const res = await actor.req("GET", "/api/staff/codes?limit=500");
  const body = await readJson(res);
  return { res, body, rows: asArray(body, ["codes", "access_codes"]) };
}
async function fetchCouncil(actor) {
  const res = await actor.req("GET", "/api/staff/council");
  const body = await readJson(res);
  return { res, body, rows: asArray(body, ["council", "members"]) };
}
async function fetchStats(actor) {
  const res = await actor.req("GET", "/api/staff/stats");
  const body = await readJson(res);
  return { res, data: asObject(body, ["stats"]) };
}
async function fetchActivity(actor) {
  const res = await actor.req("GET", "/api/staff/activity?limit=500");
  const body = await readJson(res);
  return asArray(body, ["events", "activity"]);
}
async function fetchDevices(actor, userId) {
  const res = await actor.req("GET", `/api/staff/devices/${encodeURIComponent(userId)}`);
  const body = await readJson(res);
  return asArray(body, ["devices"]);
}
async function uploadPdf(actor, bytes, meta) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "application/pdf" }), "e2e.pdf");
  form.append("meta", JSON.stringify(meta));
  const res = await actor.req("POST", "/api/staff/documents", { form });
  const body = await readJson(res);
  return { res, body, doc: asObject(body, ["document", "item"]) };
}

const stamp = Date.now();
const ownerEmail = OWNER_EMAIL;
const councilEmail = `council.${stamp}@example.test`;
const throwawayCouncilEmail = `council2.${stamp}@example.test`;
const studentEmail = `student.${stamp}@example.test`;
const missingNameEmail = `noname.${stamp}@example.test`;
const personalEmail = `personal.${stamp}@example.test`;
const otherPersonalEmail = `other.${stamp}@example.test`;
const maxFirstEmail = `maxfirst.${stamp}@example.test`;
const maxSecondEmail = `maxsecond.${stamp}@example.test`;
const batchOneEmail = `batch1.${stamp}@example.test`;
const batchTwoEmail = `batch2.${stamp}@example.test`;
const velocityEmail = `velocity.${stamp}@example.test`;
const rateEmail = `ratelimit.${stamp}@example.test`;
const councilPass = `Council-pass-${stamp}-zQ7!`;
const e2eDeviceId = `e2e-device-${stamp}`;
const e2eSessionId = `e2e-session-${stamp}`;
const e2eOwnerDeviceId = `e2e-owner-device-${stamp}`;
const e2eOwnerSessionId = `e2e-owner-session-${stamp}`;
const e2eVelocityDeviceId = `e2e-velocity-device-${stamp}`;
const e2eVelocitySessionId = `e2e-velocity-session-${stamp}`;
const e2eClientInfo = { screen: "390x844", language: "en-GB", timezone: "Europe/Berlin", platform: "iPhone" };
const grantHeaders = { "x-device-id": e2eDeviceId, "x-session-id": e2eSessionId };

let ownerActor = null;
let councilActor = null;
let studentActor = null;
const createdDocIds = new Set();
const createdCodeIds = new Set();
const knownStudentIds = new Set();

async function cleanup() {
  try {
    if (councilActor) {
      for (const docId of createdDocIds) {
        const res = await councilActor.req("DELETE", `/api/staff/documents/${encodeURIComponent(docId)}`);
        await discard(res);
      }
      for (const codeId of createdCodeIds) {
        const res = await councilActor.req("POST", `/api/staff/codes/${encodeURIComponent(codeId)}/active`, { json: { active: false } });
        await discard(res);
      }
      for (const userId of knownStudentIds) {
        const res = await councilActor.req("POST", `/api/staff/students/${encodeURIComponent(userId)}/status`, { json: { status: "revoked" } });
        await discard(res);
      }
      await councilActor.signout().catch(() => null);
    }
    if (ownerActor) await ownerActor.signout().catch(() => null);
    if (studentActor) await studentActor.signout().catch(() => null);
  } catch {
    // Best effort: this script runs against a disposable local stack.
  }
}

try {
  // ---- owner bootstrap account signs in over the unified form -------------
  ownerActor = new Actor("owner", 10);
  const ownerLogin = await ownerActor.signin({ email: ownerEmail, secret: OWNER_PASSWORD }, { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36" });
  check("owner can sign in with email + password (unified form, role owner)", ownerLogin.res.status === 200 && ownerLogin.data.role === "owner" && ownerActor.hasSessionCookie(), `status=${ownerLogin.res.status} role=${ownerLogin.data.role ?? "missing"} cookie=${ownerActor.hasSessionCookie()}`);
  if (ownerLogin.res.status !== 200) {
    throw new Error("Owner sign-in failed. Run scripts/bootstrap-owner.mjs first and ensure the configured password file matches.");
  }
  const ownerMe = await ownerActor.me();
  check("GET /api/me returns the owner identity", ownerMe.res.status === 200 && ownerMe.data.role === "owner" && String(ownerMe.data.email ?? "").toLowerCase() === ownerEmail, `status=${ownerMe.res.status}`);

  // ---- owner creates council; council signs in through the same form ------
  let r = await ownerActor.req("POST", "/api/owner/council", { json: { email: councilEmail, password: councilPass } });
  let body = await readJson(r);
  check("owner creates a council account", is2xx(r.status), `status=${r.status}`);
  const councilUserIdFromCreate = extractUserId(body);

  councilActor = new Actor("council", 11);
  const councilLogin = await councilActor.signin({ email: councilEmail, secret: councilPass });
  check("unified sign-in: council email + password returns role council and a session cookie", councilLogin.res.status === 200 && councilLogin.data.role === "council" && councilActor.hasSessionCookie(), `status=${councilLogin.res.status} role=${councilLogin.data.role ?? "missing"}`);
  if (councilLogin.res.status !== 200) throw new Error("Council sign-in failed; cannot continue.");

  r = await councilActor.req("POST", "/api/owner/council", { json: { email: `x.${stamp}@example.test`, password: "Another-long-pass-123!" } });
  await discard(r);
  check("council CANNOT create council accounts (owner only)", r.status === 403, `status=${r.status}`);

  const wrongStaffActor = new Actor("council-wrong", 11);
  const wrongStaff = await wrongStaffActor.signin({ email: councilEmail, secret: "wrong-password-123" });
  check("unified sign-in: wrong staff password is the generic 401", wrongStaff.res.status === 401 && wrongStaff.data.error === GENERIC_SIGNIN_ERROR, `status=${wrongStaff.res.status} error=${wrongStaff.data.error ?? "missing"}`);

  const stats0 = await fetchStats(councilActor);
  check("council can read portal stats (counts + recent sign-ins shape)", stats0.res.status === 200 && typeof Number(stats0.data.students_total) === "number" && Array.isArray(stats0.data.recent_logins), `status=${stats0.res.status}`);

  const ownerList = await fetchCouncil(ownerActor);
  check("owner lists council accounts (owner not among them)", ownerList.res.status === 200 && ownerList.rows.some((m) => m.email === councilEmail) && !ownerList.rows.some((m) => String(m.email ?? "").toLowerCase() === ownerEmail) && !ownerList.rows.some((m) => m.role === "owner"), `status=${ownerList.res.status}`);
  const councilList = await fetchCouncil(councilActor);
  check("council can list council accounts read-only (owner never listed)", councilList.res.status === 200 && councilList.rows.some((m) => m.email === councilEmail) && !councilList.rows.some((m) => String(m.email ?? "").toLowerCase() === ownerEmail) && !councilList.rows.some((m) => m.role === "owner"), `status=${councilList.res.status}`);
  let councilUserId = councilUserIdFromCreate;
  const councilRow = councilList.rows.find((m) => m.email === councilEmail);
  if (councilRow && rowUserId(councilRow)) councilUserId = rowUserId(councilRow);

  r = await ownerActor.req("POST", "/api/owner/council", { json: { email: throwawayCouncilEmail, password: "Throwaway-pass-123!" } });
  body = await readJson(r);
  const throwawayId = extractUserId(body);
  check("owner creates a second (throwaway) council account", is2xx(r.status) && typeof throwawayId === "string", `status=${r.status}`);
  r = await councilActor.req("DELETE", `/api/owner/council/${encodeURIComponent(throwawayId ?? "missing")}`);
  await discard(r);
  check("council CANNOT remove council accounts (owner only)", r.status === 403, `status=${r.status}`);
  r = await ownerActor.req("DELETE", `/api/owner/council/${encodeURIComponent(throwawayId ?? "missing")}`);
  await discard(r);
  check("owner removes a council account", is2xx(r.status), `status=${r.status}`);
  const afterRemove = await fetchCouncil(ownerActor);
  check("removed council account disappears from the owner list", afterRemove.res.status === 200 && !afterRemove.rows.some((m) => m.email === throwawayCouncilEmail), `status=${afterRemove.res.status}`);

  // ---- CSRF: writes need X-Requested-With: portal and a same-site Origin --
  r = await councilActor.req("POST", "/api/staff/codes", { json: { label: "e2e csrf probe" }, csrf: false });
  await discard(r);
  check("CSRF: write without X-Requested-With header is refused (403)", r.status === 403, `status=${r.status}`);
  r = await councilActor.req("POST", "/api/staff/codes", { json: { label: "e2e csrf probe" }, origin: "evil" });
  await discard(r);
  check("CSRF: write with a foreign Origin is refused (403)", r.status === 403, `status=${r.status}`);

  // ---- council creates the legacy shared (group) access code --------------
  r = await councilActor.req("POST", "/api/staff/codes", { json: { label: "e2e code" } });
  body = await readJson(r);
  const shared = extractCodeFields(body);
  check("council creates a shared access code and receives the plain code once", is2xx(r.status) && typeof shared.code === "string" && shared.code.length >= 10 && typeof shared.id === "string", `status=${r.status} hasCode=${typeof shared.code === "string"}`);
  const code = shared.code ?? "";
  const codeId = shared.id;
  if (codeId) createdCodeIds.add(codeId);
  const codesList = await fetchCodes(councilActor);
  const codesRaw = JSON.stringify(codesList.body);
  check("code list contains the new code and never exposes the hash, lookup or plain code", codesList.res.status === 200 && codesList.rows.some((row) => row.id === codeId) && !codesRaw.includes(code) && codesList.rows.every((row) => !("code_hash" in row) && !("code_lookup" in row)), `status=${codesList.res.status}`);
  check("council cannot read access code hashes/lookups directly", !codesRaw.includes("code_hash") && !codesRaw.includes("code_lookup"), "hash/lookup fields present in code list response");

  const missingNameActor = new Actor("noname", 19);
  const missingName = await missingNameActor.signin({ email: missingNameEmail, secret: code });
  check("student sign-in without a full name is the generic 401 (no enumeration)", missingName.res.status === 401 && missingName.data.error === GENERIC_SIGNIN_ERROR, `status=${missingName.res.status}`);

  // ---- council uploads PDFs through the staff API --------------------------
  const mainPdfBytes = makePdf("E2E Past Exam 2025", ["E2E sample page 1", "E2E sample page 2", "E2E sample page 3"]);
  const mainMeta = { title: "E2E Past Exam 2025", semester: "LS1", track: "french", course: "E2E Course", kind: "past_exam", exam_type: "final", year: 2025 };
  const mainUp = await uploadPdf(councilActor, mainPdfBytes, mainMeta);
  const docId = typeof mainUp.doc.id === "string" ? mainUp.doc.id : null;
  if (docId) createdDocIds.add(docId);
  check("council uploads a PDF through POST /api/staff/documents", is2xx(mainUp.res.status) && typeof docId === "string", `status=${mainUp.res.status}`);
  const dupUp = await uploadPdf(councilActor, mainPdfBytes, mainMeta);
  check("duplicate upload of the same PDF is refused with 409", dupUp.res.status === 409, `status=${dupUp.res.status}`);

  const extraDocs = [];
  for (const spec of [
    { title: "E2E Mock Exam 2025", kind: "mock_exam", exam_type: "midterm", year: 2025 },
    { title: "E2E Council Guide", kind: "guide", exam_type: null, year: 2024 },
    { title: "E2E Council Notes", kind: "notes", exam_type: null, year: null },
    { title: "E2E Council Other", kind: "other", exam_type: null, year: null },
  ]) {
    const bytes = makePdf(spec.title, [`E2E ${spec.kind} page`]);
    const meta = { title: spec.title, semester: "LS1", track: "french", course: "E2E Course", kind: spec.kind, year: spec.year };
    if (spec.exam_type) meta.exam_type = spec.exam_type;
    const up = await uploadPdf(councilActor, bytes, meta);
    const id = typeof up.doc.id === "string" ? up.doc.id : null;
    check(`council uploads a ${spec.kind} document`, is2xx(up.res.status) && typeof id === "string", `status=${up.res.status}`);
    if (id) {
      createdDocIds.add(id);
      extraDocs.push({ id, kind: spec.kind });
    }
  }
  if (!docId) throw new Error("Main document upload did not return an id; cannot continue document checks.");

  // ---- student sign-in matrix ----------------------------------------------
  const wrongCodeActor = new Actor("student-wrong", 12);
  const wrongCode = await wrongCodeActor.signin({ email: studentEmail, secret: "WRONG-CODE-0000", full_name: "Test Student" });
  check("wrong access code is rejected with the generic 401", wrongCode.res.status === 401 && wrongCode.data.error === GENERIC_SIGNIN_ERROR, `status=${wrongCode.res.status}`);

  const takeoverActor = new Actor("takeover", 12);
  const takeover = await takeoverActor.signin({ email: councilEmail, secret: code, full_name: "Test Student" });
  check("a staff email cannot be used to sign in as a student (no takeover)", takeover.res.status === 401 && takeover.data.error === GENERIC_SIGNIN_ERROR, `status=${takeover.res.status}`);

  studentActor = new Actor("student", 12);
  const studentLogin = await studentActor.signin({ email: studentEmail, secret: code, full_name: "Test Student" });
  check("unified sign-in: student email + access code as secret returns role student and an HttpOnly session cookie", studentLogin.res.status === 200 && studentLogin.data.role === "student" && studentActor.hasSessionCookie(), `status=${studentLogin.res.status} role=${studentLogin.data.role ?? "missing"}`);

  const legacyActor = new Actor("student-legacy", 12);
  const legacyLogin = await legacyActor.signin({ email: studentEmail, full_name: "Test Student", access_code: code });
  check("legacy shared code still works (access_code alias signs a student in)", legacyLogin.res.status === 200 && legacyLogin.data.role === "student", `status=${legacyLogin.res.status} role=${legacyLogin.data.role ?? "missing"}`);

  const mismatchActor = new Actor("student-mismatch", 12);
  const mismatch = await mismatchActor.signin({ email: studentEmail, secret: code, full_name: "Somebody Else" });
  check("same email with a different name is rejected", mismatch.res.status === 401 && mismatch.data.error === GENERIC_SIGNIN_ERROR, `status=${mismatch.res.status}`);

  const studentMe = await studentActor.me();
  check("GET /api/me returns the student identity", studentMe.res.status === 200 && studentMe.data.role === "student" && String(studentMe.data.email ?? "").toLowerCase() === studentEmail && studentMe.data.full_name === "Test Student", `status=${studentMe.res.status}`);

  const studentUserId = await fetchStudentId(councilActor, studentEmail);
  if (studentUserId) knownStudentIds.add(studentUserId);

  // ---- what a student can and cannot do ------------------------------------
  const listRes = await studentActor.req("GET", "/api/documents?limit=100");
  const listText = await listRes.text().catch(() => "");
  let listBody = {};
  try { listBody = JSON.parse(listText); } catch { listBody = {}; }
  const listRows = asArray(listBody, ["documents"]);
  const expectedIds = [docId, ...extraDocs.map((d) => d.id)].filter(Boolean);
  check("student can list documents of every section kind", listRes.status === 200 && expectedIds.every((id) => listRows.some((d) => d.id === id)), `status=${listRes.status} found=${listRows.length}`);
  check("student list NEVER exposes a storage path or object URL (no direct bucket access)", listRes.status === 200 && !listText.includes("storage_path") && !/https?:\/\/[^\s"']+\.pdf/i.test(listText), "storage path or PDF URL present in list response");

  const coursesRes = await studentActor.req("GET", "/api/courses?limit=100");
  const coursesBody = await readJson(coursesRes);
  const courseRows = asArray(coursesBody, ["courses"]);
  check("student can list courses including the E2E course", coursesRes.status === 200 && courseRows.some((row) => row.course === "E2E Course"), `status=${coursesRes.status}`);

  r = await studentActor.req("DELETE", `/api/staff/documents/${encodeURIComponent(docId)}`);
  await discard(r);
  check("student CANNOT delete documents", r.status === 401 || r.status === 403, `status=${r.status}`);

  const studentUpload = await uploadPdf(studentActor, mainPdfBytes, { title: "Student Upload Probe", semester: "LS1", track: "french", course: "E2E Course", kind: "other" });
  check("student CANNOT upload documents", studentUpload.res.status === 401 || studentUpload.res.status === 403, `status=${studentUpload.res.status}`);

  r = await studentActor.req("GET", "/api/staff/codes");
  await discard(r);
  check("student CANNOT list access codes (no code verification oracle)", r.status === 401 || r.status === 403, `status=${r.status}`);

  r = await studentActor.req("GET", "/api/staff/council");
  await discard(r);
  check("student CANNOT list council accounts", r.status === 401 || r.status === 403, `status=${r.status}`);

  r = await studentActor.req("GET", "/api/staff/students");
  await discard(r);
  check("student CANNOT list all students (own identity only via /api/me)", r.status === 401 || r.status === 403, `status=${r.status}`);

  if (studentUserId) {
    r = await studentActor.req("POST", `/api/staff/students/${encodeURIComponent(studentUserId)}/status`, { json: { status: "revoked" } });
    await discard(r);
    check("student CANNOT call staff student-status endpoint", r.status === 401 || r.status === 403, `status=${r.status}`);
  } else {
    check("student CANNOT call staff student-status endpoint", false, "could not discover student user id from staff list");
  }

  r = await studentActor.req("GET", "/api/staff/stats");
  await discard(r);
  check("student CANNOT read portal stats", r.status === 401 || r.status === 403, `status=${r.status}`);

  // ---- delivery: terms gate, then grant + single-consume open --------------
  async function requestGrant(actor, documentId, headers = {}) {
    const res = await actor.req("POST", "/api/documents/grant", { json: { document_id: documentId }, headers });
    const grantBody = await readJson(res);
    return { res, grantBody, grantId: typeof grantBody.grant_id === "string" ? grantBody.grant_id : typeof grantBody.id === "string" ? grantBody.id : null };
  }
  async function consumeGrant(actor, documentId, grantId, headers = {}) {
    return actor.req("POST", "/api/documents/open", { json: { document_id: documentId, grant_id: grantId }, headers });
  }
  async function openDocument(actor, documentId, headers = {}) {
    const grant = await requestGrant(actor, documentId, headers);
    if (grant.res.status !== 200 || typeof grant.grantId !== "string") {
      return { ok: false, grantStatus: grant.res.status, grantBody: grant.grantBody, grantId: null, response: null };
    }
    const response = await consumeGrant(actor, documentId, grant.grantId, headers);
    return { ok: true, grantStatus: grant.res.status, grantBody: grant.grantBody, grantId: grant.grantId, response };
  }

  const anonActor = new Actor("anon", 39);
  const anonGrant = await requestGrant(anonActor, docId, grantHeaders);
  check("document grant without a session is refused", anonGrant.res.status === 401 || anonGrant.res.status === 403, `status=${anonGrant.res.status}`);

  const csrfGrantRes = await studentActor.req("POST", "/api/documents/grant", { json: { document_id: docId }, headers: grantHeaders, csrf: false });
  await discard(csrfGrantRes);
  check("CSRF: document grant without X-Requested-With is refused (403)", csrfGrantRes.status === 403, `status=${csrfGrantRes.status}`);

  const termsGrant = await requestGrant(studentActor, docId, grantHeaders);
  check("terms_required: grant is refused before a student accepts the terms", termsGrant.res.status === 403 && termsGrant.grantBody.code === "terms_required" && termsGrant.grantBody.error === "Accept the terms first.", `status=${termsGrant.res.status} code=${termsGrant.grantBody.code ?? "missing"}`);

  r = await studentActor.req("POST", "/api/terms/accept", { json: { version: "v1", device: e2eDeviceId } });
  await discard(r);
  check("student accepts the current terms", is2xx(r.status), `status=${r.status}`);
  r = await studentActor.req("GET", "/api/terms");
  body = await readJson(r);
  check("terms status confirms v1 acceptance", r.status === 200 && body.accepted === true && body.version === "v1", `status=${r.status}`);

  const opened = await openDocument(studentActor, docId, grantHeaders);
  check("grant step issues a short-lived grant after terms acceptance", opened.ok && opened.grantStatus === 200 && typeof opened.grantBody.expires_in === "number", `grantStatus=${opened.grantStatus}`);
  check("grant response never contains an object URL or storage path", opened.ok && !JSON.stringify(opened.grantBody).includes("storage_path") && !/https?:\/\//i.test(JSON.stringify(opened.grantBody)), "grant body exposed a URL or path");
  if (!opened.ok || !opened.response) {
    check("student gets the document as application/pdf", false, `grantStatus=${opened.grantStatus}`);
    check("stamped PDF checks (header, metadata, view code, text)", false, "no consume response to inspect");
  } else {
    const docResponse = opened.response;
    const docKindHeader = docResponse.headers.get("x-doc-kind");
    const cacheControlHeader = docResponse.headers.get("cache-control") ?? "";
    const dispositionHeader = docResponse.headers.get("content-disposition") ?? "";
    const viewCodeHeader = docResponse.headers.get("x-view-code");
    const exposeHeaders = (docResponse.headers.get("access-control-expose-headers") ?? "").toLowerCase();
    let headerWatermark = null;
    try {
      headerWatermark = JSON.parse(decodeURIComponent(docResponse.headers.get("x-watermark") ?? "null"));
    } catch {
      headerWatermark = null;
    }
    const bytes = new Uint8Array(await docResponse.arrayBuffer());
    check("student gets the document as application/pdf", docResponse.status === 200 && (docResponse.headers.get("content-type") ?? "").includes("application/pdf"), `status=${docResponse.status}`);
    check("X-Watermark header names the student (name + email)", headerWatermark?.name === "Test Student" && headerWatermark?.email === studentEmail, JSON.stringify(headerWatermark));
    check("open sends the kind header and Cache-Control: no-store", docKindHeader === "past_exam" && cacheControlHeader.includes("no-store"), `kind=${docKindHeader} cache-control=${cacheControlHeader}`);
    check("document is served inline, never as an attachment download", docResponse.status === 200 && !dispositionHeader.toLowerCase().includes("attachment"), dispositionHeader || "no Content-Disposition");
    check("X-View-Code header is an 8-character view serial", typeof viewCodeHeader === "string" && VIEW_CODE_RE.test(viewCodeHeader), viewCodeHeader ?? "missing");
    check("Access-Control-Expose-Headers includes X-View-Code when present (same-origin does not require it)", exposeHeaders === "" || exposeHeaders.includes("x-view-code"), exposeHeaders || "absent (same-origin)");
    const extracted = await extractPdf(bytes);
    const titleValue = infoValue(extracted.info, "Title") || (extracted.raw.includes("/Title (E2E Past Exam 2025)") ? "E2E Past Exam 2025" : "");
    const subjectValue = infoValue(extracted.info, "Subject") || extracted.raw;
    const keywordsValue = infoValue(extracted.info, "Keywords") || extracted.raw;
    const producerValue = infoValue(extracted.info, "Producer") || extracted.raw;
    check("stamped PDF keeps its 3 pages", extracted.numPages === 3, `pages=${extracted.numPages ?? "unknown"}`);
    check("stamped PDF title is unchanged", titleValue === "E2E Past Exam 2025", `title=${titleValue || "missing"}`);
    check("stamped PDF metadata names the student", subjectValue.includes(studentEmail), "subject does not contain the student email");
    check("stamped PDF metadata carries the portal stamp", keywordsValue.includes("portal-stamp") && producerValue.includes("EduSphere"), "keywords/producer missing");
    check("stamped PDF is larger than the original", bytes.length > mainPdfBytes.length, `${bytes.length} <= ${mainPdfBytes.length}`);
    check("stamp text (Licensed to <name> <email>) is inside the PDF content", extracted.text.includes("Licensed to") && extracted.text.includes("Test Student") && extracted.text.includes(studentEmail), "footer/watermark text not found in extracted text");
    check("view code appears in the stamped PDF text (footer Ref)", typeof viewCodeHeader === "string" && extracted.text.includes(viewCodeHeader), `viewCode=${viewCodeHeader ?? "missing"}`);

    const secondOpened = await openDocument(studentActor, docId, grantHeaders);
    const secondViewCode = secondOpened.ok ? secondOpened.response.headers.get("x-view-code") : null;
    if (secondOpened.ok) await discard(secondOpened.response);
    check("view code differs per view (second open gets a new X-View-Code)", secondOpened.ok && secondOpened.response.status === 200 && typeof secondViewCode === "string" && VIEW_CODE_RE.test(secondViewCode) && secondViewCode !== viewCodeHeader, `first=${viewCodeHeader ?? "missing"} second=${secondViewCode ?? "missing"}`);
  }

  // ---- grants are single-use and bound to user + document ------------------
  const reuseGrant = await requestGrant(studentActor, docId, grantHeaders);
  const firstConsume = reuseGrant.grantId ? await consumeGrant(studentActor, docId, reuseGrant.grantId, grantHeaders) : null;
  if (firstConsume) await discard(firstConsume);
  check("a fresh grant can be consumed once", reuseGrant.res.status === 200 && firstConsume?.status === 200, `grantStatus=${reuseGrant.res.status} consumeStatus=${firstConsume?.status ?? "none"}`);
  const secondConsume = reuseGrant.grantId ? await consumeGrant(studentActor, docId, reuseGrant.grantId, grantHeaders) : null;
  const secondConsumeBody = secondConsume ? await readJson(secondConsume) : {};
  check("a grant cannot be used twice", secondConsume?.status === 403 && secondConsumeBody.error === "Open the document again.", `status=${secondConsume?.status ?? "none"}`);

  const otherUserGrant = await requestGrant(studentActor, docId, grantHeaders);
  const otherUserConsume = otherUserGrant.grantId ? await consumeGrant(councilActor, docId, otherUserGrant.grantId, grantHeaders) : null;
  const otherUserBody = otherUserConsume ? await readJson(otherUserConsume) : {};
  check("a grant cannot be used by another user", otherUserGrant.res.status === 200 && otherUserConsume?.status === 403 && otherUserBody.error === "Open the document again.", `grantStatus=${otherUserGrant.res.status} consumeStatus=${otherUserConsume?.status ?? "none"}`);

  const otherDocId = extraDocs[0]?.id ?? null;
  let otherDocStatus = 0;
  let otherDocBody = {};
  if (otherDocId) {
    const otherGrant = await requestGrant(studentActor, docId, grantHeaders);
    if (otherGrant.grantId) {
      const consume = await consumeGrant(studentActor, otherDocId, otherGrant.grantId, grantHeaders);
      otherDocStatus = consume.status;
      otherDocBody = await readJson(consume);
    }
  }
  check("a grant cannot be used for another document", otherDocStatus === 403 && otherDocBody.error === "Open the document again.", `consumeStatus=${otherDocStatus}`);

  const councilOpened = await openDocument(councilActor, docId);
  check("council can also open a stamped document (staff are terms-exempt)", councilOpened.ok && councilOpened.response.status === 200 && (councilOpened.response.headers.get("content-type") ?? "").includes("application/pdf"), `grantStatus=${councilOpened.grantStatus} status=${councilOpened.ok ? councilOpened.response.status : "none"}`);
  if (councilOpened.ok) await discard(councilOpened.response);

  // ---- overview after a student has signed in and viewed -------------------
  const stats2 = await fetchStats(councilActor);
  const s = stats2.data;
  const recentLogins = asArray(s.recent_logins, []);
  check("overview counts students, documents by kind, views and logins", stats2.res.status === 200 && Number(s.students_total) >= 1 && Number(s.students_active) >= 1 && Number(s.documents_total) >= expectedIds.length && Number(s.documents_by_kind?.past_exam) >= 1 && Number(s.documents_by_kind?.mock_exam) >= 1 && Number(s.documents_by_kind?.guide) >= 1 && Number(s.documents_by_kind?.notes) >= 1 && Number(s.documents_by_kind?.other) >= 1 && Number(s.logins_today) >= 1 && Number(s.logins_7d) >= 1 && Number(s.views_7d) >= 1 && recentLogins.some((row) => row.email === studentEmail && row.role === "student"), `status=${stats2.res.status}`);
  check("overview hides the owner from a council caller", stats2.res.status === 200 && !recentLogins.some((row) => row.email === ownerEmail || row.role === "owner"), "owner visible in council recent_logins");

  // ---- v3 over HTTP: devices, activity, track, aggregates, owner hiding ----
  const deviceStudentActor = new Actor("student-device", 12);
  const deviceLogin = await deviceStudentActor.signin(
    { email: studentEmail, secret: code, full_name: "Test Student", client: { ...e2eClientInfo, device_id: e2eDeviceId, session_id: e2eSessionId } },
    { "x-device-id": e2eDeviceId, "x-session-id": e2eSessionId, "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1" },
  );
  check("v3 login with device facts succeeds as student", deviceLogin.res.status === 200 && deviceLogin.data.role === "student", `status=${deviceLogin.res.status}`);

  const recordedDevices = studentUserId
    ? await pollRows(() => fetchDevices(councilActor, studentUserId), (rows) => rows.some((d) => d.device_id === e2eDeviceId || rowDeviceId(d) === e2eDeviceId))
    : [];
  check("login records a user_devices row for the new device", recordedDevices.some((d) => (d.device_id ?? rowDeviceId(d)) === e2eDeviceId && Number(d.login_count ?? 0) >= 1), `devices=${recordedDevices.length}`);

  const loginActivity = await pollRows(() => fetchActivity(councilActor), (rows) => rows.some((row) => String(rowUserId(row)) === String(studentUserId) && row.event === "login" && rowDeviceId(row) === e2eDeviceId));
  check("login records a login activity event carrying the device id", loginActivity.some((row) => String(rowUserId(row)) === String(studentUserId) && row.event === "login" && rowDeviceId(row) === e2eDeviceId), "no matching login activity row");

  // Policy: failed sign-ins are only logged for emails that belong to a user (unknown emails cost no D1 write).
  const knownStudentWrongActor = new Actor("wrong-code-known-student", 91);
  await knownStudentWrongActor.signin({ email: studentEmail, secret: "WRONG-CODE-0000", full_name: "Test Student" });
  const failedLoginActivity = await pollRows(() => fetchActivity(councilActor), (rows) => rows.some((row) => row.event === "login_failed" && String(rowEmail(row) ?? "").toLowerCase() === studentEmail));
  check("login_failed is logged for a wrong access code", failedLoginActivity.some((row) => row.event === "login_failed" && String(rowEmail(row) ?? "").toLowerCase() === studentEmail), "no login_failed row for the student");

  r = await deviceStudentActor.req("POST", "/api/track", {
    json: {
      events: [
        { event: "page", path: "/library" },
        { event: "violation", path: `/doc/${docId}`, doc_id: docId, detail: { kind: "print" } },
        { event: "client_error", path: "/library", detail: { message: `E2E client error ${stamp}`, source: "e2e-cloudflare" } },
      ],
      client: e2eClientInfo,
    },
    headers: { "x-device-id": e2eDeviceId, "x-session-id": e2eSessionId },
  });
  body = await readJson(r);
  check("track accepts authenticated violation and client_error events (page events are no longer stored)", r.status === 200 && body.ok === true && body.accepted === 2, `status=${r.status} accepted=${body.accepted ?? "missing"}`);

  const trackedViolations = await pollRows(() => fetchActivity(councilActor), (rows) => rows.some((row) => row.event === "violation" && String(rowUserId(row)) === String(studentUserId) && detailOf(row).kind === "print" && Number(row.severity) === 1));
  check("track records the authenticated violation with server-set severity 1", trackedViolations.some((row) => detailOf(row).kind === "print" && Number(row.severity) === 1), "no severity-1 print violation row");

  const anonKind = `anon_${stamp}`;
  const anonTrackActor = new Actor("anon-track", 39);
  r = await anonTrackActor.req("POST", "/api/track", {
    json: { events: [{ event: "violation", path: `/doc/${docId}`, doc_id: docId, detail: { kind: anonKind } }], client: e2eClientInfo },
    headers: { "x-device-id": e2eDeviceId, "x-session-id": e2eSessionId },
  });
  body = await readJson(r);
  check("track rejects an anonymous violation event", r.status !== 200 || body.accepted === 0, `status=${r.status} accepted=${body.accepted ?? "missing"}`);
  await sleep(500);
  const afterAnonActivity = await fetchActivity(councilActor);
  check("rejected anonymous violation is not stored", !afterAnonActivity.some((row) => detailOf(row).kind === anonKind), "anonymous violation was stored");

  r = await studentActor.req("GET", "/api/staff/activity?limit=5");
  await discard(r);
  check("student CANNOT read activity", r.status === 401 || r.status === 403, `status=${r.status}`);
  r = await studentActor.req("GET", `/api/staff/devices/${encodeURIComponent(studentUserId ?? "missing")}`);
  await discard(r);
  check("student CANNOT read user devices", r.status === 401 || r.status === 403, `status=${r.status}`);
  r = await studentActor.req("GET", "/api/staff/abuse-flags?hours=24");
  await discard(r);
  check("student CANNOT call abuse-flags", r.status === 401 || r.status === 403, `status=${r.status}`);
  r = await studentActor.req("GET", "/api/staff/error-summary?hours=24");
  await discard(r);
  check("student CANNOT call error-summary", r.status === 401 || r.status === 403, `status=${r.status}`);

  const uploadAudit = await pollRows(() => fetchActivity(councilActor), (rows) => rows.some((row) => row.event === "staff_action" && String(rowDocId(row)) === String(docId) && detailOf(row).action === "upload"));
  check("document upload writes a staff_action activity row", uploadAudit.some((row) => detailOf(row).action === "upload" && (!councilUserId || String(rowUserId(row)) === String(councilUserId))), "no upload staff_action row for the main document");

  r = await deviceStudentActor.req("POST", "/api/track", {
    json: {
      events: [1, 2, 3].map(() => ({ event: "violation", path: `/doc/${docId}`, doc_id: docId, detail: { kind: "print", source: "e2e-seed" } })),
      client: e2eClientInfo,
    },
    headers: { "x-device-id": e2eDeviceId, "x-session-id": e2eSessionId },
  });
  body = await readJson(r);
  check("seeded violation events are accepted through track", r.status === 200 && body.accepted === 3, `status=${r.status} accepted=${body.accepted ?? "missing"}`);

  const councilActivityRows = await fetchActivity(councilActor);
  check("council can read activity for a student", councilActivityRows.some((row) => String(rowUserId(row)) === String(studentUserId) && row.event === "login"), "no student login row visible to council");
  const councilDeviceRows = studentUserId ? await fetchDevices(councilActor, studentUserId) : [];
  check("council can read user devices for a student", councilDeviceRows.some((d) => (d.device_id ?? rowDeviceId(d)) === e2eDeviceId), "student device not visible to council");

  const flagCountOf = (row) => Number(row.count ?? detailOf(row).count ?? detailOf(row).violations ?? detailOf(row).events ?? 0);
  const flagKindOf = (row) => row?.flag ?? row?.kind ?? null;
  const flagsRows = await pollRows(async () => {
    const fr = await councilActor.req("GET", "/api/staff/abuse-flags?hours=24");
    const fb = await readJson(fr);
    return asArray(fb, ["flags"]);
  }, (rows) => rows.some((f) => flagKindOf(f) === "violations" && String(f.user_id ?? f.userId ?? "") === String(studentUserId) && flagCountOf(f) >= 3));
  check("abuse-flags returns a violations flag after seeded events", flagsRows.some((f) => flagKindOf(f) === "violations" && String(f.user_id ?? f.userId ?? "") === String(studentUserId) && flagCountOf(f) >= 3), `flags=${flagsRows.length}:${flagsRows.map((f) => flagKindOf(f) ?? "missing").join(",")}`);

  const errorRows = await pollRows(async () => {
    const er = await councilActor.req("GET", "/api/staff/error-summary?hours=24");
    const eb = await readJson(er);
    return asArray(eb, ["summary", "errors"]);
  }, (rows) => rows.some((row) => typeof row.message === "string" && row.message.includes(`E2E client error ${stamp}`)));
  check("council can read error-summary and sees the tracked client error", errorRows.some((row) => typeof row.message === "string" && row.message.includes(`E2E client error ${stamp}`)), "tracked client error not in summary");

  // Owner activity/device rows are real but hidden from council (both ways).
  const ownerDeviceActor = new Actor("owner-device", 10);
  const ownerDeviceLogin = await ownerDeviceActor.signin(
    { email: ownerEmail, secret: OWNER_PASSWORD, client: { ...e2eClientInfo, screen: "1920x1080", device_id: e2eOwnerDeviceId, session_id: e2eOwnerSessionId } },
    { "x-device-id": e2eOwnerDeviceId, "x-session-id": e2eOwnerSessionId, "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36" },
  );
  const ownerFailActor = new Actor("owner-fail", 10);
  const ownerFail = await ownerFailActor.signin({ email: ownerEmail, secret: "wrong-owner-password-123" });
  const ownerStats = await fetchStats(ownerActor);
  const ownerRecent = asArray(ownerStats.data.recent_logins, []).find((row) => String(row.email ?? "").toLowerCase() === ownerEmail);
  const ownerUserId = ownerRecent ? rowUserId(ownerRecent) : null;
  const ownerActivityRows = await pollRows(() => fetchActivity(ownerActor), (rows) => rows.some((row) => String(rowEmail(row) ?? "").toLowerCase() === ownerEmail && row.event === "login"));
  const ownerFailedRows = ownerActivityRows.filter((row) => row.event === "login_failed" && String(rowEmail(row) ?? "").toLowerCase() === ownerEmail);
  const ownerDeviceRows = ownerUserId ? await pollRows(() => fetchDevices(ownerActor, ownerUserId), (rows) => rows.some((d) => (d.device_id ?? rowDeviceId(d)) === e2eOwnerDeviceId)) : [];
  check("owner activity/device rows exist for the owner (setup for the hiding checks)", ownerDeviceLogin.res.status === 200 && ownerFail.res.status === 401 && ownerFail.data.error === GENERIC_SIGNIN_ERROR && ownerActivityRows.some((row) => row.event === "login") && ownerFailedRows.length >= 1 && Boolean(ownerUserId) && ownerDeviceRows.some((d) => (d.device_id ?? rowDeviceId(d)) === e2eOwnerDeviceId), `login=${ownerDeviceLogin.res.status} fail=${ownerFail.res.status} ownerId=${ownerUserId ? "found" : "missing"} devices=${ownerDeviceRows.length}`);

  const councilOwnerActivity = await fetchActivity(councilActor);
  check("owner rows are hidden from council in activity", !councilOwnerActivity.some((row) => String(rowEmail(row) ?? "").toLowerCase() === ownerEmail || (ownerUserId && String(rowUserId(row)) === String(ownerUserId)) || row.role === "owner"), "owner activity visible to council");
  const councilOwnerDevices = ownerUserId ? await fetchDevices(councilActor, ownerUserId) : [];
  check("owner devices are hidden from council", Boolean(ownerUserId) && councilOwnerDevices.length === 0, ownerUserId ? `visible=${councilOwnerDevices.length}` : "owner id not discoverable from owner stats");
  check("owner can still see their own activity and device rows", ownerActivityRows.some((row) => String(rowEmail(row) ?? "").toLowerCase() === ownerEmail) && ownerDeviceRows.some((d) => (d.device_id ?? rowDeviceId(d)) === e2eOwnerDeviceId), "owner cannot see own rows");

  // ---- v4: personal codes, binding, batch, devices, velocity ---------------
  r = await councilActor.req("POST", "/api/staff/codes", { json: { label: "E2E personal code", email: personalEmail, max_students: 1 } });
  body = await readJson(r);
  const personal = extractCodeFields(body);
  check("council creates a personal code bound to one email", is2xx(r.status) && typeof personal.id === "string" && typeof personal.code === "string" && personal.code.length >= 10, `status=${r.status}`);
  const personalCode = personal.code ?? "";
  const personalCodeId = personal.id;
  if (personalCodeId) createdCodeIds.add(personalCodeId);
  const personalList = await fetchCodes(councilActor);
  const personalRow = personalList.rows.find((row) => row.id === personalCodeId);
  check("personal code row shows bound email and max_students = 1 without secrets", Boolean(personalRow) && personalRow.bound_email === personalEmail && Number(personalRow.max_students) === 1 && !("code_hash" in personalRow) && !("code_lookup" in personalRow) && !JSON.stringify(personalList.body).includes(personalCode), `status=${personalList.res.status} found=${Boolean(personalRow)}`);

  const personalWrongActor = new Actor("personal-wrong", 13);
  const personalWrong = await personalWrongActor.signin({ email: otherPersonalEmail, secret: personalCode, full_name: "Personal Student" });
  check("personal code does NOT work for another email (generic 401)", personalWrong.res.status === 401 && personalWrong.data.error === GENERIC_SIGNIN_ERROR, `status=${personalWrong.res.status}`);

  const personalActor = new Actor("personal", 13);
  const personalLogin = await personalActor.signin({ email: personalEmail, secret: personalCode, full_name: "Personal Student" });
  check("personal code works for its bound email", personalLogin.res.status === 200 && personalLogin.data.role === "student" && personalActor.hasSessionCookie(), `status=${personalLogin.res.status} role=${personalLogin.data.role ?? "missing"}`);
  const personalUserId = await fetchStudentId(councilActor, personalEmail);
  if (personalUserId) knownStudentIds.add(personalUserId);

  r = await councilActor.req("POST", "/api/staff/codes", { json: { label: "E2E max-one code", max_students: 1 } });
  body = await readJson(r);
  const maxOne = extractCodeFields(body);
  check("council creates an unbound max_students = 1 code", is2xx(r.status) && typeof maxOne.id === "string" && typeof maxOne.code === "string" && maxOne.code.length >= 10, `status=${r.status}`);
  if (maxOne.id) createdCodeIds.add(maxOne.id);
  const maxOneCode = maxOne.code ?? "";

  const maxFirstActor = new Actor("max-first", 14);
  const maxFirstLogin = await maxFirstActor.signin({ email: maxFirstEmail, secret: maxOneCode, full_name: "Max First Student" });
  check("first student binds and uses a max_students = 1 code", maxFirstLogin.res.status === 200 && maxFirstLogin.data.role === "student", `status=${maxFirstLogin.res.status}`);
  const maxFirstId = await fetchStudentId(councilActor, maxFirstEmail);
  if (maxFirstId) knownStudentIds.add(maxFirstId);

  const maxSecondActor = new Actor("max-second", 15);
  const maxSecondLogin = await maxSecondActor.signin({ email: maxSecondEmail, secret: maxOneCode, full_name: "Max Second Student" });
  check("second student cannot use a max_students = 1 code already bound to someone else", maxSecondLogin.res.status === 401 && maxSecondLogin.data.error === GENERIC_SIGNIN_ERROR, `status=${maxSecondLogin.res.status}`);

  r = await councilActor.req("POST", "/api/staff/codes/batch", {
    json: {
      items: [
        { name: "Batch One", email: batchOneEmail },
        { name: "Batch Two", email: batchTwoEmail },
        { name: "Batch Bad", email: "not-an-email" },
      ],
    },
  });
  body = await readJson(r);
  const batchCreated = asArray(body, ["created"]);
  const batchFailed = asArray(body, ["failed"]);
  for (const item of batchCreated) {
    if (typeof item?.id === "string") createdCodeIds.add(item.id);
  }
  check("batch creation returns per-item created and failed results", is2xx(r.status) && batchCreated.length === 2 && batchFailed.length === 1 && batchFailed[0]?.email === "not-an-email" && typeof batchFailed[0]?.error === "string" && batchCreated.every((item) => typeof item?.id === "string" && typeof item?.code === "string" && item.code.length >= 10) && batchCreated[0]?.code !== batchCreated[1]?.code, `status=${r.status} created=${batchCreated.length} failed=${batchFailed.length}`);
  const batchOne = batchCreated.find((item) => (item.bound_email ?? item.email) === batchOneEmail) ?? batchCreated[0];
  const batchOneCode = typeof batchOne?.code === "string" ? batchOne.code : "";

  const batchOneActor = new Actor("batch-one", 16);
  const batchLogin = batchOneCode
    ? await batchOneActor.signin({ email: batchOneEmail, secret: batchOneCode, full_name: "Batch One" })
    : { res: { status: 0 }, data: {} };
  check("a batch-created personal code works for its bound email", batchLogin.res.status === 200 && batchLogin.data.role === "student" && batchOneActor.hasSessionCookie(), `status=${batchLogin.res.status}`);

  const batchWrongActor = new Actor("batch-wrong", 17);
  const batchWrong = batchOneCode
    ? await batchWrongActor.signin({ email: batchTwoEmail, secret: batchOneCode, full_name: "Batch One" })
    : { res: { status: 0 }, data: {} };
  check("a batch-created personal code does not work for another email", batchWrong.res.status === 401 && batchWrong.data.error === GENERIC_SIGNIN_ERROR, `status=${batchWrong.res.status}`);

  r = await councilActor.req("POST", "/api/owner/council", { json: { email: `y.${stamp}@example.test`, password: "Another-long-pass-456!" } });
  await discard(r);
  check("council can create personal/batch codes but still CANNOT create council accounts", r.status === 403, `status=${r.status}`);

  // Terms for the personal-code student: refused first, then opens.
  const personalTermsGrant = await requestGrant(personalActor, docId, grantHeaders);
  check("terms_required: personal-code student is refused before acceptance", personalTermsGrant.res.status === 403 && personalTermsGrant.grantBody.code === "terms_required" && personalTermsGrant.grantBody.error === "Accept the terms first.", `status=${personalTermsGrant.res.status}`);
  r = await personalActor.req("POST", "/api/terms/accept", { json: { version: "v1", device: e2eDeviceId } });
  await discard(r);
  check("personal-code student accepts the current terms", is2xx(r.status), `status=${r.status}`);
  r = await personalActor.req("GET", "/api/terms");
  body = await readJson(r);
  check("personal-code student terms status confirms acceptance", r.status === 200 && body.accepted === true && body.version === "v1", `status=${r.status}`);
  const personalOpened = await openDocument(personalActor, docId, grantHeaders);
  check("personal-code student can open a document after accepting terms", personalOpened.ok && personalOpened.response.status === 200, `grantStatus=${personalOpened.grantStatus}`);
  if (personalOpened.ok) await discard(personalOpened.response);

  // Soft device allowance (30 days): 1-3 pass, 4-5 warn, 6 refused, reset restores.
  const deviceUserId = await fetchStudentId(councilActor, batchOneEmail);
  if (deviceUserId) knownStudentIds.add(deviceUserId);
  const preReset = deviceUserId
    ? await councilActor.req("POST", `/api/staff/students/${encodeURIComponent(deviceUserId)}/reset-devices`, { json: {} })
    : null;
  if (preReset) await discard(preReset);
  check("device allowance test starts from a clean reset (reset-devices)", Boolean(deviceUserId) && Boolean(preReset) && is2xx(preReset.status), `status=${preReset?.status ?? "none"}`);

  const loginWithDevice = async (n) => {
    const deviceId = `e2e-dev-${stamp}-d${n}-xxxxxxxx`;
    const sessionId = `e2e-sess-${stamp}-d${n}-xxxxxxxx`;
    const actor = new Actor(`batch-device-${n}`, 16);
    const attempt = await actor.signin(
      { email: batchOneEmail, secret: batchOneCode, full_name: "Batch One", client: { ...e2eClientInfo, device_id: deviceId, session_id: sessionId } },
      { "x-device-id": deviceId, "x-session-id": sessionId, "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1" },
    );
    return { ...attempt, deviceId };
  };
  const firstThree = [];
  for (const n of [1, 2, 3]) firstThree.push(await loginWithDevice(n));
  check("first three distinct devices sign in without a device_limit warning", firstThree.every((a) => a.res.status === 200 && a.data.warning !== "device_limit"), JSON.stringify(firstThree.map((a) => ({ status: a.res.status, warning: a.data.warning ?? null, devices_30d: a.data.devices_30d ?? null }))));
  const fourth = await loginWithDevice(4);
  check("4th distinct device warns with device_limit (devices_30d = 4)", fourth.res.status === 200 && fourth.data.warning === "device_limit" && Number(fourth.data.devices_30d) === 4, `status=${fourth.res.status} warning=${fourth.data.warning ?? "missing"} devices=${fourth.data.devices_30d ?? "missing"}`);
  const fifth = await loginWithDevice(5);
  check("5th distinct device still warns with device_limit (devices_30d = 5)", fifth.res.status === 200 && fifth.data.warning === "device_limit" && Number(fifth.data.devices_30d) === 5, `status=${fifth.res.status} warning=${fifth.data.warning ?? "missing"} devices=${fifth.data.devices_30d ?? "missing"}`);
  const sixth = await loginWithDevice(6);
  check("6th distinct device is refused with 403 device_limit", sixth.res.status === 403 && sixth.data.code === "device_limit" && typeof sixth.data.error === "string" && sixth.data.error.includes("too many devices"), `status=${sixth.res.status} code=${sixth.data.code ?? "missing"}`);

  const deviceViolations = deviceUserId
    ? await pollRows(() => fetchActivity(councilActor), (rows) => rows.some((row) => String(rowUserId(row)) === String(deviceUserId) && row.event === "violation" && detailOf(row).kind === "device_limit"))
    : [];
  check("device_limit sign-ins log violation activity (severity 1 then 2)", deviceViolations.some((row) => detailOf(row).kind === "device_limit" && Number(row.severity) === 1) && deviceViolations.some((row) => detailOf(row).kind === "device_limit" && Number(row.severity) === 2), "device_limit violation rows missing");

  r = deviceUserId ? await councilActor.req("POST", `/api/staff/students/${encodeURIComponent(deviceUserId)}/reset-devices`, { json: {} }) : null;
  body = r ? await readJson(r) : {};
  const deleted = deletedCount(body);
  const devicesAfterReset = deviceUserId ? await fetchDevices(councilActor, deviceUserId) : [];
  check("council reset-devices deletes the recorded devices", Boolean(r) && is2xx(r.status) && (deleted === null ? devicesAfterReset.length === 0 : deleted >= 5), `status=${r?.status ?? "none"} deleted=${deleted ?? "n/a"} remaining=${devicesAfterReset.length}`);
  const afterReset = await loginWithDevice(6);
  check("reset-devices restores access on the previously refused device", afterReset.res.status === 200 && afterReset.data.warning !== "device_limit", `status=${afterReset.res.status}`);

  // Velocity throttle: >15 distinct granted documents in 10 minutes -> 429.
  const velocityActor = new Actor("velocity", 18);
  const velocityLogin = await velocityActor.signin({ email: velocityEmail, secret: code, full_name: "Velocity Student" });
  check("velocity test student signs in with the legacy shared code", velocityLogin.res.status === 200 && velocityLogin.data.role === "student", `status=${velocityLogin.res.status}`);
  const velocityUserId = await fetchStudentId(councilActor, velocityEmail);
  if (velocityUserId) knownStudentIds.add(velocityUserId);
  r = await velocityActor.req("POST", "/api/terms/accept", { json: { version: "v1", device: e2eVelocityDeviceId } });
  await discard(r);
  check("velocity test student accepts the terms (grants require it)", is2xx(r.status), `status=${r.status}`);

  const velocityDocIds = [];
  for (let i = 1; i <= 18; i += 1) {
    const bytes = makePdf(`E2E Velocity Doc ${i}`, [`E2E velocity doc ${i}`]);
    const up = await uploadPdf(councilActor, bytes, { title: `E2E Velocity Doc ${i}`, semester: "LS1", track: "french", course: "E2E Course", kind: "past_exam", exam_type: "final", year: 2025 });
    if (typeof up.doc.id === "string") {
      createdDocIds.add(up.doc.id);
      velocityDocIds.push(up.doc.id);
    }
  }
  check("velocity setup created 18 distinct documents", velocityDocIds.length === 18, `${velocityDocIds.length}/18`);
  const velocityStatuses = [];
  const velocityBodies = [];
  for (const velocityDocId of velocityDocIds) {
    const grant = await requestGrant(velocityActor, velocityDocId, { "x-device-id": e2eVelocityDeviceId, "x-session-id": e2eVelocitySessionId });
    velocityStatuses.push(grant.res.status);
    velocityBodies.push(grant.genrantBody ?? grant.grantBody);
  }
  const throttledAt = velocityStatuses.findIndex((status, idx) => idx >= 15 && status === 429);
  check("velocity throttle after 15 distinct documents returns 429", velocityStatuses.slice(0, 15).every((status) => status === 200) && throttledAt >= 15 && velocityBodies[throttledAt]?.error === "You are opening documents very quickly. Wait a few minutes and try again.", `statuses=${velocityStatuses.join(",")}`);
  const velocityViolations = velocityUserId
    ? await pollRows(() => fetchActivity(councilActor), (rows) => rows.some((row) => String(rowUserId(row)) === String(velocityUserId) && row.event === "violation" && detailOf(row).kind === "velocity"))
    : [];
  check("velocity throttle logs a severity-2 violation with kind = velocity", velocityViolations.some((row) => detailOf(row).kind === "velocity" && Number(row.severity) === 2), "velocity violation row missing");

  // ---- v5.11: resend / regenerate codes, reset council passwords ----------
  // Personal-code resend: the old code dies at once, the new one signs in.
  r = await councilActor.req("POST", `/api/staff/students/${encodeURIComponent(personalUserId ?? "missing")}/resend-code`, { json: {}, csrf: false });
  body = await readJson(r);
  check("v5.11 CSRF: resend-code without X-Requested-With is refused (403)", r.status === 403, detailWithErr(`status=${r.status}`, body));

  r = await councilActor.req("POST", `/api/staff/students/${encodeURIComponent(personalUserId ?? "missing")}/resend-code`, { json: {} });
  body = await readJson(r);
  const v511Resent = extractCodeFields(body);
  const v511ResentCode = typeof body.code === "string" ? body.code : v511Resent.code;
  const v511ResentSameRow = !v511Resent.id || v511Resent.id === personalCodeId;
  check("v5.11 council resends a code to a student on a personal code", Boolean(personalUserId) && is2xx(r.status) && typeof v511ResentCode === "string" && v511ResentCode.length >= 10 && v511ResentCode !== personalCode && v511ResentSameRow, detailWithErr(`status=${r.status} sameRow=${v511ResentSameRow}`, body));

  const v511OldPersonalActor = new Actor("v511-personal-old", 40);
  const v511OldPersonal = await v511OldPersonalActor.signin({ email: personalEmail, secret: personalCode, full_name: "Personal Student" });
  check("v5.11 old personal code no longer signs in (generic 401)", v511OldPersonal.res.status === 401 && v511OldPersonal.data.error === GENERIC_SIGNIN_ERROR, detailWithErr(`status=${v511OldPersonal.res.status}`, v511OldPersonal.data));

  const v511NewPersonalActor = new Actor("v511-personal-new", 40);
  const v511NewPersonal = await v511NewPersonalActor.signin({ email: personalEmail, secret: v511ResentCode ?? "", full_name: "Personal Student" });
  check("v5.11 new personal code signs the student in", v511NewPersonal.res.status === 200 && v511NewPersonal.data.role === "student" && v511NewPersonalActor.hasSessionCookie(), detailWithErr(`status=${v511NewPersonal.res.status} role=${v511NewPersonal.data.role ?? "missing"}`, v511NewPersonal.data));

  // Shared group-code resend: the student moves to a personal code and the
  // group code still works for other students. The velocity student is used
  // here so the main student on the shared code (deactivation checks below)
  // is not disturbed.
  r = await councilActor.req("POST", `/api/staff/students/${encodeURIComponent(velocityUserId ?? "missing")}/resend-code`, { json: {} });
  body = await readJson(r);
  const v511SharedResent = extractCodeFields(body);
  const v511SharedResentCode = typeof body.code === "string" ? body.code : v511SharedResent.code;
  if (typeof v511SharedResent.id === "string") createdCodeIds.add(v511SharedResent.id);
  check("v5.11 council resends a code to a student on the shared group code", Boolean(velocityUserId) && is2xx(r.status) && typeof v511SharedResentCode === "string" && v511SharedResentCode.length >= 10, detailWithErr(`status=${r.status}`, body));

  const v511SharedStillEmail = `sharedstill.${stamp}@example.test`;
  const v511SharedStillActor = new Actor("v511-shared-still", 41);
  const v511SharedStill = await v511SharedStillActor.signin({ email: v511SharedStillEmail, secret: code, full_name: "Shared Still Student" });
  check("v5.11 group code still works for other students after a resend", v511SharedStill.res.status === 200 && v511SharedStill.data.role === "student", detailWithErr(`status=${v511SharedStill.res.status} role=${v511SharedStill.data.role ?? "missing"}`, v511SharedStill.data));
  const v511SharedStillId = await fetchStudentId(councilActor, v511SharedStillEmail);
  if (v511SharedStillId) knownStudentIds.add(v511SharedStillId);

  const v511VelocityOldActor = new Actor("v511-velocity-old", 41);
  const v511VelocityOld = await v511VelocityOldActor.signin({ email: velocityEmail, secret: code, full_name: "Velocity Student" });
  check("v5.11 former group-code student can no longer sign in with the group code", v511VelocityOld.res.status === 401 && v511VelocityOld.data.error === GENERIC_SIGNIN_ERROR, detailWithErr(`status=${v511VelocityOld.res.status}`, v511VelocityOld.data));

  const v511VelocityNewActor = new Actor("v511-velocity-new", 41);
  const v511VelocityNew = await v511VelocityNewActor.signin({ email: velocityEmail, secret: v511SharedResentCode ?? "", full_name: "Velocity Student" });
  check("v5.11 resent personal code signs the former group-code student in", v511VelocityNew.res.status === 200 && v511VelocityNew.data.role === "student" && v511VelocityNewActor.hasSessionCookie(), detailWithErr(`status=${v511VelocityNew.res.status} role=${v511VelocityNew.data.role ?? "missing"}`, v511VelocityNew.data));

  // Revoked students cannot be resent a code.
  r = await councilActor.req("POST", `/api/staff/students/${encodeURIComponent(maxFirstId ?? "missing")}/status`, { json: { status: "revoked" } });
  body = await readJson(r);
  const v511RevokeSetupStatus = r.status;
  r = await councilActor.req("POST", `/api/staff/students/${encodeURIComponent(maxFirstId ?? "missing")}/resend-code`, { json: {} });
  body = await readJson(r);
  check("v5.11 resend to a revoked student is refused with 409", is2xx(v511RevokeSetupStatus) && r.status === 409 && body.error === "Restore this student first.", detailWithErr(`revokeStatus=${v511RevokeSetupStatus} status=${r.status}`, body));
  r = await councilActor.req("POST", `/api/staff/students/${encodeURIComponent(maxFirstId ?? "missing")}/status`, { json: { status: "active" } });
  await discard(r);

  // Regenerate: an unredeemed personal code rotates; a group code is refused.
  const v511BatchTwo = batchCreated.find((item) => (item.bound_email ?? item.email) === batchTwoEmail) ?? batchCreated[1] ?? null;
  const v511BatchTwoId = typeof v511BatchTwo?.id === "string" ? v511BatchTwo.id : null;
  const v511BatchTwoOldCode = typeof v511BatchTwo?.code === "string" ? v511BatchTwo.code : "";
  r = await councilActor.req("POST", `/api/staff/codes/${encodeURIComponent(v511BatchTwoId ?? "missing")}/regenerate`, { json: {}, csrf: false });
  body = await readJson(r);
  check("v5.11 CSRF: regenerate without X-Requested-With is refused (403)", r.status === 403, detailWithErr(`status=${r.status}`, body));

  r = await councilActor.req("POST", `/api/staff/codes/${encodeURIComponent(v511BatchTwoId ?? "missing")}/regenerate`, { json: {} });
  body = await readJson(r);
  const v511Regenerated = extractCodeFields(body);
  const v511RegeneratedCode = typeof body.code === "string" ? body.code : v511Regenerated.code;
  const v511RegeneratedSameRow = !v511Regenerated.id || !v511BatchTwoId || v511Regenerated.id === v511BatchTwoId;
  check("v5.11 regenerate on an unredeemed personal code works", Boolean(v511BatchTwoId) && is2xx(r.status) && typeof v511RegeneratedCode === "string" && v511RegeneratedCode.length >= 10 && (!v511BatchTwoOldCode || v511RegeneratedCode !== v511BatchTwoOldCode) && v511RegeneratedSameRow, detailWithErr(`status=${r.status} sameRow=${v511RegeneratedSameRow}`, body));

  const v511BatchOldActor = new Actor("v511-batch-old", 42);
  const v511BatchOld = await v511BatchOldActor.signin({ email: batchTwoEmail, secret: v511BatchTwoOldCode, full_name: "Batch Two" });
  check("v5.11 old unredeemed code no longer signs in (generic 401)", v511BatchOld.res.status === 401 && v511BatchOld.data.error === GENERIC_SIGNIN_ERROR, detailWithErr(`status=${v511BatchOld.res.status}`, v511BatchOld.data));

  const v511BatchNewActor = new Actor("v511-batch-new", 42);
  const v511BatchNew = await v511BatchNewActor.signin({ email: batchTwoEmail, secret: v511RegeneratedCode ?? "", full_name: "Batch Two" });
  check("v5.11 regenerated code signs its student in", v511BatchNew.res.status === 200 && v511BatchNew.data.role === "student" && v511BatchNewActor.hasSessionCookie(), detailWithErr(`status=${v511BatchNew.res.status} role=${v511BatchNew.data.role ?? "missing"}`, v511BatchNew.data));
  const v511BatchTwoUserId = await fetchStudentId(councilActor, batchTwoEmail);
  if (v511BatchTwoUserId) knownStudentIds.add(v511BatchTwoUserId);

  r = await councilActor.req("POST", `/api/staff/codes/${encodeURIComponent(codeId ?? "missing")}/regenerate`, { json: {} });
  body = await readJson(r);
  check("v5.11 regenerate on a group code is refused with 409", r.status === 409 && body.error === "Group codes cannot be regenerated. Create a personal code instead.", detailWithErr(`status=${r.status}`, body));

  // Owner-only council password reset, on a dedicated throwaway member so the
  // main council session used by the checks below is not disturbed.
  const v511ResetEmail = `resetcouncil.${stamp}@example.test`;
  const v511ResetInitialPassword = `Reset-initial-${stamp}-Ab3!`;
  r = await ownerActor.req("POST", "/api/owner/council", { json: { email: v511ResetEmail, password: v511ResetInitialPassword } });
  body = await readJson(r);
  const v511ResetUserIdFromCreate = extractUserId(body);
  check("v5.11 setup: owner creates the council member used for the password reset", is2xx(r.status) && typeof v511ResetUserIdFromCreate === "string", detailWithErr(`status=${r.status}`, body));
  let v511ResetUserId = v511ResetUserIdFromCreate;
  if (!v511ResetUserId) {
    const v511ResetList = await fetchCouncil(ownerActor);
    const v511ResetRow = v511ResetList.rows.find((m) => m.email === v511ResetEmail);
    if (v511ResetRow) v511ResetUserId = rowUserId(v511ResetRow);
  }

  const v511ResetActor = new Actor("v511-reset-member", 43);
  const v511ResetLogin = await v511ResetActor.signin({ email: v511ResetEmail, secret: v511ResetInitialPassword });
  check("v5.11 setup: reset member can sign in before the reset", v511ResetLogin.res.status === 200 && v511ResetLogin.data.role === "council" && v511ResetActor.hasSessionCookie(), detailWithErr(`status=${v511ResetLogin.res.status} role=${v511ResetLogin.data.role ?? "missing"}`, v511ResetLogin.data));

  r = await ownerActor.req("POST", `/api/owner/council/${encodeURIComponent(v511ResetUserId ?? "missing")}/reset-password`, { json: {}, csrf: false });
  body = await readJson(r);
  check("v5.11 CSRF: reset-password without X-Requested-With is refused (403)", r.status === 403, detailWithErr(`status=${r.status}`, body));

  r = await councilActor.req("POST", `/api/owner/council/${encodeURIComponent(v511ResetUserId ?? "missing")}/reset-password`, { json: {} });
  body = await readJson(r);
  check("v5.11 council calling reset-password gets 403", r.status === 403, detailWithErr(`status=${r.status}`, body));

  r = await ownerActor.req("POST", `/api/owner/council/${encodeURIComponent(ownerUserId ?? "missing")}/reset-password`, { json: {} });
  body = await readJson(r);
  check("v5.11 reset-password on the owner id is 404 (the owner is never modifiable here)", Boolean(ownerUserId) && r.status === 404, detailWithErr(`status=${r.status} ownerKnown=${Boolean(ownerUserId)}`, body));

  r = await ownerActor.req("POST", `/api/owner/council/${encodeURIComponent(v511ResetUserId ?? "missing")}/reset-password`, { json: {} });
  body = await readJson(r);
  const v511NewPassword = typeof body.password === "string" ? body.password : "";
  const v511ResetEmailOk = typeof body.email !== "string" || body.email === v511ResetEmail;
  check("v5.11 owner resets a council member password and receives it once", Boolean(v511ResetUserId) && is2xx(r.status) && v511NewPassword.length >= 12 && v511NewPassword !== v511ResetInitialPassword && v511ResetEmailOk, detailWithErr(`status=${r.status} hasPassword=${v511NewPassword.length > 0}`, body));

  const v511ResetMeAfter = await v511ResetActor.me();
  check("v5.11 reset revokes all sessions of the council member", v511ResetLogin.res.status === 200 && v511ResetMeAfter.res.status === 401, detailWithErr(`meStatus=${v511ResetMeAfter.res.status}`, v511ResetMeAfter.data));

  const v511ResetOldActor = new Actor("v511-reset-old", 44);
  const v511ResetOld = await v511ResetOldActor.signin({ email: v511ResetEmail, secret: v511ResetInitialPassword });
  check("v5.11 old council password no longer signs in (generic 401)", v511ResetOld.res.status === 401 && v511ResetOld.data.error === GENERIC_SIGNIN_ERROR, detailWithErr(`status=${v511ResetOld.res.status}`, v511ResetOld.data));

  const v511ResetNewActor = new Actor("v511-reset-new", 45);
  const v511ResetNew = await v511ResetNewActor.signin({ email: v511ResetEmail, secret: v511NewPassword });
  check("v5.11 new council password signs in as council", v511ResetNew.res.status === 200 && v511ResetNew.data.role === "council" && v511ResetNewActor.hasSessionCookie(), detailWithErr(`status=${v511ResetNew.res.status} role=${v511ResetNew.data.role ?? "missing"}`, v511ResetNew.data));

  if (v511ResetUserId) {
    r = await ownerActor.req("DELETE", `/api/owner/council/${encodeURIComponent(v511ResetUserId)}`);
    await discard(r);
  }

  // ---- deactivating the code ends access, including live sessions ----------
  r = await councilActor.req("POST", `/api/staff/codes/${encodeURIComponent(codeId ?? "missing")}/active`, { json: { active: false } });
  await discard(r);
  check("council deactivates the access code", is2xx(r.status), `status=${r.status}`);
  const deactivatedMe = await studentActor.me();
  check("deactivated code: the existing session is revoked immediately (/api/me 401)", deactivatedMe.res.status === 401, `status=${deactivatedMe.res.status}`);
  const deactivatedGrant = await requestGrant(studentActor, docId, grantHeaders);
  check("deactivated code: document grant is refused for an existing student session", deactivatedGrant.res.status === 401 || deactivatedGrant.res.status === 403, `status=${deactivatedGrant.res.status}`);
  r = await studentActor.req("GET", "/api/documents?limit=100");
  body = await readJson(r);
  check("deactivated code: student sees no documents", r.status === 401 || r.status === 403 || (r.status === 200 && asArray(body, ["documents"]).length === 0), `status=${r.status}`);
  const deactivatedLoginActor = new Actor("student-deactivated", 12);
  const deactivatedLogin = await deactivatedLoginActor.signin({ email: studentEmail, secret: code, full_name: "Test Student" });
  check("deactivated code: login is refused with the generic 401", deactivatedLogin.res.status === 401 && deactivatedLogin.data.error === GENERIC_SIGNIN_ERROR, `status=${deactivatedLogin.res.status}`);
  r = await councilActor.req("POST", `/api/staff/codes/${encodeURIComponent(codeId ?? "missing")}/active`, { json: { active: true } });
  await discard(r);
  const reactivatedOpened = await openDocument(studentActor, docId, grantHeaders);
  check("reactivated code: access returns (grant + consume succeeds)", reactivatedOpened.ok && reactivatedOpened.response.status === 200, `grantStatus=${reactivatedOpened.grantStatus}`);
  if (reactivatedOpened.ok) await discard(reactivatedOpened.response);

  // ---- revoking a student ends the live session too -------------------------
  r = studentUserId ? await councilActor.req("POST", `/api/staff/students/${encodeURIComponent(studentUserId)}/status`, { json: { status: "revoked" } }) : null;
  if (r) await discard(r);
  check("council revokes the student", Boolean(r) && is2xx(r.status), `status=${r?.status ?? "none"}`);
  const revokedMe = await studentActor.me();
  check("revoked student: the existing session is revoked immediately (/api/me 401)", revokedMe.res.status === 401, `status=${revokedMe.res.status}`);
  const revokedGrant = await requestGrant(studentActor, docId, grantHeaders);
  check("revoked student is refused a document grant", revokedGrant.res.status === 401 || revokedGrant.res.status === 403, `status=${revokedGrant.res.status}`);
  const revokedLoginActor = new Actor("student-revoked", 12);
  const revokedLogin = await revokedLoginActor.signin({ email: studentEmail, secret: code, full_name: "Test Student" });
  check("revoked student cannot sign in again", revokedLogin.res.status === 401 || revokedLogin.res.status === 403, `status=${revokedLogin.res.status}`);
  r = studentUserId ? await councilActor.req("POST", `/api/staff/students/${encodeURIComponent(studentUserId)}/status`, { json: { status: "active" } }) : null;
  if (r) await discard(r);
  check("council restores the student to active", Boolean(r) && is2xx(r.status), `status=${r?.status ?? "none"}`);

  // ---- council deletes the document -----------------------------------------
  r = await councilActor.req("DELETE", `/api/staff/documents/${encodeURIComponent(docId)}`);
  await discard(r);
  const afterDeleteRes = await councilActor.req("GET", "/api/documents?limit=100");
  const afterDeleteBody = await readJson(afterDeleteRes);
  const afterDeleteRows = asArray(afterDeleteBody, ["documents"]);
  check("council deletes the file and the row", is2xx(r.status) && afterDeleteRes.status === 200 && !afterDeleteRows.some((d) => d.id === docId), `status=${r.status}`);

  // ---- sign-in rate limit (last: it intentionally exhausts the budget) -----
  const rateActor = new Actor("rate-limit", 30);
  const rateStatuses = [];
  let rateError = "";
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const attemptResult = await rateActor.signin({ email: rateEmail, secret: "wrong-code-rate-limit", full_name: "Rate Limit" });
    rateStatuses.push(attemptResult.res.status);
    if (typeof attemptResult.data.error === "string") rateError = attemptResult.data.error;
    if (attemptResult.res.status === 429) break;
  }
  check("sign-in rate limit returns 429 after repeated failures for one email", rateStatuses.includes(429) && rateError.length > 0, `statuses=${rateStatuses.join(",")}`);
} catch (error) {
  fail += 1;
  const message = error instanceof Error ? error.message : String(error);
  console.log(`FAIL  harness aborted  -> ${message}`);
} finally {
  await cleanup();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
