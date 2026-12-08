# A10 — Product checklist audit (docs + e2e coverage)

Scope checked against the owner's requests: one sign-in redirected by email
to the right page; students see Previous exams / Mock exams / Student council
summaries; students cannot download; name+email watermark on PDFs and on
pages; council uploads/deletes; overview shows number of students and
logins; owner hidden. Files owned by this auditor: `scripts/e2e-local.mjs`,
`docs/PORTAL-CONTRACT.md`, `CLAUDE.md`, this file. Findings in files owned by
other auditors are listed with "not fixed here" and handed to their owner.

1. **High — `docs/PORTAL-CONTRACT.md` (Storage RLS) and `CLAUDE.md` (rules):**
   both said students receive "60-second signed URLs" from `get-document`.
   That contradicts the contract's own `get-document` section (per-request
   stamped bytes, `Cache-Control: no-store`, fail closed, "No signed URL is
   ever handed to the browser") and, if implemented as written, would hand a
   student a downloadable, unstamped, copyable file — defeating both the
   no-download rule and the burned-in watermark. **Fix applied:** both files
   now state stamped bytes only, no signed/public URL, no download
   disposition, fail closed on stamp failure.
2. **High — `docs/PORTAL-CONTRACT.md` (edge functions, client services,
   routes):** the primary sections still described the v1 product (separate
   student-login shape with "staff must use staff login", `/login` with a
   "Council login" toggle, `/` → `/library` for everyone, council tabs
   without Overview, no `signIn`/`getStats`/`PortalStats`), while the v2
   section at the bottom described the opposite. An implementer reading
   top-down could build the wrong login or routing. **Fix applied:** the
   primary sections now state the v2 behaviour canonically (one form
   `{email, secret, full_name?}` with `access_code` as a legacy alias,
   generic 401 including missing-name, role in the success response,
   redirect by role, Overview as first council tab, library section tabs
   with exact labels/kinds, `signIn` plus `studentLogin`/`staffLogin`
   wrappers, `getStats`); the v2 summary section is retained and now agrees
   with the body.
3. **High — `CLAUDE.md` (migrations rule):** said the new project uses
   "only `supabase/migrations/100_student_portal.sql`". Migration 101
   (`login_events`, `record_login`, `portal_stats`) is required for the
   overview and sign-in recording; following the old rule breaks the
   Overview tab. **Fix applied:** rule now requires 100 + 101 and says why.
4. **Medium — `CLAUDE.md` (SECURITY DEFINER rule):** said such functions are
   revoked from `public, anon, authenticated` and granted only to
   `service_role`. That is wrong for `is_owner`/`is_staff`/
   `is_active_student` and `portal_stats()`, which the contract grants to
   `authenticated`; revoking them breaks RLS document visibility and the
   overview. **Fix applied:** wording now splits service-role-only helpers
   from the authenticated helpers.
5. **Medium — `docs/PORTAL-CONTRACT.md` (mock mode):** said mock
   `getDocumentAccess` "returns a `blob:` URL of that PDF", contradicting
   the viewer rules ("pass `{ data }` to `getDocument`", no object URL) and
   the `DocumentAccess { data: ArrayBuffer }` type. A `blob:` URL is one
   property-click from a download. **Fix applied:** mock mode now returns the
   stamped `ArrayBuffer` payload like real mode.
6. **High — `scripts/e2e-local.mjs` (stamp verification):** the check
   `raw.includes("Licensed") || stamped.getSubject().includes("Licensed")`
   was tautological — the Subject metadata is `Licensed to <email>` by
   construction, so the check passed even if the per-page footer/diagonal
   watermark were missing entirely; it also dereferenced `getSubject()`
   without a null guard. **Fix applied:** replaced with header assertions
   (`X-Watermark` JSON name+email, `X-Doc-Kind`, `Cache-Control: no-store`,
   no attachment disposition), metadata assertions (title unchanged,
   Subject, Keywords `portal-stamp`, Producer `EduSphere`), and a content
   check that extracts text from raw + FlateDecode-inflated streams and
   requires `Licensed to`, the student name and the student email in the
   PDF content itself.
7. **High — `scripts/e2e-local.mjs` (missing coverage):** the script never
   exercised the actual one-form student sign-in `{email, secret, full_name}`
   (only the legacy `access_code` shape), never tested that a non-staff email
   without a full name gets the same generic 401 (the anti-enumeration
   requirement), and never asserted the error *body* for a wrong staff
   password. A regression that broke the real `Login.tsx` payload shape
   would have passed. **Fix applied:** added all three checks, with exact
   generic-error body assertions; the legacy alias is still tested.
8. **High — `scripts/e2e-local.mjs` (missing coverage):** only a `past_exam`
   document was uploaded, so the Mock exams and Student council summaries
   sections (`mock_exam`, `guide`, `notes`, `other`) had no backend coverage,
   and `documents_by_kind` was never asserted. **Fix applied:** the script
   now uploads one document of each remaining kind, asserts the student can
   list all of them, and asserts every `documents_by_kind` count in the
   overview.
9. **High — `scripts/e2e-local.mjs` (weak overview assertions):**
   `portal_stats` was only checked for field *types*, and only *before* any
   student existed. The owner's overview requirement (number of students,
   logins) was therefore unproven. **Fix applied:** after student sign-ins
   and a document view, a second assertion requires `students_total`/
   `students_active >= 1`, `logins_today`/`logins_7d >= 1`, `views_7d >= 1`,
   per-kind document counts, and a recent-logins entry for the student with
   role `student`.
10. **High — owner hidden (`docs/PORTAL-CONTRACT.md` overview + CLAUDE.md +
    `scripts/e2e-local.mjs`):** as specified, `portal_stats().recent_logins`
    (staff-readable) would show the owner's email and `owner` role to any
    council member the moment the owner signed in once — the hidden owner
    would be revealed by the council's own Overview tab. The script also
    never tested `list_council`/`remove_council` authorisation or that the
    owner is absent from the council list. **Fix applied in docs:** the
    contract now requires `recent_logins` to exclude owner-role rows for
    non-owner staff callers (shape unchanged; owner callers see all), and
    CLAUDE.md states the rule. **Fix applied in e2e:** owner-only
    `list_council`/`remove_council` checks (council gets 403), owner absent
    from the council list, removed council disappears, and council-callers'
    `recent_logins` contain no owner row/email. **Not fixed here (SQL):**
    filtering inside `portal_stats()` lives in migration 101, which this
    auditor does not own and must not edit; the DB owner must implement the
    caller-based filter (new additive migration) — the new e2e assertion
    will fail until they do, which is the point.
11. **Medium — `scripts/e2e-local.mjs` (download prevention coverage):**
    only direct bucket `download()` was tested. Nothing proved a student
    cannot mint a signed URL or upload, that an unauthenticated
    `get-document` call is refused, or that the response is not sent as a
    download. **Fix applied:** added `createSignedUrl` denial, upload
    denial, no-session `get-document` refusal, council `get-document`
    success, and the header checks in finding 6.
12. **Medium — `scripts/e2e-local.mjs` (crash-safety and false passes):**
    sign-in results were dereferenced (`ownerSession.session.access_token`)
    after a failed login, crashing the harness with a TypeError instead of a
    FAIL line; created users/documents/codes were only cleaned up on the
    happy path (and in an order that the `documents.uploaded_by` FK would
    reject after a mid-run failure); the local-URL guard was an unanchored
    regex an attacker-shaped URL like `http://127.0.0.1.evil.test` would
    pass — dangerous for a script that deletes users; the
    `access_codes_public` check passed vacuously on an empty array.
    **Fix applied:** session guards that throw a labelled error into a
    top-level catch, tracked creation sets with best-effort cleanup in
    `finally` (documents → storage → users → access code), hostname
    allowlist via `new URL`, and a non-vacuous code-list assertion
    (new code present by id, no `code_hash` on any row).
13. **Low — `scripts/e2e-local.mjs` / `CLAUDE.md` (rerun flakiness):**
    repeated runs on the same local stack accumulate against the 30/hour
    per-IP login limit, after which correct 401 expectations start failing
    with 429. Weakening the assertions to accept 429 would hide real
    regressions. **Fix applied (documentation only):** the script header and
    CLAUDE.md now require a fresh local stack and explain why; assertions
    stay strict.
14. **Low — `CLAUDE.md` (commands):** no mention of the e2e script, and the
    mock-mode env syntax was Unix-only. **Fix applied:** added the
    `node scripts/e2e-local.mjs` row (local stack only) and the PowerShell
    env form. The outdated "never executed" bullet now points at the local
    e2e run while keeping the first-deploy caution.
15. **Medium — `src/pages/Library.tsx` (not owned, not fixed here):**
    course selection compares course *name* only (`course === row.course`),
    ignoring semester/track. The same course name in two tracks/semesters
    renders both chips as selected, and the course filter (name only, per
    `DocumentFilters.course`) mixes documents across semesters/tracks — a
    student in LS1/French can be shown the LS2/English namesakes. Handed to
    the Library owner: key selection by (semester, track, course) or reset
    ambiguity in the filter contract. Related low-severity note for the same
    owner: `parseSemester` accepts only LS1–LS3 while the DB contract allows
    `LS1`–`LS9`; confirm whether three semesters is a product decision, and
    if so write it into the contract. Verified-good in this file: the three
    section tabs carry the exact owner labels (Previous exams / Mock exams /
    Student council summaries), the kind mapping matches the contract
    (summaries = guide+notes+other), filters apply inside the active
    section, and the tablist implements roving tabindex with arrow/Home/End
    keys.
16. **Low — `src/pages/Login.tsx` / `src/App.tsx` (not owned, not fixed
    here):** verified against the product checklist — one sign-in form
    (email, secret with visibility toggle, full-name with "Students: enter
    your full name. Council: leave empty" hint), role-based redirect helpers
    (`student → /library`, `council`/`owner → /council`) used by both the
    login page and `App.tsx`'s `RootRedirect`/`LoginRoute`, generic server
    error surfaced via `role="alert"`, open-redirect guard on any `next`
    path. One residual: client-side, an empty/short full name is never a
    field error (validation only checks > 80 chars), so a student who omits
    it gets the server's generic 401 rather than a field-level message. That
    is largely forced by the anti-enumeration rule (the client cannot know
    whether the email is staff without leaking it), so no behaviour change
    is requested beyond what the Login owner already chose; recorded here as
    accepted, with the server message as the student's only signal.
17. **Low — coverage limit of `scripts/e2e-local.mjs` (documented, not
    fixed):** the script is a backend harness; it cannot prove the viewer's
    second canvas/CSS watermark layer, the mobile fit-to-width/pinch
    behaviour, or the print/context-menu blocks in `DocumentViewer` /
    `WatermarkedPdf`, and it exercises upload/delete through raw
    Storage/PostgREST calls rather than `portalApi.uploadDocument`'s
    cleanup-on-insert-failure path. Those remain covered only by the mock
    service tests and manual QA by their owners; the contract text for them
    was verified consistent (findings 1, 2, 5) but no automated proof is
    added here.
