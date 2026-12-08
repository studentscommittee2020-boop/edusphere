# A09 — Deployment config & runbook audit

Scope: `public/_headers`, `public/_redirects`, `wrangler.toml`,
`.env.example`, `docs/DEPLOY-CLOUDFLARE-SUPABASE.md`,
`supabase/config.toml`, audited against the build contract (v2
included: unified sign-in, role redirects, library sections,
`login_events`/`portal_stats()`, stamped-bytes document delivery with
no signed URL) and the `package.json`/`vite.config.ts` in context.
Headless audit: no commands were run; items below are document/code
defects with fixes applied to the owned files, not live verifications.

1. **High — `.env.example` + runbook step 4: the pepper secret has no
   variable name and is never set.** The template described an
   HMAC pepper for `student-login` but the
   `STUDENT_PASSWORD_PEPPER=…` line itself was missing, and the
   runbook generated the pepper with `openssl` then only ran
   `supabase secrets set ALLOWED_ORIGIN=…`. A deployer following both
   files verbatim ships functions with no pepper (or sets an unused
   secret under an guessed name) and every derived-password student
   login fails. Fix applied: named placeholder line restored in
   `.env.example`; runbook step 4 now greps the function code for the
   exact name before setting it, sets `STUDENT_PASSWORD_PEPPER` from
   the vault, and the go-live checklist has a tick for it. Note the
   contract's required-env list does not name the pepper, so the grep
   preflight is load-bearing: if the code reads a different name, code
   owner must align code/template/runbook first.

2. **High — runbook migrations: 101 was missing everywhere.** Steps 2
   and 9 and the checklist applied/verified only
   `100_student_portal.sql`; `login_events`, `record_login()` and
   `portal_stats()` (v2) were never mentioned. Following the runbook
   produced login functions whose success path records into a missing
   table and a council Overview tab that errors. Fix applied: steps 2,
   5, 9, 11 (new Overview expectations in test 10), 13 and the
   troubleshooting map now require both migrations, verify
   `login_events` RLS, `portal_stats`/`record_login` presence and that
   `access_codes_public` has no `code_hash` column, and warn that the
   SQL-Editor dashboard route does not record migration history (do
   not `db push` blindly afterwards).

3. **High — runbook document delivery: signed-URL model is stale.**
   Steps 1–2, smoke test 12 and troubleshooting all described
   60-second signed URLs from `get-document`. The contract's final
   `get-document` downloads the object server-side, stamps the PDF per
   student and returns bytes (fail-closed 500 otherwise); "no signed
   URL is ever handed to the browser." Fix applied: halt condition,
   smoke test 12 (network response shape, anonymous direct storage
   denied, per-user stamp identity in test 5) and troubleshooting
   rewritten accordingly; expiry language removed.

4. **High — runbook smoke/troubleshooting: revoked students do not get
   a 403.** Test 9 and the troubleshooting map promised
   "Access revoked…" (403) on login. The contract returns the same
   generic 401 `Invalid name, email or access code` for every failure
   in v2 (including revoked students), specifically so accounts cannot
   be enumerated. Fix applied: test 9 now expects the generic 401 plus
   denied document access, with status confirmed in the council UI;
   troubleshooting now lists revoked as one of the generic-401 causes.

5. **Medium — runbook v1 sign-in shape: student form + "Council login"
   toggle, no role redirects, no library sections, no Overview.**
   Step 3, smoke tests 1/4/10 and the checklist described the pre-v2
   two-form login. V2 is one unified form, role-based landing
   (student → `/library`, council/owner → `/council`), library section
   tabs (Previous exams / Mock exams / summaries) and the
   `portal_stats()` Overview as first council tab. Fix applied: all
   affected steps/tests/checklist rewritten; test 4 checks section
   categorisation, test 10 checks redirects + Overview data.

6. **Medium — `public/_headers`: HTML `no-store` only matched the
   literal `/index.html` path.** Cloudflare Pages selects `_headers`
   rules by request URL, but SPA rewrites serve the shell at `/`,
   `/login`, `/library`, `/doc/:id`, etc. — none of which match
   `/index.html`. The file's own stated goal (never cache the shell
   after a deploy) therefore failed on every deep link. Fix applied:
   `Cache-Control: no-store` added to the `/*` block so every shell
   route is no-store, with the more-specific `/assets/*` immutable
   rule retained for fingerprinted assets; smoke test 13 now probes
   headers on a deep-link route. The stale "signed-URL logic" comment
   was also corrected.

7. **Medium — `public/_headers` CSP vs pdf.js:** `script-src 'self'`
   lacked `'wasm-unsafe-eval'`, which Chromium requires to compile
   the WebAssembly image decoders pdfjs-dist ships (JPX/JBIG2 —
   exactly what scanned exam PDFs contain); `connect-src` also lacked
   `blob:`, needed when pdf.js loads/fetches its blob-based worker
   data (and the mock-mode stamped bytes). `worker-src 'self' blob:`
   was already correct and is unchanged. Fix applied: both tokens
   added; no `'unsafe-eval'` granted.

8. **Medium — `ALLOWED_ORIGIN` was documented as a single origin to
   replace.** `.env.example` said "the exact deployed origin" and
   runbook step 8 substituted the custom domain for `pages.dev`. The
   contract defines a comma-separated **list**; replacing it breaks
   every user still on the old origin at cutover, and neither file
   mentioned the localhost origin needed to preview against deployed
   functions. Fix applied: list syntax (no trailing slash/spaces),
   append-don't-replace cutover keeping both origins, apex/`www`
   only if actually serving, and temporary localhost
   (5173 dev / 4173 preview) guidance in both files.

9. **Medium — runbook step 10 contradicted itself on code rotation
   and offered an unsupported delete.** Item 3 said disabling a code
   does not revoke sessions until expiry; the closing paragraph said
   students lose access at their next request and claimed random
   internal passwords/"no password secret", contradicting step 4's
   pepper model in the same document. "Disable (or delete)" also
   exceeds the contract (`staff-admin` has no delete action;
   `students.access_code_id` references the row). Fix applied:
   rewritten to disable-only via UI, fresh logins denied immediately,
   existing-session behaviour to be established by an explicit smoke
   test rather than promised either way, individuals handled via
   Revoke, and an explicit "do not rotate the pepper as part of code
   rotation" note.

10. **Medium — runbook step 4: "`supabase secrets list` — names only"
    is unsafe advice.** Depending on CLI version that command prints
    secret values; instructing operators it does not invites
    service-role/pepper values into screenshots and evidence logs.
    Fix applied: runbook now warns the output may contain values
    (UNVERIFIED per version), restricts it to a private terminal, and
    requires names-only in the evidence record.

11. **Medium — runbook gaps that let a broken deploy ship silently:**
    no CLI-auth prerequisite (`supabase login` / `wrangler login`
    before link/deploy), no clean-tree/commit recording even though
    both deploys ship the working tree, no verification that `.env`
    is actually git-ignored, no exact Git-integration build settings,
    and no negative test that production is not running mock mode
    (`VITE_PORTAL_MOCK=1` ships seeded demo council/owner credentials
    and would pass superficial smoke tests as "council login works").
    Fix applied: safety gate items 4–6, step 0 prerequisites, step 7
    exact build command/output/root and localhost-CORS note, mock
    credentials must fail in smoke test 3, rollback for mock-mode
    misbuilds in step 12, checklist updated.

12. **Medium — runbook step 6 bootstrap code warning was ineffective.**
    It warned about shell history for a literal code pasted into the
    SQL Editor, whose text persists in editor history/database logs.
    Fix applied: bootstrap code is now explicitly single-use — disable
    the bootstrap-labelled code via the UI once reachable and issue
    the real code through the UI.

13. **Low — `wrangler.toml` comment only warned about the service-role
    key.** A deployer could reasonably put `ALLOWED_ORIGIN` or the
    pepper in Pages variables believing the static site needs them;
    neither does anything there and both leak configuration. Fix
    applied (comment only, no values/behaviour changed): all three
    Supabase-side secrets are now called out as never to be set in
    Pages config, plus the Git-integration build settings to keep in
    agreement with the runbook. Also fixed in passing: runbook
    convention typo `<-pages-origin>` → `<pages-origin>`.

14. **Reviewed, no change — `public/_redirects`.** `/* /index.html 200`
    is the correct SPA rewrite: without a force flag, Cloudflare Pages
    serves an existing static asset first, and the fallback is what
    makes React Router deep links work. Returning the shell (200) for
    a genuinely missing asset is the standard SPA trade-off; the
    tempting "fix" (a 404-status rewrite to the shell under `/assets/*`)
    would serve HTML with the `/assets/*` immutable cache header
    attached. Left as-is; the `_headers` no-store change (finding 6)
    removes the stale-shell half of the risk.

15. **Reviewed, no change — `supabase/config.toml`.** `verify_jwt`
    flags match the contract exactly (`student-login` false; the two
    JWT-requiring functions true, with in-handler role checks), no
    other keys are required for these functions, and the
    `project_id` comment already warns to link with
    `--project-ref`. No functional defect found; file not re-emitted.
