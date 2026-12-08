// End-to-end test of the student portal backend against a LOCAL Supabase stack.
//
//   npx supabase start -x studio,imgproxy,vector,logflare,supavisor,mailpit
//   npx supabase functions serve --env-file supabase/.env.local   (separate terminal)
//   node scripts/e2e-local.mjs
//
// Reads API_URL / ANON_KEY / SERVICE_ROLE_KEY from `supabase status -o env`.
// Never point this at a real project: it creates and deletes users.
//
// Run it against a fresh local stack. The per-IP login rate limit (30/hour in
// `student-login`) is shared across runs on the same stack, so repeated runs
// within an hour can legitimately start returning 429 instead of 401.
// Run the functions WITHOUT `TURNSTILE_SECRET` set for this script: the
// optional bot check is off locally, and this script does not mint Turnstile
// tokens. `ACCESS_CODE_PEPPER` must be present in the functions env file
// (supabase/.env.local) or personal-code creation/lookup cannot work.
//
// Coverage, mapped to the product checklist: one sign-in for everyone with
// role-based redirect data (`role` in the response); students see documents
// of every kind that backs the Previous exams / Mock exams / Student council
// summaries sections; students cannot download (no direct bucket access, no
// signed URLs, stamped bytes only, `Cache-Control: no-store`, no attachment
// disposition) and every stamped PDF names the viewer; council uploads and
// deletes files and manages access codes and students; the overview
// (`portal_stats`) reports student counts, per-kind document counts and
// logins, without revealing the hidden owner to council callers; council
// management (`list_council` / `remove_council`) is owner-only.
// v3 checks: a login carrying device facts records a user_devices row and a
// login activity event; a wrong code leaves a login_failed event; track
// accepts authenticated page/violation/client_error events and rejects an
// anonymous violation; students cannot read activity/devices or call the
// abuse/error aggregates while council can; seeded violations surface via
// abuse_flags; the documents audit trigger writes staff_action rows; and
// owner activity/device rows (including an owner-email login_failed row)
// stay hidden from council while the owner still sees their own.
// v4 checks: documents move through the two-step grant API
// (`action:"grant"` then a single consume with `grant_id`); a student
// without accepted terms gets `terms_required` and succeeds after
// `accept_terms`; a grant cannot be reused, used by another user, or used
// for another document; every consume returns a distinct `X-View-Code`
// that also appears in the stamped PDF text; a personal code works for its
// bound email and not another; a second student cannot use a
// `max_students=1` code already bound to someone else while the legacy
// shared code still works; batch creation returns per-item results; the
// 4th/5th device warns with `device_limit`, the 6th is refused, and
// `reset_user_devices` restores access; grants for more than 15 distinct
// documents in 10 minutes are velocity-throttled with 429; and council can
// create personal/batch codes but still cannot create council accounts.
import { execSync } from "node:child_process";
import { inflateSync } from "node:zlib";
import { createClient } from "@supabase/supabase-js";
import { PDFDocument } from "pdf-lib";

const env = Object.fromEntries(
  execSync("npx supabase status -o env", { encoding: "utf8" })
    .split(/\r?\n/)
    .map((l) => l.match(/^([A-Z_]+)="?(.*?)"?$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2]]),
);
const URL = env.API_URL;
const ANON = env.ANON_KEY;
const SERVICE = env.SERVICE_ROLE_KEY;
if (!URL || !ANON || !SERVICE) throw new Error("Could not read local Supabase keys");
let apiUrl;
try {
  apiUrl = new globalThis.URL(URL);
} catch {
  throw new Error("Refusing to run: API_URL is not a valid URL");
}
if (!["127.0.0.1", "localhost", "::1"].includes(apiUrl.hostname)) {
  throw new Error("Refusing to run against a non-local URL: " + URL);
}

const admin = createClient(URL, SERVICE, { auth: { persistSession: false } });
// Local stack only (guarded above): clear the rate-limit table so repeated runs start clean.
await admin.from("login_attempts").delete().gt("id", 0);
const fn = (name, body, token, extra = {}) =>
  fetch(`${URL}/functions/v1/${name}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      apikey: ANON,
      Authorization: `Bearer ${token ?? ANON}`,
      ...extra,
    },
    body: JSON.stringify(body),
  });

let pass = 0;
let fail = 0;
const results = [];
function check(name, ok, detail = "") {
  (ok ? pass++ : fail++);
  results.push(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + detail}`);
  console.log(results[results.length - 1]);
}

function requireSession(data, error, label) {
  if (error || !data?.session) {
    throw new Error(`${label} failed: ${error?.message ?? "no session returned"}`);
  }
  return data.session;
}

// Best-effort text extraction from a stamped PDF: the raw bytes plus every
// content stream, inflated where a stream is FlateDecode-compressed. Used to
// prove the per-page stamp (footer + tiled watermark) is really in the file
// the student receives, not just in the metadata.
async function extractPdfText(bytes) {
  // Real text extraction (pdf.js) so we test what a reader sees, whatever the PDF's own encoding.
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true, disableFontFace: true, verbosity: 0 }).promise;
  let text = "";
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const content = await page.getTextContent();
    text += content.items.map((it) => ("str" in it ? it.str : "")).join(" ") + "\n";
  }
  return text;
}

// Everything created by this run, deleted in `cleanup` (documents first:
// they reference the council user; then storage objects; then auth users,
// which cascade to students/login_events; then the access codes).
const createdUserIds = new Set();
const createdDocIds = new Set();
const createdPaths = new Set();
const createdAccessCodeIds = new Set();
let createdCodeId = null;

async function cleanup() {
  try {
    if (createdDocIds.size > 0) {
      await admin.from("documents").delete().in("id", [...createdDocIds]);
    }
  } catch { /* best effort: the stack is local and disposable */ }
  try {
    if (createdPaths.size > 0) {
      await admin.storage.from("library").remove([...createdPaths]);
    }
  } catch { /* best effort */ }
  for (const userId of createdUserIds) {
    try {
      await admin.auth.admin.deleteUser(userId);
    } catch { /* best effort */ }
  }
  const codeIdsToDelete = new Set(createdAccessCodeIds);
  if (createdCodeId) codeIdsToDelete.add(createdCodeId);
  for (const codeIdToDelete of codeIdsToDelete) {
    try {
      await admin.from("access_codes").delete().eq("id", codeIdToDelete);
    } catch { /* best effort */ }
  }
}

const stamp = Date.now();
const ownerEmail = `owner.${stamp}@example.test`;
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
const ownerPass = "Owner-pass-" + stamp + "-xY9!";
const councilPass = "Council-pass-" + stamp + "-zQ7!";
// v3 device facts for the device-recording checks: ids must match
// ^[A-Za-z0-9_-]{16,64}$ (the server-side contract for device/session ids).
const e2eDeviceId = `e2e-device-${stamp}`;
const e2eSessionId = `e2e-session-${stamp}`;
const e2eOwnerDeviceId = `e2e-owner-device-${stamp}`;
const e2eOwnerSessionId = `e2e-owner-session-${stamp}`;
const e2eVelocityDeviceId = `e2e-velocity-device-${stamp}`;
const e2eVelocitySessionId = `e2e-velocity-session-${stamp}`;
const e2eClientInfo = { screen: "390x844", language: "en-GB", timezone: "Europe/Berlin", platform: "iPhone" };

try {
  // ---- bootstrap the owner (what the runbook does by hand) -------------------
  const { data: ownerUser, error: ownerErr } = await admin.auth.admin.createUser({
    email: ownerEmail, password: ownerPass, email_confirm: true,
  });
  if (ownerErr) throw ownerErr;
  createdUserIds.add(ownerUser.user.id);
  const { error: ownerRoleErr } = await admin.from("user_roles").insert({ user_id: ownerUser.user.id, role: "owner" });
  if (ownerRoleErr) throw ownerRoleErr;

  const ownerClient = createClient(URL, ANON, { auth: { persistSession: false } });
  const { data: ownerSession, error: ownerLoginErr } = await ownerClient.auth.signInWithPassword({ email: ownerEmail, password: ownerPass });
  const ownerSess = requireSession(ownerSession, ownerLoginErr, "owner sign-in");
  check("owner can sign in with email + password", !!ownerSess, ownerLoginErr?.message);
  const ownerToken = ownerSess.access_token;

  // ---- owner creates a council account; council signs in --------------------
  let r = await fn("staff-admin", { action: "create_council", email: councilEmail, password: councilPass }, ownerToken);
  const createCouncilBody = await r.json().catch(() => ({}));
  check("owner creates a council account", r.status === 200, `${r.status} ${JSON.stringify(createCouncilBody).slice(0, 120)}`);
  const councilClient = createClient(URL, ANON, { auth: { persistSession: false } });
  const { data: councilSession, error: councilLoginErr } = await councilClient.auth.signInWithPassword({ email: councilEmail, password: councilPass });
  const councilSess = requireSession(councilSession, councilLoginErr, "council sign-in");
  check("council can sign in", !!councilSess, councilLoginErr?.message);
  const councilToken = councilSess.access_token;
  const councilUserId = councilSess.user.id;
  createdUserIds.add(councilUserId);

  r = await fn("staff-admin", { action: "create_council", email: `x.${stamp}@example.test`, password: "Another-long-pass-123!" }, councilToken);
  check("council CANNOT create council accounts (owner only)", r.status === 403, `status ${r.status}`);

  // ---- unified sign-in: staff use the same form, redirected by role ------------
  r = await fn("student-login", { email: councilEmail, secret: councilPass });
  const uni = await r.json().catch(() => ({}));
  check("unified sign-in: council email + password returns role council", r.status === 200 && uni.role === "council", `${r.status} ${JSON.stringify(uni).slice(0, 120)}`);
  r = await fn("student-login", { email: councilEmail, secret: "wrong-password-123" });
  const wrongStaffBody = await r.json().catch(() => ({}));
  check("unified sign-in: wrong staff password is the generic 401", r.status === 401 && wrongStaffBody.error === "Invalid name, email or access code", `${r.status} ${JSON.stringify(wrongStaffBody).slice(0, 120)}`);
  r = await fn("student-login", { email: ownerEmail, secret: ownerPass });
  const uniOwner = await r.json().catch(() => ({}));
  check("unified sign-in: owner email + password returns role owner", r.status === 200 && uniOwner.role === "owner", `${r.status}`);
  const stats = await councilClient.rpc("portal_stats");
  check("council can read portal_stats (counts + recent sign-ins)", !stats.error && typeof stats.data?.students_total === "number" && Array.isArray(stats.data?.recent_logins), JSON.stringify(stats.error ?? stats.data).slice(0, 200));

  // ---- council management is owner-only, and the owner is not listed -----------
  r = await fn("staff-admin", { action: "list_council" }, ownerToken);
  const councilListBody = await r.json().catch(() => ({}));
  check(
    "owner lists council accounts (owner not among them)",
    r.status === 200 && Array.isArray(councilListBody.council) &&
      councilListBody.council.some((m) => m.email === councilEmail) &&
      !councilListBody.council.some((m) => m.email === ownerEmail),
    `${r.status} ${JSON.stringify(councilListBody).slice(0, 200)}`,
  );
  r = await fn("staff-admin", { action: "list_council" }, councilToken);
  const councilViewBody = await r.json().catch(() => ({}));
  check(
    "council can list council accounts read-only (owner never listed)",
    r.status === 200 && Array.isArray(councilViewBody.council) && !councilViewBody.council.some((m) => m.email === ownerEmail),
    `status ${r.status}`,
  );

  r = await fn("staff-admin", { action: "create_council", email: throwawayCouncilEmail, password: "Throwaway-pass-123!" }, ownerToken);
  const throwawayBody = await r.json().catch(() => ({}));
  check("owner creates a second (throwaway) council account", r.status === 200 && typeof throwawayBody.user_id === "string", `${r.status} ${JSON.stringify(throwawayBody).slice(0, 120)}`);
  if (typeof throwawayBody.user_id === "string") createdUserIds.add(throwawayBody.user_id);
  r = await fn("staff-admin", { action: "remove_council", user_id: throwawayBody.user_id }, councilToken);
  check("council CANNOT remove council accounts (owner only)", r.status === 403, `status ${r.status}`);
  r = await fn("staff-admin", { action: "remove_council", user_id: throwawayBody.user_id }, ownerToken);
  check("owner removes a council account", r.status === 200, `status ${r.status}`);
  r = await fn("staff-admin", { action: "list_council" }, ownerToken);
  const afterRemoveBody = await r.json().catch(() => ({}));
  check(
    "removed council account disappears from the owner list",
    r.status === 200 && Array.isArray(afterRemoveBody.council) &&
      !afterRemoveBody.council.some((m) => m.email === throwawayCouncilEmail),
    `${r.status} ${JSON.stringify(afterRemoveBody).slice(0, 200)}`,
  );

  // ---- council creates a (legacy shared) access code ---------------------------
  // No email and no max_students: this is the shared group code (bcrypt
  // hash, max_students = null). Personal codes are created in the v4
  // section below and must not replace this legacy path in the checks.
  r = await fn("staff-admin", { action: "create_access_code", label: "e2e code" }, councilToken);
  const codeBody = await r.json().catch(() => ({}));
  check("council creates an access code and receives the plain code once", r.status === 200 && typeof codeBody.code === "string" && codeBody.code.length >= 10, JSON.stringify(codeBody));
  const code = codeBody.code;
  const codeId = codeBody.id;
  if (typeof codeId === "string") {
    createdCodeId = codeId;
    createdAccessCodeIds.add(codeId);
  }
  const { data: codesView } = await councilClient.from("access_codes_public").select("*");
  check(
    "code list contains the new code and never exposes the hash or plain code",
    Array.isArray(codesView) && codesView.length >= 1 &&
      codesView.some((row) => row.id === codeId) &&
      !JSON.stringify(codesView).includes(code) &&
      codesView.every((row) => !("code_hash" in row) && !("code_lookup" in row)),
    JSON.stringify(codesView).slice(0, 200),
  );
  const { error: hashErr } = await councilClient.from("access_codes").select("code_hash");
  check("council cannot read access_codes.code_hash directly", !!hashErr, "select succeeded");

  // ---- a non-staff email without a full name gets the same generic 401 ---------
  r = await fn("student-login", { email: missingNameEmail, secret: code });
  const missingNameBody = await r.json().catch(() => ({}));
  check("student sign-in without a full name is the generic 401 (no enumeration)", r.status === 401 && missingNameBody.error === "Invalid name, email or access code", `${r.status} ${JSON.stringify(missingNameBody).slice(0, 120)}`);

  // ---- council uploads a PDF and registers it --------------------------------
  const pdf = await PDFDocument.create();
  for (let i = 1; i <= 3; i++) pdf.addPage([595, 842]).drawText(`E2E sample page ${i}`, { x: 60, y: 760, size: 24 });
  const pdfBytes = await pdf.save();
  const path = `LS1/french/${crypto.randomUUID()}.pdf`;
  createdPaths.add(path);
  const up = await councilClient.storage.from("library").upload(path, pdfBytes, { contentType: "application/pdf" });
  check("council uploads a PDF to the library bucket", !up.error, up.error?.message);
  const ins = await councilClient.from("documents").insert({
    title: "E2E Past Exam 2025", semester: "LS1", track: "french", course: "E2E Course", kind: "past_exam",
    exam_type: "final", year: 2025, storage_path: path, file_size: pdfBytes.length, uploaded_by: councilUserId,
  }).select().single();
  check("council registers the document row", !ins.error, ins.error?.message);
  const docId = ins.data?.id;
  if (docId) createdDocIds.add(docId);

  // One document of every other kind, so each library section (Previous exams /
  // Mock exams / Student council summaries = guide + notes + other) has data
  // and `portal_stats.documents_by_kind` has something to count.
  const extraDocs = [];
  for (const spec of [
    { title: "E2E Mock Exam 2025", kind: "mock_exam", exam_type: "midterm", year: 2025 },
    { title: "E2E Council Guide", kind: "guide", exam_type: null, year: 2024 },
    { title: "E2E Council Notes", kind: "notes", exam_type: null, year: null },
    { title: "E2E Council Other", kind: "other", exam_type: null, year: null },
  ]) {
    const extraPdf = await PDFDocument.create();
    extraPdf.addPage([595, 842]).drawText(`E2E ${spec.kind} page`, { x: 60, y: 760, size: 24 });
    const extraBytes = await extraPdf.save();
    const extraPath = `LS1/french/${crypto.randomUUID()}.pdf`;
    createdPaths.add(extraPath);
    const extraUp = await councilClient.storage.from("library").upload(extraPath, extraBytes, { contentType: "application/pdf" });
    const extraIns = extraUp.error
      ? { error: extraUp.error, data: null }
      : await councilClient.from("documents").insert({
          title: spec.title, semester: "LS1", track: "french", course: "E2E Course", kind: spec.kind,
          exam_type: spec.exam_type, year: spec.year, storage_path: extraPath, file_size: extraBytes.length, uploaded_by: councilUserId,
        }).select().single();
    check(`council uploads a ${spec.kind} document`, !extraIns.error && !!extraIns.data?.id, extraIns.error?.message);
    if (extraIns.data?.id) {
      createdDocIds.add(extraIns.data.id);
      extraDocs.push({ id: extraIns.data.id, kind: spec.kind });
    }
  }

  // ---- student login (negative cases first) ----------------------------------
  r = await fn("student-login", { full_name: "Test Student", email: studentEmail, access_code: "WRONG-CODE-0000" });
  check("wrong access code is rejected with 401", r.status === 401, `status ${r.status}`);
  r = await fn("student-login", { full_name: "Test Student", email: councilEmail, access_code: code });
  check("a staff email cannot be used to sign in as student (no takeover)", r.status === 401, `status ${r.status}`);

  // The one sign-in form sends { email, secret, full_name } for everyone: a
  // student secret is the shared access code, and the role in the response is
  // what routes the browser to /library (student) or /council (staff).
  r = await fn("student-login", { email: studentEmail, secret: code, full_name: "Test Student" });
  const uniStudentLogin = await r.json().catch(() => ({}));
  check(
    "unified sign-in: student email + access code as secret returns role student",
    r.status === 200 && uniStudentLogin.role === "student" && !!uniStudentLogin.access_token &&
      !!uniStudentLogin.refresh_token && typeof uniStudentLogin.expires_in === "number" &&
      uniStudentLogin.user?.email === studentEmail && uniStudentLogin.user?.full_name === "Test Student",
    `${r.status} ${JSON.stringify(uniStudentLogin).slice(0, 200)}`,
  );
  if (uniStudentLogin.user?.id) createdUserIds.add(uniStudentLogin.user.id);

  // The legacy { access_code } alias keeps working for older clients. This
  // code was created with no email/max_students, so it is also the proof
  // that the legacy shared group code still works beside personal codes.
  r = await fn("student-login", { full_name: "Test Student", email: studentEmail, access_code: code });
  const login = await r.json().catch(() => ({}));
  check("legacy shared code still works (access_code alias signs a student in)", r.status === 200 && !!login.access_token && !!login.refresh_token && login.role === "student", `${r.status} ${JSON.stringify(login).slice(0, 200)}`);
  if (!login.access_token || !login.refresh_token) {
    throw new Error("student-login did not return session tokens; cannot continue the student checks");
  }
  if (login.user?.id) createdUserIds.add(login.user.id);
  const studentToken = login.access_token;
  check("student sign-in reports role student", login.role === "student", String(login.role));
  r = await fn("student-login", { full_name: "Somebody Else", email: studentEmail, access_code: code });
  check("same email with a different name is rejected", r.status === 401, `status ${r.status}`);

  const studentClient = createClient(URL, ANON, { auth: { persistSession: false } });
  await studentClient.auth.setSession({ access_token: login.access_token, refresh_token: login.refresh_token });

  // ---- what a student can and cannot do --------------------------------------
  const list = await studentClient.from("documents").select("id,kind");
  const expectedIds = [docId, ...extraDocs.map((d) => d.id)].filter(Boolean);
  check(
    "student can list documents of every section kind",
    !list.error && expectedIds.every((id) => (list.data ?? []).some((d) => d.id === id)),
    list.error?.message ?? JSON.stringify(list.data).slice(0, 200),
  );
  const del = await studentClient.from("documents").delete().eq("id", docId).select();
  check("student CANNOT delete documents", !!del.error || (del.data ?? []).length === 0);
  const insBad = await studentClient.from("documents").insert({ title: "x", semester: "LS1", track: "french", course: "c", kind: "other", storage_path: "x/" + stamp, uploaded_by: login.user?.id });
  check("student CANNOT insert documents", !!insBad.error);
  const direct = await studentClient.storage.from("library").download(path);
  check("student CANNOT read the storage bucket directly", !!direct.error, "download succeeded");
  const signed = await studentClient.storage.from("library").createSignedUrl(path, 60);
  check("student CANNOT mint a signed URL for the bucket", !!signed.error || !signed.data?.signedUrl, signed.data?.signedUrl ?? signed.error?.message);
  const studentPath = `LS1/french/student-${stamp}.pdf`;
  createdPaths.add(studentPath);
  const stuUp = await studentClient.storage.from("library").upload(studentPath, pdfBytes, { contentType: "application/pdf" });
  check("student CANNOT upload to the bucket", !!stuUp.error, "upload succeeded");
  const rpc1 = await studentClient.rpc("verify_access_code", { p_code: code });
  check("student CANNOT call verify_access_code", !!rpc1.error, JSON.stringify(rpc1.data));
  const rpc2 = await studentClient.rpc("find_user_id_by_email", { p_email: councilEmail });
  check("student CANNOT call find_user_id_by_email", !!rpc2.error, JSON.stringify(rpc2.data));
  const students = await studentClient.from("students").select("email");
  check("student can only see their own student row", !students.error && students.data.length === 1 && students.data[0].email === studentEmail, JSON.stringify(students.data));
  r = await fn("staff-admin", { action: "set_student_status", user_id: login.user.id, status: "revoked" }, studentToken);
  check("student CANNOT call staff-admin", r.status === 401 || r.status === 403, `status ${r.status}`);

  const statsDenied = await studentClient.rpc("portal_stats");
  check("student CANNOT read portal_stats", !!statsDenied.error, JSON.stringify(statsDenied.data));

  // ---- document delivery: terms gate, then the two-step grant flow ----------
  // v4 replaces the single-step fetch: step 1 `{document_id, action:"grant"}`
  // runs every check and issues a 60s grant; step 2 `{document_id, grant_id}`
  // consumes it exactly once and returns the stamped bytes.
  const requestGrant = (token, documentId, extra = {}) =>
    fn("get-document", { document_id: documentId, action: "grant" }, token, extra);
  const consumeGrant = (token, documentId, grantId, extra = {}) =>
    fn("get-document", { document_id: documentId, grant_id: grantId }, token, extra);
  async function openDocument(token, documentId, extra = {}) {
    const grantResponse = await requestGrant(token, documentId, extra);
    const grantBody = await grantResponse.json().catch(() => ({}));
    const grantId = grantBody.grant_id ?? grantBody.id;
    if (grantResponse.status !== 200 || typeof grantId !== "string") {
      return { ok: false, grantStatus: grantResponse.status, grantBody, grantId: null, response: null };
    }
    const response = await consumeGrant(token, documentId, grantId, extra);
    return { ok: true, grantStatus: grantResponse.status, grantBody, grantId, response };
  }
  const grantHeaders = { "x-device-id": e2eDeviceId, "x-session-id": e2eSessionId };

  r = await requestGrant(undefined, docId);
  check("get-document grant without a user session is refused", r.status === 401 || r.status === 403, `status ${r.status}`);
  await r.arrayBuffer().catch(() => null);

  r = await requestGrant(studentToken, docId, grantHeaders);
  const termsRequiredBody = await r.json().catch(() => ({}));
  check(
    "terms_required: grant is refused before a student accepts the terms",
    r.status === 403 && termsRequiredBody.code === "terms_required" && termsRequiredBody.error === "Accept the terms first.",
    `${r.status} ${JSON.stringify(termsRequiredBody).slice(0, 160)}`,
  );
  const acceptTermsRes = await studentClient.rpc("accept_terms", { p_version: "v1", p_device: e2eDeviceId });
  check("student accepts the current terms (accept_terms)", !acceptTermsRes.error, acceptTermsRes.error?.message);
  const termsStatusRes = await studentClient.rpc("terms_status");
  check(
    "terms_status confirms v1 acceptance",
    !termsStatusRes.error && termsStatusRes.data?.accepted === true && termsStatusRes.data?.version === "v1",
    JSON.stringify(termsStatusRes.data ?? termsStatusRes.error).slice(0, 200),
  );

  const opened = await openDocument(studentToken, docId, grantHeaders);
  check(
    "grant step issues a short-lived grant after terms acceptance",
    opened.ok && opened.grantStatus === 200 && typeof opened.grantId === "string" && typeof opened.grantBody.expires_in === "number",
    `grantStatus=${opened.grantStatus} body=${JSON.stringify(opened.grantBody).slice(0, 160)}`,
  );
  if (!opened.ok || !opened.response) {
    check("student gets the document as application/pdf", false, `grantStatus=${opened.grantStatus} body=${JSON.stringify(opened.grantBody).slice(0, 160)}`);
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
    } catch { /* headerWatermark stays null and the check below fails with detail */ }
    const bytes = new Uint8Array(await docResponse.arrayBuffer());
    check("student gets the document as application/pdf", docResponse.status === 200 && (docResponse.headers.get("content-type") ?? "").includes("application/pdf"), `status ${docResponse.status} ${docResponse.headers.get("content-type")}`);
    check(
      "X-Watermark header names the student (name + email)",
      headerWatermark?.name === "Test Student" && headerWatermark?.email === studentEmail,
      JSON.stringify(headerWatermark),
    );
    check(
      "get-document sends the kind header and Cache-Control: no-store",
      docKindHeader === "past_exam" && cacheControlHeader.includes("no-store"),
      `kind=${docKindHeader} cache-control=${cacheControlHeader}`,
    );
    check("get-document does not send the PDF as a download", !dispositionHeader.toLowerCase().includes("attachment"), dispositionHeader || "no Content-Disposition");
    check(
      "X-View-Code header is an 8-character view serial",
      typeof viewCodeHeader === "string" && /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/.test(viewCodeHeader),
      viewCodeHeader ?? "missing",
    );
    check(
      "Access-Control-Expose-Headers includes X-View-Code",
      exposeHeaders.includes("x-view-code"),
      exposeHeaders || "missing",
    );
    let stamped = null;
    try { stamped = await PDFDocument.load(bytes, { updateMetadata: false }); } catch (e) { check("returned bytes are a valid PDF", false, String(e)); }
    if (stamped) {
      check("stamped PDF keeps its 3 pages", stamped.getPageCount() === 3, String(stamped.getPageCount()));
      check("stamped PDF title is unchanged", (stamped.getTitle() ?? null) === (pdf.getTitle() ?? null), `title=${stamped.getTitle() ?? ""}`);
      check("stamped PDF metadata names the student", (stamped.getSubject() ?? "").includes(studentEmail), stamped.getSubject());
      check(
        "stamped PDF metadata carries the portal stamp",
        (stamped.getKeywords() ?? "").includes("portal-stamp") && (stamped.getProducer() ?? "").includes("EduSphere"),
        `keywords=${stamped.getKeywords() ?? ""} producer=${stamped.getProducer() ?? ""}`,
      );
      check("stamped PDF is larger than the original", bytes.length > pdfBytes.length, `${bytes.length} <= ${pdfBytes.length}`);
      const extracted = await extractPdfText(bytes);
      check(
        "stamp text (Licensed to <name> <email>) is inside the PDF content",
        extracted.includes("Licensed to") && extracted.includes("Test Student") && extracted.includes(studentEmail),
        "footer/watermark text not found in any content stream",
      );
      check(
        "view code appears in the stamped PDF text (footer Ref)",
        typeof viewCodeHeader === "string" && extracted.includes(viewCodeHeader),
        `viewCode=${viewCodeHeader ?? "missing"} inText=${typeof viewCodeHeader === "string" && extracted.includes(viewCodeHeader)}`,
      );
    }
    // A second independent open must mint a different serial: view codes
    // are per-view, never a per-document constant.
    const secondOpened = await openDocument(studentToken, docId, grantHeaders);
    const secondViewCode = secondOpened.ok ? secondOpened.response.headers.get("x-view-code") : null;
    if (secondOpened.ok) await secondOpened.response.arrayBuffer().catch(() => null);
    check(
      "view code differs per view (second open gets a new X-View-Code)",
      secondOpened.ok && secondOpened.response.status === 200 &&
        typeof secondViewCode === "string" && /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/.test(secondViewCode) &&
        secondViewCode !== viewCodeHeader,
      `first=${viewCodeHeader ?? "missing"} second=${secondViewCode ?? "missing"} grantStatus=${secondOpened.grantStatus}`,
    );
  }

  // ---- grants are single-use and bound to user + document -------------------
  const reuseGrantResponse = await requestGrant(studentToken, docId, grantHeaders);
  const reuseGrantBody = await reuseGrantResponse.json().catch(() => ({}));
  const reuseGrantId = reuseGrantBody.grant_id ?? reuseGrantBody.id;
  const firstConsume = typeof reuseGrantId === "string"
    ? await consumeGrant(studentToken, docId, reuseGrantId, grantHeaders)
    : null;
  if (firstConsume) await firstConsume.arrayBuffer().catch(() => null);
  check(
    "a fresh grant can be consumed once",
    reuseGrantResponse.status === 200 && firstConsume?.status === 200,
    `grantStatus=${reuseGrantResponse.status} consumeStatus=${firstConsume?.status ?? "none"}`,
  );
  const secondConsume = typeof reuseGrantId === "string"
    ? await consumeGrant(studentToken, docId, reuseGrantId, grantHeaders)
    : null;
  const secondConsumeBody = secondConsume ? await secondConsume.json().catch(() => ({})) : {};
  check(
    "a grant cannot be used twice",
    secondConsume?.status === 403 && secondConsumeBody.error === "Open the document again.",
    `${secondConsume?.status ?? "none"} ${JSON.stringify(secondConsumeBody).slice(0, 160)}`,
  );

  const otherUserGrantResponse = await requestGrant(studentToken, docId, grantHeaders);
  const otherUserGrantBody = await otherUserGrantResponse.json().catch(() => ({}));
  const otherUserGrantId = otherUserGrantBody.grant_id ?? otherUserGrantBody.id;
  // Council is the "other user": staff are terms-exempt, so a refusal here
  // can only be the grant's user binding, not the terms gate.
  const otherUserConsume = typeof otherUserGrantId === "string"
    ? await consumeGrant(councilToken, docId, otherUserGrantId, grantHeaders)
    : null;
  const otherUserConsumeBody = otherUserConsume ? await otherUserConsume.json().catch(() => ({})) : {};
  check(
    "a grant cannot be used by another user",
    otherUserGrantResponse.status === 200 && otherUserConsume?.status === 403 && otherUserConsumeBody.error === "Open the document again.",
    `grantStatus=${otherUserGrantResponse.status} consumeStatus=${otherUserConsume?.status ?? "none"} ${JSON.stringify(otherUserConsumeBody).slice(0, 160)}`,
  );

  const otherDocId = extraDocs[0]?.id;
  let otherDocGrantResponse = null;
  let otherDocConsume = null;
  let otherDocConsumeBody = {};
  if (typeof otherDocId === "string") {
    otherDocGrantResponse = await requestGrant(studentToken, docId, grantHeaders);
    const otherDocGrantBody = await otherDocGrantResponse.json().catch(() => ({}));
    const otherDocGrantId = otherDocGrantBody.grant_id ?? otherDocGrantBody.id;
    if (typeof otherDocGrantId === "string") {
      otherDocConsume = await consumeGrant(studentToken, otherDocId, otherDocGrantId, grantHeaders);
      otherDocConsumeBody = await otherDocConsume.json().catch(() => ({}));
    }
  }
  check(
    "a grant cannot be used for another document",
    otherDocGrantResponse?.status === 200 && otherDocConsume?.status === 403 && otherDocConsumeBody.error === "Open the document again.",
    `setup=${typeof otherDocId === "string" ? "ok" : "missing other doc"} grantStatus=${otherDocGrantResponse?.status ?? "none"} consumeStatus=${otherDocConsume?.status ?? "none"} ${JSON.stringify(otherDocConsumeBody).slice(0, 160)}`,
  );

  const councilOpened = await openDocument(councilToken, docId);
  check("council can also open a stamped document (grant + consume)", councilOpened.ok && councilOpened.response.status === 200 && (councilOpened.response.headers.get("content-type") ?? "").includes("application/pdf"), `grantStatus=${councilOpened.grantStatus} status=${councilOpened.ok ? councilOpened.response.status : "none"}`);
  if (councilOpened.ok) await councilOpened.response.arrayBuffer().catch(() => null);

  // ---- overview: real counts after a student has signed in and viewed ----------
  const stats2 = await councilClient.rpc("portal_stats");
  const s = stats2.data ?? {};
  check(
    "overview counts students, documents by kind, views and logins",
    !stats2.error && s.students_total >= 1 && s.students_active >= 1 &&
      s.documents_total >= expectedIds.length &&
      s.documents_by_kind?.past_exam >= 1 && s.documents_by_kind?.mock_exam >= 1 &&
      s.documents_by_kind?.guide >= 1 && s.documents_by_kind?.notes >= 1 &&
      s.documents_by_kind?.other >= 1 &&
      s.logins_today >= 1 && s.logins_7d >= 1 && s.views_7d >= 1 &&
      Array.isArray(s.recent_logins) &&
      s.recent_logins.some((row) => row.email === studentEmail && row.role === "student"),
    JSON.stringify(stats2.error ?? s).slice(0, 300),
  );
  check(
    "overview hides the owner from a council caller",
    !stats2.error && !(s.recent_logins ?? []).some((row) => row.email === ownerEmail || row.role === "owner"),
    JSON.stringify(s.recent_logins ?? []).slice(0, 200),
  );

  // ---- v3: activity tracking, devices, abuse flags and owner hiding --------
  // All of these run while the access code and the student are still active:
  // track/getRole treat a revoked or code-expired student as anonymous.
  // Poll briefly because audit writes may land just after the HTTP response.
  const pollRows = async (buildQuery) => {
    let rows = [];
    for (let attempt = 0; attempt < 20; attempt++) {
      const res = await buildQuery();
      rows = res.data ?? [];
      if (rows.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return rows;
  };

  // A login that carries device facts (body `client` plus the device/session
  // headers, exactly what the browser tracker sends) must record the device.
  r = await fn(
    "student-login",
    {
      email: studentEmail,
      secret: code,
      full_name: "Test Student",
      client: { ...e2eClientInfo, device_id: e2eDeviceId, session_id: e2eSessionId },
    },
    undefined,
    {
      "x-device-id": e2eDeviceId,
      "x-session-id": e2eSessionId,
      "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    },
  );
  const deviceLoginBody = await r.json().catch(() => ({}));
  check(
    "v3 login with device facts succeeds as student",
    r.status === 200 && deviceLoginBody.role === "student",
    `${r.status} ${JSON.stringify(deviceLoginBody).slice(0, 120)}`,
  );
  const recordedDevices = await pollRows(() =>
    admin.from("user_devices").select("*").eq("user_id", login.user.id).eq("device_id", e2eDeviceId),
  );
  check(
    "login records a user_devices row for the new device",
    recordedDevices.length >= 1 && (recordedDevices[0].login_count ?? 0) >= 1,
    JSON.stringify(recordedDevices).slice(0, 200),
  );
  const loginActivityRows = await pollRows(() =>
    admin.from("activity_events").select("id,device_id").eq("user_id", login.user.id).eq("event", "login").eq("device_id", e2eDeviceId),
  );
  check(
    "login records a login activity event carrying the device id",
    loginActivityRows.length >= 1,
    JSON.stringify(loginActivityRows).slice(0, 200),
  );
  const failedLoginRows = await pollRows(() =>
    admin.from("activity_events").select("id,email,detail").eq("event", "login_failed").eq("email", studentEmail),
  );
  check(
    "login_failed is logged for a wrong access code",
    failedLoginRows.length >= 1,
    JSON.stringify(failedLoginRows).slice(0, 200),
  );

  // track: authenticated callers may send every event type; the server
  // decides severity (violation = 1) regardless of any client-supplied value.
  r = await fn(
    "track",
    {
      events: [
        { event: "page", path: "/library" },
        { event: "violation", path: `/doc/${docId}`, doc_id: docId, detail: { kind: "print" } },
        { event: "client_error", path: "/library", detail: { message: `E2E client error ${stamp}`, source: "e2e-local" } },
      ],
      client: e2eClientInfo,
    },
    studentToken,
    { "x-device-id": e2eDeviceId, "x-session-id": e2eSessionId },
  );
  const trackBody = await r.json().catch(() => ({}));
  check(
    "track accepts authenticated page, violation and client_error events",
    r.status === 200 && trackBody.ok === true && trackBody.accepted === 3,
    `${r.status} ${JSON.stringify(trackBody).slice(0, 160)}`,
  );
  const trackedViolations = await pollRows(() =>
    admin.from("activity_events").select("id,user_id,event,severity,detail").eq("event", "violation").eq("user_id", login.user.id),
  );
  check(
    "track records the authenticated violation for the student with server-set severity 1",
    trackedViolations.some((row) => row.detail?.kind === "print" && row.severity === 1),
    JSON.stringify(trackedViolations).slice(0, 200),
  );

  // track: anonymous callers may only send page/client_error/consent.
  r = await fn(
    "track",
    { events: [{ event: "violation", path: `/doc/${docId}`, doc_id: docId, detail: { kind: "print" } }], client: e2eClientInfo },
    undefined,
    { "x-device-id": e2eDeviceId, "x-session-id": e2eSessionId },
  );
  const anonTrackBody = await r.json().catch(() => ({}));
  check(
    "track rejects an anonymous violation event",
    r.status !== 200 || anonTrackBody.accepted === 0,
    `${r.status} ${JSON.stringify(anonTrackBody).slice(0, 160)}`,
  );
  const anonViolations = await admin
    .from("activity_events")
    .select("id")
    .eq("event", "violation")
    .eq("doc_id", docId)
    .is("user_id", null);
  check(
    "rejected anonymous violation is not stored",
    !anonViolations.error && (anonViolations.data ?? []).length === 0,
    JSON.stringify(anonViolations.data).slice(0, 160),
  );

  // Students get nothing from the v3 tables or aggregates.
  const stuActivity = await studentClient.from("activity_events").select("id").eq("user_id", login.user.id);
  check("student CANNOT read activity_events", !!stuActivity.error || (stuActivity.data ?? []).length === 0, JSON.stringify(stuActivity.data).slice(0, 160));
  const stuDevices = await studentClient.from("user_devices").select("*").eq("user_id", login.user.id);
  check("student CANNOT read user_devices", !!stuDevices.error || (stuDevices.data ?? []).length === 0, JSON.stringify(stuDevices.data).slice(0, 160));
  const stuFlags = await studentClient.rpc("abuse_flags", { p_hours: 24 });
  check("student CANNOT call abuse_flags", !!stuFlags.error, JSON.stringify(stuFlags.data).slice(0, 160));
  const stuErrors = await studentClient.rpc("error_summary", { p_hours: 24 });
  check("student CANNOT call error_summary", !!stuErrors.error, JSON.stringify(stuErrors.data).slice(0, 160));

  // The documents audit trigger fired on the council uploads above.
  const uploadAudit = await admin
    .from("activity_events")
    .select("id,detail,user_id")
    .eq("event", "staff_action")
    .eq("doc_id", docId);
  check(
    "document upload trigger writes a staff_action activity row",
    !uploadAudit.error && (uploadAudit.data ?? []).some((row) => row.detail?.action === "upload" && row.user_id === councilUserId),
    JSON.stringify(uploadAudit.data).slice(0, 200),
  );

  // Seed enough violations through the service role for a >=3 flag, then
  // read everything back as council (full access except owner rows).
  const seedRows = [1, 2, 3].map(() => ({
    user_id: login.user.id,
    email: studentEmail,
    full_name: "Test Student",
    role: "student",
    event: "violation",
    doc_id: docId,
    doc_title: "E2E Past Exam 2025",
    path: `/doc/${docId}`,
    device_id: e2eDeviceId,
    ip: "203.0.113.23",
    country: "LB",
    severity: 1,
    detail: { kind: "print", source: "e2e-seed" },
  }));
  const seedIns = await admin.from("activity_events").insert(seedRows).select("id");
  check(
    "service role seeds violation events for abuse detection",
    !seedIns.error && (seedIns.data ?? []).length === 3,
    seedIns.error?.message,
  );
  const councilActivity = await councilClient
    .from("activity_events")
    .select("id,event,user_id")
    .eq("user_id", login.user.id)
    .order("at", { ascending: false })
    .limit(50);
  check(
    "council can read activity_events for a student",
    !councilActivity.error && (councilActivity.data ?? []).some((row) => row.event === "login"),
    JSON.stringify(councilActivity.data).slice(0, 200),
  );
  const councilDevices = await councilClient.from("user_devices").select("*").eq("user_id", login.user.id).eq("device_id", e2eDeviceId);
  check(
    "council can read user_devices for a student",
    !councilDevices.error && (councilDevices.data ?? []).length >= 1,
    JSON.stringify(councilDevices.data).slice(0, 200),
  );
  const flags = await councilClient.rpc("abuse_flags", { p_hours: 24 });
  const flagRows = Array.isArray(flags.data) ? flags.data : [];
  check(
    "abuse_flags returns a violations flag after seeded events",
    !flags.error && flagRows.some((f) => f.kind === "violations" && String(f.user_id) === String(login.user.id) && Number(f.count) >= 3),
    JSON.stringify(flags.data).slice(0, 240),
  );
  const errSummary = await councilClient.rpc("error_summary", { p_hours: 24 });
  const errRows = Array.isArray(errSummary.data) ? errSummary.data : [];
  check(
    "council can read error_summary and sees the tracked client error",
    !errSummary.error && errRows.some((row) => typeof row.message === "string" && row.message.includes(`E2E client error ${stamp}`)),
    JSON.stringify(errSummary.data).slice(0, 240),
  );

  // Owner hiding, both ways: real owner login rows exist (service role can
  // see them, including a seeded owner-email login_failed with null user_id)
  // but council sees none of them, while the owner still sees their own.
  r = await fn(
    "student-login",
    {
      email: ownerEmail,
      secret: ownerPass,
      client: { ...e2eClientInfo, screen: "1920x1080", device_id: e2eOwnerDeviceId, session_id: e2eOwnerSessionId },
    },
    undefined,
    {
      "x-device-id": e2eOwnerDeviceId,
      "x-session-id": e2eOwnerSessionId,
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    },
  );
  const ownerDeviceLogin = await r.json().catch(() => ({}));
  const ownerEmailSeed = await admin
    .from("activity_events")
    .insert({ email: ownerEmail, role: null, event: "login_failed", ip: "203.0.113.23", detail: { reason: "rejected", source: "e2e-seed" } })
    .select("id,email");
  const ownerActivityAdmin = await pollRows(() =>
    admin.from("activity_events").select("id,email,role").eq("user_id", ownerUser.user.id).eq("event", "login"),
  );
  const ownerDevicesAdmin = await pollRows(() =>
    admin.from("user_devices").select("*").eq("user_id", ownerUser.user.id).eq("device_id", e2eOwnerDeviceId),
  );
  check(
    "owner activity/device rows exist for the service role (setup for the hiding checks)",
    r.status === 200 && !ownerEmailSeed.error && (ownerEmailSeed.data ?? []).length === 1 &&
      ownerActivityAdmin.length >= 1 && ownerDevicesAdmin.length >= 1,
    `${r.status} ${JSON.stringify(ownerDeviceLogin).slice(0, 120)} activity=${ownerActivityAdmin.length} devices=${ownerDevicesAdmin.length}`,
  );
  const councilOwnerActivity = await councilClient.from("activity_events").select("id,email,role,user_id").eq("user_id", ownerUser.user.id);
  const councilOwnerActivityByEmail = await councilClient.from("activity_events").select("id").eq("email", ownerEmail);
  check(
    "owner rows are hidden from council in activity_events",
    !councilOwnerActivity.error && !councilOwnerActivityByEmail.error &&
      (councilOwnerActivity.data ?? []).length === 0 && (councilOwnerActivityByEmail.data ?? []).length === 0,
    JSON.stringify(councilOwnerActivity.data ?? councilOwnerActivityByEmail.data).slice(0, 200),
  );
  const councilOwnerDevices = await councilClient.from("user_devices").select("*").eq("user_id", ownerUser.user.id);
  check(
    "owner devices are hidden from council in user_devices",
    !councilOwnerDevices.error && (councilOwnerDevices.data ?? []).length === 0,
    JSON.stringify(councilOwnerDevices.data).slice(0, 200),
  );
  const ownerOwnActivity = await ownerClient.from("activity_events").select("id").eq("user_id", ownerUser.user.id).limit(5);
  const ownerOwnDevices = await ownerClient.from("user_devices").select("*").eq("user_id", ownerUser.user.id).eq("device_id", e2eOwnerDeviceId);
  check(
    "owner can still see their own activity and device rows",
    !ownerOwnActivity.error && !ownerOwnDevices.error &&
      (ownerOwnActivity.data ?? []).length >= 1 && (ownerOwnDevices.data ?? []).length >= 1,
    JSON.stringify(ownerOwnDevices.data).slice(0, 200),
  );

  // ---- v4: personal codes, terms, device allowance, velocity -----------------
  // Everything below still runs with the legacy shared code active and the
  // main documents present; the deactivation/revocation tail comes after.

  // A personal code pre-bound to one email (council-created, pepper lookup).
  r = await fn("staff-admin", { action: "create_access_code", label: "E2E personal code", email: personalEmail, max_students: 1 }, councilToken);
  const personalBody = await r.json().catch(() => ({}));
  check(
    "council creates a personal code bound to one email",
    r.status === 200 && typeof personalBody.id === "string" && typeof personalBody.code === "string" && personalBody.code.length >= 10,
    `${r.status} ${JSON.stringify(personalBody).slice(0, 160)}`,
  );
  const personalCode = personalBody.code;
  const personalCodeId = personalBody.id;
  if (typeof personalCodeId === "string") createdAccessCodeIds.add(personalCodeId);
  const personalViewRes = typeof personalCodeId === "string"
    ? await councilClient.from("access_codes_public").select("*").eq("id", personalCodeId).maybeSingle()
    : { data: null, error: { message: "no personal code id returned" } };
  check(
    "personal code row shows bound email and max_students = 1 without secrets",
    !personalViewRes.error && personalViewRes.data?.bound_email === personalEmail && personalViewRes.data?.max_students === 1 &&
      !("code_hash" in (personalViewRes.data ?? {})) && !("code_lookup" in (personalViewRes.data ?? {})),
    JSON.stringify(personalViewRes.data ?? personalViewRes.error).slice(0, 200),
  );
  r = await fn("student-login", { email: otherPersonalEmail, secret: personalCode, full_name: "Personal Student" });
  const personalWrongBody = await r.json().catch(() => ({}));
  check(
    "personal code does NOT work for another email (generic 401)",
    r.status === 401 && personalWrongBody.error === "Invalid name, email or access code",
    `${r.status} ${JSON.stringify(personalWrongBody).slice(0, 160)}`,
  );
  r = await fn("student-login", { email: personalEmail, secret: personalCode, full_name: "Personal Student" });
  const personalLogin = await r.json().catch(() => ({}));
  check(
    "personal code works for its bound email",
    r.status === 200 && personalLogin.role === "student" && !!personalLogin.access_token &&
      personalLogin.user?.email === personalEmail && personalLogin.user?.full_name === "Personal Student",
    `${r.status} ${JSON.stringify(personalLogin).slice(0, 160)}`,
  );
  if (personalLogin.user?.id) createdUserIds.add(personalLogin.user.id);
  const personalToken = personalLogin.access_token;
  const personalClient = createClient(URL, ANON, { auth: { persistSession: false } });
  if (personalLogin.access_token && personalLogin.refresh_token) {
    await personalClient.auth.setSession({ access_token: personalLogin.access_token, refresh_token: personalLogin.refresh_token });
  }

  // An unbound max_students = 1 code binds to its first student only.
  r = await fn("staff-admin", { action: "create_access_code", label: "E2E max-one code", max_students: 1 }, councilToken);
  const maxOneBody = await r.json().catch(() => ({}));
  check(
    "council creates an unbound max_students = 1 code",
    r.status === 200 && typeof maxOneBody.id === "string" && typeof maxOneBody.code === "string" && maxOneBody.code.length >= 10,
    `${r.status} ${JSON.stringify(maxOneBody).slice(0, 160)}`,
  );
  if (typeof maxOneBody.id === "string") createdAccessCodeIds.add(maxOneBody.id);
  const maxOneCode = maxOneBody.code;
  r = await fn("student-login", { email: maxFirstEmail, secret: maxOneCode, full_name: "Max First Student" });
  const maxFirstLogin = await r.json().catch(() => ({}));
  check(
    "first student binds and uses a max_students = 1 code",
    r.status === 200 && maxFirstLogin.role === "student",
    `${r.status} ${JSON.stringify(maxFirstLogin).slice(0, 160)}`,
  );
  if (maxFirstLogin.user?.id) createdUserIds.add(maxFirstLogin.user.id);
  r = await fn("student-login", { email: maxSecondEmail, secret: maxOneCode, full_name: "Max Second Student" });
  const maxSecondBody = await r.json().catch(() => ({}));
  check(
    "second student cannot use a max_students = 1 code already bound to someone else",
    r.status === 401 && maxSecondBody.error === "Invalid name, email or access code",
    `${r.status} ${JSON.stringify(maxSecondBody).slice(0, 160)}`,
  );

  // Batch creation: valid rows are created, the invalid row is reported
  // per-item, and no partial work is hidden behind a single error.
  r = await fn(
    "staff-admin",
    {
      action: "create_access_codes_batch",
      items: [
        { name: "Batch One", email: batchOneEmail },
        { name: "Batch Two", email: batchTwoEmail },
        { name: "Batch Bad", email: "not-an-email" },
      ],
    },
    councilToken,
  );
  const batchBody = await r.json().catch(() => ({}));
  const batchCreated = Array.isArray(batchBody.created) ? batchBody.created : [];
  const batchFailed = Array.isArray(batchBody.failed) ? batchBody.failed : [];
  for (const createdItem of batchCreated) {
    if (typeof createdItem?.id === "string") createdAccessCodeIds.add(createdItem.id);
  }
  check(
    "batch creation returns per-item created and failed results",
    r.status === 200 && batchCreated.length === 2 && batchFailed.length === 1 &&
      batchFailed[0]?.email === "not-an-email" && typeof batchFailed[0]?.error === "string" &&
      batchCreated.every((item) => typeof item?.id === "string" && typeof item?.code === "string" && item.code.length >= 10) &&
      batchCreated[0]?.code !== batchCreated[1]?.code,
    `${r.status} ${JSON.stringify(batchBody).slice(0, 240)}`,
  );
  const batchOne = batchCreated.find((item) => item?.bound_email === batchOneEmail || item?.email === batchOneEmail) ?? batchCreated[0];
  const batchOneCode = batchOne?.code;
  r = typeof batchOneCode === "string"
    ? await fn("student-login", { email: batchOneEmail, secret: batchOneCode, full_name: "Batch One" })
    : null;
  const batchLogin = r ? await r.json().catch(() => ({})) : {};
  check(
    "a batch-created personal code works for its bound email",
    r?.status === 200 && batchLogin.role === "student" && !!batchLogin.access_token,
    `${r?.status ?? "none"} ${JSON.stringify(batchLogin).slice(0, 160)}`,
  );
  if (batchLogin.user?.id) createdUserIds.add(batchLogin.user.id);
  const batchWrongRes = typeof batchOneCode === "string"
    ? await fn("student-login", { email: batchTwoEmail, secret: batchOneCode, full_name: "Batch One" })
    : null;
  const batchWrongBody = batchWrongRes ? await batchWrongRes.json().catch(() => ({})) : {};
  check(
    "a batch-created personal code does not work for another email",
    batchWrongRes?.status === 401 && batchWrongBody.error === "Invalid name, email or access code",
    `${batchWrongRes?.status ?? "none"} ${JSON.stringify(batchWrongBody).slice(0, 160)}`,
  );
  r = await fn("staff-admin", { action: "create_council", email: `y.${stamp}@example.test`, password: "Another-long-pass-456!" }, councilToken);
  check("council can create personal/batch codes but still CANNOT create council accounts", r.status === 403, `status ${r.status}`);

  // Terms for the personal-code student: refused first, then opens.
  r = typeof personalToken === "string"
    ? await requestGrant(personalToken, docId, grantHeaders)
    : null;
  const personalTermsBody = r ? await r.json().catch(() => ({})) : {};
  check(
    "terms_required: personal-code student is refused before acceptance",
    r?.status === 403 && personalTermsBody.code === "terms_required" && personalTermsBody.error === "Accept the terms first.",
    `${r?.status ?? "none"} ${JSON.stringify(personalTermsBody).slice(0, 160)}`,
  );
  const acceptPersonalRes = typeof personalToken === "string"
    ? await personalClient.rpc("accept_terms", { p_version: "v1", p_device: e2eDeviceId })
    : { error: { message: "no personal-code session" } };
  check("personal-code student accepts the current terms", !acceptPersonalRes.error, acceptPersonalRes.error?.message);
  const personalTermsStatus = typeof personalToken === "string"
    ? await personalClient.rpc("terms_status")
    : { data: null, error: { message: "no personal-code session" } };
  check(
    "personal-code student success after terms acceptance (terms_status)",
    !personalTermsStatus.error && personalTermsStatus.data?.accepted === true && personalTermsStatus.data?.version === "v1",
    JSON.stringify(personalTermsStatus.data ?? personalTermsStatus.error).slice(0, 200),
  );
  const personalOpened = typeof personalToken === "string"
    ? await openDocument(personalToken, docId, grantHeaders)
    : { ok: false, grantStatus: 0, grantBody: {} };
  check(
    "personal-code student can open a document after accepting terms",
    personalOpened.ok && personalOpened.response.status === 200,
    `grantStatus=${personalOpened.grantStatus} status=${personalOpened.ok ? personalOpened.response.status : "none"}`,
  );
  if (personalOpened.ok) await personalOpened.response.arrayBuffer().catch(() => null);

  // Soft device allowance (30 days): devices 1-3 pass, 4-5 warn, 6 refuses,
  // and a staff reset restores access. The batch-one student is the test
  // account; resetting first keeps earlier one-off logins out of the count.
  // Login-budget note: this section uses exactly 7 edge logins for this
  // email (inside the 10/hour per-email cap), and optional re-logins were
  // deliberately not added so the shared 30/hour IP cap stays in budget.
  const deviceUserId = batchLogin.user?.id;
  const preResetRes = typeof deviceUserId === "string"
    ? await admin.rpc("reset_user_devices", { p_user_id: deviceUserId })
    : { data: null, error: { message: "no batch student user id" } };
  check("device allowance test starts from a clean reset (reset_user_devices)", !preResetRes.error, preResetRes.error?.message);
  const loginWithDevice = async (n) => {
    const deviceIdForLogin = `e2e-dev-${stamp}-d${n}-xxxxxxxx`;
    const sessionIdForLogin = `e2e-sess-${stamp}-d${n}-xxxxxxxx`;
    const res = await fn(
      "student-login",
      {
        email: batchOneEmail,
        secret: batchOneCode,
        full_name: "Batch One",
        client: { ...e2eClientInfo, device_id: deviceIdForLogin, session_id: sessionIdForLogin },
      },
      undefined,
      {
        "x-device-id": deviceIdForLogin,
        "x-session-id": sessionIdForLogin,
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      },
    );
    const body = await res.json().catch(() => ({}));
    return { res, body, deviceId: deviceIdForLogin };
  };
  const firstThreeDevices = [];
  for (const n of [1, 2, 3]) firstThreeDevices.push(await loginWithDevice(n));
  check(
    "first three distinct devices sign in without a device_limit warning",
    firstThreeDevices.every((attempt) => attempt.res.status === 200 && attempt.body.warning !== "device_limit"),
    JSON.stringify(firstThreeDevices.map((attempt) => ({ status: attempt.res.status, warning: attempt.body.warning ?? null, devices_30d: attempt.body.devices_30d ?? null }))),
  );
  const fourthDevice = await loginWithDevice(4);
  check(
    "4th distinct device warns with device_limit",
    fourthDevice.res.status === 200 && fourthDevice.body.warning === "device_limit" && fourthDevice.body.devices_30d === 4,
    `${fourthDevice.res.status} ${JSON.stringify({ warning: fourthDevice.body.warning ?? null, devices_30d: fourthDevice.body.devices_30d ?? null }).slice(0, 160)}`,
  );
  const fifthDevice = await loginWithDevice(5);
  check(
    "5th distinct device still warns with device_limit",
    fifthDevice.res.status === 200 && fifthDevice.body.warning === "device_limit" && fifthDevice.body.devices_30d === 5,
    `${fifthDevice.res.status} ${JSON.stringify({ warning: fifthDevice.body.warning ?? null, devices_30d: fifthDevice.body.devices_30d ?? null }).slice(0, 160)}`,
  );
  const sixthDevice = await loginWithDevice(6);
  check(
    "6th distinct device is refused with 403 device_limit",
    sixthDevice.res.status === 403 && sixthDevice.body.code === "device_limit" &&
      typeof sixthDevice.body.error === "string" && sixthDevice.body.error.includes("too many devices"),
    `${sixthDevice.res.status} ${JSON.stringify(sixthDevice.body).slice(0, 200)}`,
  );
  const deviceLimitViolations = typeof deviceUserId === "string"
    ? await pollRows(() => admin.from("activity_events").select("detail,severity").eq("user_id", deviceUserId).eq("event", "violation"))
    : [];
  check(
    "device_limit sign-ins log violation activity (severity 1 then 2)",
    deviceLimitViolations.some((row) => row.detail?.kind === "device_limit" && row.severity === 1) &&
      deviceLimitViolations.some((row) => row.detail?.kind === "device_limit" && row.severity === 2),
    JSON.stringify(deviceLimitViolations).slice(0, 240),
  );
  r = typeof deviceUserId === "string"
    ? await fn("staff-admin", { action: "reset_user_devices", user_id: deviceUserId }, councilToken)
    : null;
  const resetDevicesBody = r ? await r.json().catch(() => ({})) : {};
  check(
    "council reset_user_devices deletes the recorded devices",
    r?.status === 200 && typeof resetDevicesBody.deleted === "number" && resetDevicesBody.deleted >= 5,
    `${r?.status ?? "none"} ${JSON.stringify(resetDevicesBody).slice(0, 160)}`,
  );
  const afterResetDevice = await loginWithDevice(6);
  check(
    "reset_user_devices restores access on the previously refused device",
    afterResetDevice.res.status === 200 && afterResetDevice.body.warning !== "device_limit",
    `${afterResetDevice.res.status} ${JSON.stringify({ warning: afterResetDevice.body.warning ?? null, devices_30d: afterResetDevice.body.devices_30d ?? null }).slice(0, 160)}`,
  );

  // Velocity throttle: a fresh student (legacy shared code) who requests
  // grants for more than 15 distinct documents in 10 minutes gets 429.
  // 18 documents are created so the check passes whether the server blocks
  // the 16th distinct grant (>= 15 already seen) or the 17th (> 15 seen).
  r = await fn("student-login", { email: velocityEmail, secret: code, full_name: "Velocity Student" });
  const velocityLogin = await r.json().catch(() => ({}));
  check(
    "velocity test student signs in with the legacy shared code",
    r.status === 200 && velocityLogin.role === "student" && !!velocityLogin.access_token,
    `${r.status} ${JSON.stringify(velocityLogin).slice(0, 160)}`,
  );
  if (velocityLogin.user?.id) createdUserIds.add(velocityLogin.user.id);
  const velocityClient = createClient(URL, ANON, { auth: { persistSession: false } });
  if (velocityLogin.access_token && velocityLogin.refresh_token) {
    await velocityClient.auth.setSession({ access_token: velocityLogin.access_token, refresh_token: velocityLogin.refresh_token });
  }
  const acceptVelocityRes = velocityLogin.access_token
    ? await velocityClient.rpc("accept_terms", { p_version: "v1", p_device: e2eVelocityDeviceId })
    : { error: { message: "no velocity student session" } };
  check("velocity test student accepts the terms (grants require it)", !acceptVelocityRes.error, acceptVelocityRes.error?.message);

  const velocityDocIds = [];
  for (let i = 1; i <= 18; i++) {
    const velocityPdf = await PDFDocument.create();
    velocityPdf.addPage([595, 842]).drawText(`E2E velocity doc ${i}`, { x: 60, y: 760, size: 24 });
    const velocityBytes = await velocityPdf.save();
    const velocityPath = `LS1/french/${crypto.randomUUID()}.pdf`;
    createdPaths.add(velocityPath);
    const velocityUp = await councilClient.storage.from("library").upload(velocityPath, velocityBytes, { contentType: "application/pdf" });
    const velocityIns = velocityUp.error
      ? { error: velocityUp.error, data: null }
      : await councilClient.from("documents").insert({
          title: `E2E Velocity Doc ${i}`, semester: "LS1", track: "french", course: "E2E Course", kind: "past_exam",
          exam_type: "final", year: 2025, storage_path: velocityPath, file_size: velocityBytes.length, uploaded_by: councilUserId,
        }).select().single();
    if (velocityIns.data?.id) {
      createdDocIds.add(velocityIns.data.id);
      velocityDocIds.push(velocityIns.data.id);
    }
  }
  check("velocity setup created 18 distinct documents", velocityDocIds.length === 18, `${velocityDocIds.length}/18`);
  const velocityGrantStatuses = [];
  const velocityGrantBodies = [];
  for (const velocityDocId of velocityDocIds) {
    const velocityGrantRes = await requestGrant(velocityLogin.access_token, velocityDocId, {
      "x-device-id": e2eVelocityDeviceId,
      "x-session-id": e2eVelocitySessionId,
    });
    velocityGrantStatuses.push(velocityGrantRes.status);
    velocityGrantBodies.push(await velocityGrantRes.json().catch(() => ({})));
  }
  const velocityThrottledAt = velocityGrantStatuses.findIndex((status, idx) => idx >= 15 && status === 429);
  check(
    "velocity throttle after 15 distinct documents returns 429",
    velocityGrantStatuses.slice(0, 15).every((status) => status === 200) &&
      velocityThrottledAt >= 15 &&
      velocityGrantBodies[velocityThrottledAt]?.error === "You are opening documents very quickly. Wait a few minutes and try again.",
    `statuses=${velocityGrantStatuses.join(",")}`,
  );
  const velocityViolations = velocityLogin.user?.id
    ? await pollRows(() => admin.from("activity_events").select("detail,severity").eq("user_id", velocityLogin.user.id).eq("event", "violation"))
    : [];
  check(
    "velocity throttle logs a severity-2 violation with kind = velocity",
    velocityViolations.some((row) => row.detail?.kind === "velocity" && row.severity === 2),
    JSON.stringify(velocityViolations).slice(0, 240),
  );

  // ---- deactivating the code ends access -------------------------------------
  r = await fn("staff-admin", { action: "set_access_code_active", id: codeId, active: false }, councilToken);
  check("council deactivates the access code", r.status === 200, `status ${r.status}`);
  r = await requestGrant(studentToken, docId, grantHeaders);
  check("deactivated code: document grant is refused for an existing student session", r.status === 401 || r.status === 403, `status ${r.status}`);
  await r.arrayBuffer().catch(() => null);
  const list2 = await studentClient.from("documents").select("id");
  check("deactivated code: student sees no documents", !list2.error && list2.data.length === 0, JSON.stringify(list2.data));
  r = await fn("student-login", { full_name: "Test Student", email: studentEmail, access_code: code });
  check("deactivated code: login is refused", r.status === 401, `status ${r.status}`);
  await fn("staff-admin", { action: "set_access_code_active", id: codeId, active: true }, councilToken);
  const reactivatedOpened = await openDocument(studentToken, docId, grantHeaders);
  check("reactivated code: access returns (grant + consume succeeds)", reactivatedOpened.ok && reactivatedOpened.response.status === 200, `grantStatus=${reactivatedOpened.grantStatus} status=${reactivatedOpened.ok ? reactivatedOpened.response.status : "none"}`);
  if (reactivatedOpened.ok) await reactivatedOpened.response.arrayBuffer().catch(() => null);

  // ---- revoke a student --------------------------------------------------------
  r = await fn("staff-admin", { action: "set_student_status", user_id: login.user.id, status: "revoked" }, councilToken);
  check("council revokes the student", r.status === 200, `status ${r.status}`);
  r = await requestGrant(studentToken, docId, grantHeaders);
  check("revoked student is refused a document grant", r.status === 401 || r.status === 403, `status ${r.status}`);
  await r.arrayBuffer().catch(() => null);
  r = await fn("student-login", { full_name: "Test Student", email: studentEmail, access_code: code });
  check("revoked student cannot sign in again", r.status === 401 || r.status === 403, `status ${r.status}`);
  await fn("staff-admin", { action: "set_student_status", user_id: login.user.id, status: "active" }, councilToken);

  // ---- council deletes the document --------------------------------------------
  const rm = await councilClient.storage.from("library").remove([path]);
  const rmRow = await councilClient.from("documents").delete().eq("id", docId);
  check("council deletes the file and the row", !rm.error && !rmRow.error, rm.error?.message ?? rmRow.error?.message);
} catch (error) {
  fail += 1;
  const message = error instanceof Error ? error.message : String(error);
  results.push(`FAIL  harness aborted  -> ${message}`);
  console.log(results[results.length - 1]);
} finally {
  await cleanup();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
