# Deploying EduSphere Student Portal — Cloudflare-only runbook

Exact runbook for first go-live and repeat deploys on the v5 stack:
**Cloudflare Pages (static SPA) + Pages Functions (`/api/*`, same origin) +
D1 (SQLite) + R2 (private PDF bucket). There is no Supabase component in the
runtime anymore** — `supabase/` is kept only as a behavioural reference
until the port is verified, then archived. Do not deploy it.

Steps tagged **[OWNER LOGIN REQUIRED]** must be performed or witnessed by
the account owner with their own Cloudflare login. Never ask the owner to
share credentials; secrets go into the team password vault.

Conventions:

- Run every command from the repository root on a recorded commit
  (`git rev-parse HEAD`, `git status --short` — expect clean, or record diff).
- `<D1_NAME>` / `<D1_ID>` — values from `wrangler d1 create` (step 2).
- `<pages-origin>` — `https://edusphere-student-portal.pages.dev` until a
  custom domain replaces it.
- `UNVERIFIED` — a dashboard label, quota, or CLI flag that must be
  re-confirmed against the live dashboard / `--help` output on deploy day.
  This runbook invents no quotas. Where a script alias (`npm run cf:*`) is
  named, the underlying `wrangler` command is given as the fallback.

Safety gate (every production change, hotfix included):

1. Confirm the change with the owner before anything destructive.
2. Confirm a restorable backup exists before schema/storage changes (step 12).
3. State the rollback trigger before deploying: smoke-test failure, or a
   sustained spike in 5xx / failed sign-ins after release.
4. Never force-push. Never commit `.dev.vars`, `.env`, or any secret. Verify
   before building: `git check-ignore -v .dev.vars` must print a rule and
   `git ls-files --error-unmatch .dev.vars` must fail.
5. The production build must have `VITE_PORTAL_MOCK=0`. Mock mode ships
   seeded demo credentials (`council@example.com`, `owner@example.com`) in
   the client bundle — a mock production build is an unauthenticated
   staff-login hole. Smoke test 3 is the gate that proves it off.

---

## 0. Prerequisites

- Node.js + npm (`npm ci`, `npm run build` = typecheck + `vite build`).
- Wrangler, authenticated as the owner **[OWNER LOGIN REQUIRED]**:

  ```bash
  node -v && npm -v
  npx wrangler --version
  npx wrangler whoami        # expect the owner account (UNVERIFIED exact output)
  git status --short         # expect: clean
  ```

- An active **Workers Paid** plan on that account **before** go-live
  (step 1). Pages, D1, and R2 are created under the same account.
- A password-vault entry ready to receive everything created below:
  `SESSION_SECRET`, `ACCESS_CODE_PEPPER`, the owner portal password, the
  first access codes, and — only if the bot check is enabled — the
  Turnstile secret.

## 1. Plan and cost note — read before creating anything

**Budget: one Workers Paid plan, about 5 USD per month, covers the peak of
about 2,000 students.** That is the whole platform bill at launch size:
Pages hosts the SPA, Pages Functions are the API, D1 is the database, R2
holds the privately stored PDFs, and R2/Pages serving has no per-GB
internet egress fee (the driver that made the old Supabase design
egress-bound). D1/R2 usage beyond the plan's included allowances is billed
per the dashboard pricing — read the current numbers on deploy day and
record them in the evidence log (`UNVERIFIED` here by design; see
`docs/SCALING.md` for the cost model).

**What the free tier cannot do, and why production must not run on it:**

- **CPU time.** Every document open stamps a PDF with pdf-lib inside the
  Function, and every staff sign-in runs PBKDF2-SHA256 at 210,000
  iterations. Both need orders of magnitude more CPU than the free
  tier's small per-request CPU allowance, so on free they are killed or
  error out under load — students would see opens and staff sign-ins fail
  exactly in exam week, when the load peaks all at once.
- **Request volume at peak.** At ~2,000 students the portal is bursty:
  sign-ins, library lists, a grant call plus an open call per document,
  and batched tracking events concentrate into exam periods. The free
  tier's daily request allotment is sized for hobby projects, not a
  cohort; Paid raises it to a level this design fits into.
- **Consequence, not a preference:** run free only for a short local/
  preview check. Term-time production on free means failed opens and
  failed sign-ins under load, with no code change able to fix it — the
  fix is the Paid plan. The account owner keeps the plan paid; name that
  person in the go-live checklist.

## 2. Create the D1 database and R2 bucket **[OWNER LOGIN REQUIRED]**

```bash
npx wrangler d1 create edusphere-portal
# copy database_name, database_id from the output into wrangler.toml (step 3)

npx wrangler r2 bucket create edusphere-library
# enabling R2 may ask for a payment method on the account even while usage
# is inside the included allowance (UNVERIFIED — dashboard wording)
```

Verify what was created, and that the two objects are distinct:

```bash
npx wrangler d1 list
npx wrangler r2 bucket list
```

Record `<D1_NAME>`, `<D1_ID>`, and the bucket name in the vault/evidence
log. **Never** create a public bucket: students must never receive an R2
URL of any kind. The only path bytes take to a browser is
`POST /api/documents/grant` then `POST /api/documents/open`, which returns
per-request stamped PDF bytes with `Cache-Control: no-store`.

## 3. Configure `wrangler.toml` and local secrets

`wrangler.toml` (committed; names and IDs only — never secret values):

```toml
name = "edusphere-student-portal"
pages_build_output_dir = "dist"
compatibility_date = "<date chosen by c01; confirm it exists>"
compatibility_flags = ["nodejs_compat"]

[[d1_databases]]
binding = "DB"
database_name = "<D1_NAME from step 2>"
database_id = "<D1_ID from step 2>"
migrations_dir = "migrations"

[[r2_buckets]]
binding = "LIB"
bucket_name = "edusphere-library"
```

The binding names `DB` and `LIB` are contract (v5.10 `Env`); if the
committed file disagrees with this snippet, fix the file to match the
snippet — do not rename bindings in code to suit a stale config.

Local development uses `.dev.vars` (copy `.dev.vars.example`, then fill in
local-only random values; the file is gitignored — verify per the safety
gate). Production secrets are never put in `wrangler.toml` or any `VITE_*`
variable.

## 4. Set production secrets **[OWNER LOGIN REQUIRED]**

Generate two **distinct** values (32+ random bytes each), store both in
the vault first, then set them interactively — never pass a secret as a
command-line argument (it lands in shell history and the process list):

```bash
openssl rand -base64 48     # once for SESSION_SECRET, once for ACCESS_CODE_PEPPER

npx wrangler pages secret put SESSION_SECRET --project-name edusphere-student-portal
npx wrangler pages secret put ACCESS_CODE_PEPPER --project-name edusphere-student-portal
npx wrangler pages secret put ENVIRONMENT --project-name edusphere-student-portal
# type: production
```

| Secret | Rotation consequence (not casual) |
|---|---|
| `SESSION_SECRET` | Rotating invalidates every live session; all users sign in again. Planned maintenance only. |
| `ACCESS_CODE_PEPPER` | Personal codes are stored only as `hex(HMAC_SHA256(pepper, upper(trim(code))))`. Rotating the pepper makes every stored personal-code lookup stop matching — all personal codes must be reissued in a planned cutover. Never rotate it alone or mid-term. |
| `TURNSTILE_SECRET` (optional, step 4.1) | Ordinary rotation; see below. |

Note: do **not** set `OWNER_PASSWORD_HASH` as a Pages secret unless the
deployed code reads it — the v5.10 `Env` type has no such field. The owner
account is created by `scripts/bootstrap-owner.mjs` (step 6), not by an
env var and not by any `/api/setup/*` route (none exists).

### 4.1 Optional: Turnstile bot check on sign-in

Decide explicitly, and record the decision:

- **Off (default):** `TURNSTILE_SECRET` unset, `VITE_TURNSTILE_SITE_KEY`
  unset. No widget renders; sign-in is unchanged.
- **On:** create a Turnstile widget for the portal domain(s) in the
  Cloudflare dashboard **[OWNER LOGIN REQUIRED]**, then set **both**:
  - server: `npx wrangler pages secret put TURNSTILE_SECRET --project-name edusphere-student-portal`
  - client (build-time, public site key): `VITE_TURNSTILE_SITE_KEY` for the
    build environment (step 8).

  The two must be set together or not at all: a site key with no secret
  renders a widget whose tokens are never checked; a secret with no site
  key makes every real sign-in fail. When on, the login form blocks submit
  until a token exists, the Function verifies it at
  `POST https://challenges.cloudflare.com/turnstile/v0/siteverify`, and a
  failure returns the same generic sign-in error (logged as `bot_check`).
  Confirm the shipped `public/_headers` CSP permits
  `https://challenges.cloudflare.com` (script + frame) — smoke test 18.
  Locally, omit `TURNSTILE_SECRET` from `.dev.vars` unless specifically
  testing the widget; `scripts/e2e-cloudflare.mjs` mints no tokens.

## 5. Apply D1 migrations (local rehearsal first, then remote)

Migrations live in `migrations/` (`0001_init.sql`, then numbered files) and
are applied in filename order. Rehearse locally against the same files
before touching the remote database:

```bash
# local (SQLite state under .wrangler/state)
npx wrangler d1 migrations apply <D1_NAME> --local
# or: npm run cf:migrate:local

# remote production database — only after the local rehearsal passes
npx wrangler d1 migrations apply <D1_NAME> --remote
```

If the migrations CLI complains about the database argument, use the
database **name** from step 2 (not the binding `DB`) and check
`npx wrangler d1 migrations --help` for your version (`UNVERIFIED` flag
details). Never edit an already-applied migration file; fix forward with
a new numbered migration.

Verify the schema landed (adapt `--local`/`--remote` to the target):

```bash
npx wrangler d1 execute <D1_NAME> --remote \
  --command "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;"
```

Expect at least: `users`, `sessions`, `access_codes`, `students`,
`documents`, `document_views`, `delivery_grants`, `terms_acceptances`,
`login_events`, `user_devices`, `activity_events`, `login_attempts`
(plus `meta` if the retention-purge migration is present). An empty or
partial list means stop: do not deploy Functions against a database that
does not have the tables, or sign-ins will work while the audit trail,
terms, and grants are broken.

## 6. Bootstrap the hidden owner **[OWNER LOGIN REQUIRED]**

There is no owner-signup route and no dashboard user to create: the owner
is a `users` row with role `owner`, inserted by
`scripts/bootstrap-owner.mjs`, which computes the PBKDF2-SHA256 hash
(210,000 iterations) locally and writes it with `wrangler d1 execute`.
The plain password is read from a file path argument and is never printed
and never passed through wrangler argv.

1. Put the owner password in a file **outside** the repo, from the vault
   (for example a private temp file), with the strictest permissions
   your OS offers. Never use `echo`/argv to hand it to the script.
2. Run the script exactly as its header documents — a password-file path
   argument, with its documented local/remote selector if it has one.
   Read the target the script prints **before** confirming: `--remote`
   writes production; a local run writes only the `.wrangler/state`
   rehearsal database. Confirm the invocation from
   `node scripts/bootstrap-owner.mjs --help` / its header on deploy day
   and record the exact (secret-free) command in the evidence log.
3. Verify exactly one owner exists and no hash is echoed:

   ```bash
   npx wrangler d1 execute <D1_NAME> --remote \
     --command "SELECT email, role FROM users WHERE role = 'owner';"
   ```

4. Delete the password file. The password itself lives only in the vault
   and with the owner. Session secret and pepper are unrelated
   credentials; the owner never shares the Cloudflare account password
   with council members.

## 7. Local rehearsal (recommended before first remote deploy)

```bash
cp .dev.vars.example .dev.vars   # fill with LOCAL random secrets, ENVIRONMENT=local
npx wrangler d1 migrations apply <D1_NAME> --local
node scripts/bootstrap-owner.mjs <LOCAL_PASSWORD_FILE>   # per script header, local target
npm run build
npm run cf:dev
# fallback: npx wrangler pages dev dist --d1=DB --r2=LIB --port 8788 --persist-to .wrangler/state
```

Open `http://127.0.0.1:8788`, sign in as the local owner, upload one small
test PDF, and open it as a test student. Then run the end-to-end suite
against this server: `node scripts/e2e-cloudflare.mjs`
(`UNVERIFIED: <exact coverage> — see the script header; record the commit
and date it was run at`). A bare `npm run dev` (Vite only) serves the UI
without `/api/*`; use it only for mock-mode UI work
(`VITE_PORTAL_MOCK=1`), never as evidence the API works.

## 8. Build

Set build-time variables first. Production requires
`VITE_PORTAL_MOCK=0`; `VITE_TURNSTILE_SITE_KEY` only when the bot check is
on (step 4.1). There are **no** `VITE_SUPABASE_*` variables anymore and no
server secret may ever be a `VITE_*` value (`VITE_*` is baked into the
public bundle at build time — changing it does nothing until rebuild).

```bash
npm ci
npm run build        # typecheck + vite build -> dist/
git rev-parse HEAD   # record with the deployment id below
```

Previewing with `npm run preview` checks the static bundle only; it has
no Pages Functions. For a full-stack local check use step 7.

## 9. Deploy to Cloudflare Pages **[OWNER LOGIN REQUIRED]**

```bash
npx wrangler pages deploy dist --project-name edusphere-student-portal
# or the alias added by c08: npm run cf:deploy
```

`wrangler pages deploy` publishes the built SPA **and** compiles the
repo-root `functions/` directory into the deployment's Pages Functions —
one deploy ships frontend and API together, which is why rollback
(step 14) is a single deployment switch. Record the deployment URL and
deployment ID from the output; that ID is the rollback target.

Confirm the shipped headers/redirects are live: `public/_headers` (CSP
with `frame-ancestors 'none'`, pdf.js `worker-src 'self' blob:` and
`'wasm-unsafe-eval'`, HSTS, `no-referrer`, immutable `/assets/*`,
`no-store` on the HTML shell) and `public/_redirects` (`/* /index.html
200`). Two probes distinguish a real deploy from a misroute:

```bash
curl -sI https://<pages-origin>/library | head -20
# deep link must be the app shell with Cache-Control: no-store, not a 404

curl -s -i https://<pages-origin>/api/me
# must be JSON 401 {error:...} with Cache-Control: no-store — if you get
# index.html here, functions/ was not deployed with this build: stop.
```

### Custom domain **[OWNER LOGIN REQUIRED]**

Pages project → Custom domains → set up `<portal-domain>` and follow the
DNS instruction shown (CNAME to `edusphere-student-portal.pages.dev` when
DNS is on Cloudflare; labels `UNVERIFIED`). Wait for **Active** with a
valid certificate. Because the API is same-origin, **no origin/CORS list
needs updating** (the old Supabase `ALLOWED_ORIGIN` step is gone) and
session cookies are `Secure` automatically on HTTPS. If Turnstile is on,
add the custom domain to the widget's allowed domains in the dashboard
(step 4.1). Re-run the smoke tests against the custom domain, not
`pages.dev`.

## 10. Import an existing library (optional, `scripts/import-library.mjs`)

When the council already holds a folder of exam PDFs, import them through
the staff API instead of one-by-one uploads. The script signs in as the
owner (`POST /api/auth/signin`), captures the HttpOnly session cookie, and
uploads each manifest row via `POST /api/staff/documents` at concurrency 4;
server-derived content keys make a re-run idempotent (HTTP 409 = skipped).

1. Back up first (step 12). Compress the source PDFs before importing
   (target a few MB each; 50 MB is a hard cap, not a normal size — see
   `docs/SCALING.md`).
2. Dry run — validates manifest, existence, sizes, and `%PDF-` magic; no
   sign-in, no upload, no credentials needed:

   ```bash
   node scripts/import-library.mjs <manifest.json> --dry-run
   ```

3. Rehearse against the local server (step 7) with
   `PORTAL_BASE_URL=http://127.0.0.1:8788` and the **local** owner
   credentials in the environment. Reconcile: valid rows vs.
   uploaded+skipped+failed vs. rows visible in the council Files tab.
4. Production import in a private terminal, owner-approved window.
   Credentials come from the environment only — never argv, never chat:

   ```bash
   # POSIX shell
   PORTAL_BASE_URL=https://<portal-origin> \
   OWNER_EMAIL='<owner email>' OWNER_PASSWORD='<from the vault>' \
   node scripts/import-library.mjs <manifest.json> --concurrency=4
   ```

   ```powershell
   # PowerShell 5.1
   $env:PORTAL_BASE_URL = "https://<portal-origin>"
   $env:OWNER_EMAIL = "<owner email>"
   $env:OWNER_PASSWORD = "<from the vault>"
   node scripts/import-library.mjs <manifest.json> --concurrency=4
   Remove-Item Env:OWNER_PASSWORD, Env:OWNER_EMAIL
   ```

5. Reconcile production the same way (script counts vs. Files tab vs.
   source folder). Fix failures by re-running the import (already-imported
   files skip) or through the council UI — never hand-edit R2 keys or
   `documents.storage_path` in SQL. Keep the source folder as master
   copies outside the bucket.

## 11. Smoke tests (run against the real deployment target)

Run immediately after every deploy against the production URL — not just
locally. Capture actual output into the evidence log; an honest
`UNVERIFIED: <what and why>` beats an assumed pass. The deep API checks
(grant replay, velocity, device limits) are scripted in
`scripts/e2e-cloudflare.mjs` against `http://127.0.0.1:8788`; row 17 is
run there or by hand with dedicated test accounts — never against a real
student.

| # | Check | Expected |
|---|-------|----------|
| 1 | `GET /` signed out (browser) | Lands on `/login` after app boot; one unified sign-in form (email + secret; students also supply their full name). No separate council form or toggle. |
| 2 | `GET /library` signed out; deep link `/doc/<id>`; `GET /api/me` signed out | Browser redirects to `/login` (no blank page, no 404 — SPA fallback); `GET /api/me` is JSON 401 with `Cache-Control: no-store`, never HTML |
| 3 | Sign-in failures + mock probe | Wrong code, wrong staff password, and a name that does not match all return the **same** generic 401 `{"error":"We could not sign you in. Check your details and try again."}` and create no account. With Turnstile on, a bad/absent token fails with that same message. Signing in on production with the documented mock-only credentials (`council@example.com` / `owner@example.com`) must fail generically — if it succeeds, mock mode shipped: roll back (step 14) |
| 4 | Student sign-in, correct code | Lands on `/library`; sections are Previous exams (`past_exam`), Mock exams (`mock_exam`), Student council summaries (`guide`/`notes`/`other`); semester/track/course/exam-session filters work inside each section |
| 5 | Open a PDF as student (two-step) | Network shows **two** calls: `POST /api/documents/grant` then `POST /api/documents/open` returning `application/pdf` with `Cache-Control: no-store` and headers `X-Watermark`, `X-Doc-Title`, `X-Doc-Kind`, `X-View-Code`. Server-stamped watermark `"<full name> · <email>"` is in the PDF on every page plus the viewer canvas/CSS layer; footer and overlay show `Ref <8-char code>`; a second test student sees **their own** identity stamped, never the first student's. No download/print/new-tab button; Ctrl+P / Ctrl+S / right-click / drag / selection neutralised; print preview shows no content |
| 6 | Student hits `/council` or any `/api/staff/*` route | Denied by guard; API returns 403 (401 when signed out). A student session cookie must never satisfy a staff route |
| 7 | Council sign-in; upload a small test PDF | Lands on `/council`. File appears in the library under the chosen semester/track/course/kind/session; delete it again (D1 row and R2 object both gone). A non-PDF or >50 MB file is refused |
| 8 | Create access codes as council; disable one; try student sign-in | Personal, batch, and group creation each return the plain code(s) once (batch shows per-item created/failed). A personal code presented with a different email fails with the generic 401, as does a disabled code on fresh sign-in |
| 9 | Revoke a test student, then restore | Revoked: fresh sign-in fails with the same generic 401, **and document access on the already-issued session stops on the next request** (sessions are re-derived per request). Confirm state in the Students tab, not from error text. Restored: sign-in works again |
| 10 | Council Overview + owner hiding | Overview loads real stats (totals, 7-day logins/views, alerts/errors/devices counters, ≤20 recent sign-ins incl. your test sign-in). As council (not owner): owner never appears in recent sign-ins, activity, devices, or the Council accounts list; owner-only routes return 403 |
| 11 | Owner creates a council account; member signs in; owner removes it | Member lands on `/council`; after removal they cannot sign in, and any live session stops working on the next request |
| 12 | Delivery is stamped bytes, never a URL | In DevTools Network the document fetch is `grant` then `open` returning stamped bytes; there is no browser-accessible R2 URL. Reopening fetches a fresh grant and fresh bytes with a valid 60 s single-use grant — a replayed grant returns 403 `Open the document again.` |
| 13 | Headers on the live origin | On `/`, `/login`, `/library`: CSP `frame-ancestors 'none'` (with `worker-src 'self' blob:`), HSTS, `X-Content-Type-Options`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` for the HTML shell; `/assets/*` immutable. A cached shell after redeploy means this test failed — re-check `/library` |
| 14 | 360 px viewport + keyboard | No horizontal scroll; every control reachable with visible focus; form errors announced (`aria-live`); touch targets ≥ 44 px |
| 15 | Terms gate (fresh test student) | First document open is refused and the student lands on `/terms`; after checking the box and accepting ("I agree"), the same document opens. Staff open documents without accepting |
| 16 | View serials | Open the same document twice as a test student: the two `X-View-Code` headers, the two footer `Ref` lines in the PDF text, and the two viewer overlays all show **different** 8-character codes |
| 17 | Device allowance (test student only) | After a council "Reset devices": devices 1–3 sign in cleanly; the 4th and 5th sign in with the device-limit warning banner; the 6th distinct device in 30 days is refused (403 `device_limit`). Council reset from the student drawer restores sign-in |
| 18 | Turnstile (only if enabled in step 4.1) | Login renders the widget; submit stays disabled until a token exists; bad/absent token → generic error, logged in Activity as a failed login with reason `bot_check`. If disabled: no widget anywhere; record which mode production is in |
| 19 | Imported library (if step 10 was used) | Council Files counts match the import reconciliation (script uploaded+skipped vs. Files tab); one document per kind opens stamped in the viewer |

Troubleshooting quick map: sign-in always generic-401 → wrong/disabled/
expired code, email differs from the stored lowercase email, submitted
name does not match the stored name, a revoked student (same generic
error by design — confirm in the Students tab), a staff email presented
with an access code instead of that password, a personal code presented
with a different email than it was bound to, or (Turnstile on) a
missing/failed token. Personal codes all fail at once → `ACCESS_CODE_PEPPER`
changed or set under the wrong name: restore the vault value or reissue
codes; never "fix" lookups in SQL. `GET /api/me` returns HTML → functions
not deployed with the build (step 9 probe). 401 on every API call after
login → check the `es_session` cookie is being sent (`credentials:
same-origin`), the request URL is same-origin, and the session has not
expired (12 h); changing `SESSION_SECRET` logs everyone out by design.
`terms_required` on open → student has not accepted current terms (staff
are exempt — a staff hit means role resolution is wrong). `device_limit`
403 after valid credentials → too many devices in 30 days: council resets
devices from the student drawer; never tell the student to keep retrying.
`Open the document again.` → grant expired (60 s), already consumed, or
issued for a different user/document/device: reopen the viewer. 429
"opening documents very quickly" → velocity throttle (>15 distinct
documents per 10 minutes): wait a few minutes and check the linked
violation row in Activity before assuming abuse. Blank PDF → console CSP
errors, pdf.js worker returned HTML instead of JavaScript, or stamping
failed closed with 500 (by design it never returns the unstamped file).
Mock credentials work in production → `VITE_PORTAL_MOCK=1` was baked in:
roll back, fix the variable, rebuild, redeploy.

## 12. Backups and restore testing

Before every migration or bulk change, and at least once per term:

- Export D1. Confirm the exact flags for your wrangler version first
  (`npx wrangler d1 export --help`; `UNVERIFIED` here):

  ```bash
  npx wrangler d1 export <D1_NAME> --remote --output=backup-pre-deploy.sql
  ```

- Inventory the R2 bucket (keys + sizes) and keep the master source PDFs
  (step 10) outside the bucket. A restored database pointing at missing
  objects is not a restore.
- **The pepper is part of the backup.** `ACCESS_CODE_PEPPER` must be in
  the vault alongside every dump: without it, personal codes (stored only
  as HMAC lookups) cannot be verified on the restored database and every
  student needs a reissued code. `SESSION_SECRET` in the vault preserves
  live sessions across a restore; without it users simply sign in again.

Test the restore on a scratch project at least once before go-live:
create scratch D1/R2/Pages project, point a scratch checkout's
`wrangler.toml` at the scratch IDs (never overwrite production IDs
blindly), apply all migrations, load the dump, set the scratch secrets
(same pepper if restored personal codes must verify), bootstrap a scratch
owner (step 6), deploy scratch, import one PDF (step 10), and open it
stamped in the viewer. Record date + outcome; "backup exists, restore
UNVERIFIED" must be reported as such, never as verified.

## 13. Rotating codes and secrets

Normal code rotation (end of term, suspected leak): create replacement
codes (personal per student by default), hand each out offline, leave old
and new active during an announced cutover window, then disable the old
code in Access codes. There is no delete-code action; do not delete code
rows in SQL. Already-signed-in students are re-derived on every request,
so a disabled/expired code or revoked student stops working on the next
request — verify with test 9 rather than promising behaviour by analogy.

`ACCESS_CODE_PEPPER` and `SESSION_SECRET` rotations are the table in
step 4 — planned migrations with comms, never casual changes. Legitimate
device trouble (student replaced a phone) is **not** a rotation: council
opens the student activity drawer → "Reset devices", logged as a staff
action. `TURNSTILE_SECRET` rotation is ordinary: set the new secret, keep
the site key unless Cloudflare issued a new pair, smoke-test login once;
unsetting the secret turns the bot check off again.

## 14. Rollback

- **App + API together:** Cloudflare Pages → Deployments → previous
  deployment → Rollback. Instant, no rebuild; the previous deployment
  includes its Functions and its baked-in `VITE_*` values. This is the
  normal path, and the reason step 9 records the deployment ID.
- **Do not roll back across a migration boundary casually.** If the
  release included D1 migrations, pre-migration code may not understand
  the new schema and vice versa. Rolling back within the same schema
  version (older commit) is safe; crossing a migration means fix-forward
  or a planned restore (step 12) with explicit owner approval, accepting
  data loss since the backup.
- **Secrets:** reverting `TURNSTILE_SECRET` needs no redeploy. Reverting
  `SESSION_SECRET` logs everyone out (by design). Reverting
  `ACCESS_CODE_PEPPER` is only safe as a planned migration (step 13):
  codes issued under the new pepper stop working the moment you revert.
- Trigger rollback when smoke tests fail or post-deploy sign-ins/opens
  error at a sustained rate — do not debug forward on a broken portal
  during exam access.

## 15. Go-live checklist

Copy into the release record; tick only with evidence pasted beside it.

- [ ] Workers Paid active on the owner account (about 5 USD/month;
  step 1); billing owner named; current included quotas read from the
  dashboard and recorded (`UNVERIFIED` items resolved there, not here)
- [ ] D1 database and private R2 bucket created; IDs/names recorded and
  present in the committed `wrangler.toml` (`DB`/`LIB` bindings); no
  secret value in `wrangler.toml` (steps 2–3) **[OWNER LOGIN]**
- [ ] Production secrets set by name only recorded: `SESSION_SECRET`,
  `ACCESS_CODE_PEPPER` (distinct random values, vaulted with backups),
  `ENVIRONMENT=production`; Turnstile explicitly on (secret + site key)
  or explicitly off (both unset) — decision recorded (step 4)
- [ ] Migrations applied local-then-remote; table list verified on the
  remote database (step 5)
- [ ] Owner bootstrapped via `scripts/bootstrap-owner.mjs`; exactly one
  owner row verified without echoing any hash; password file deleted
  (step 6) **[OWNER LOGIN]**
- [ ] Local rehearsal passed and `scripts/e2e-cloudflare.mjs` run at the
  release commit, or marked `UNVERIFIED` with a dated plan (step 7)
- [ ] `VITE_PORTAL_MOCK=0` (and `VITE_TURNSTILE_SITE_KEY` iff Turnstile
  is on) for the build; no server secret in any `VITE_*` value (step 8)
- [ ] `wrangler pages deploy dist` succeeded; deployment ID recorded as
  the rollback target; `/api/me` probe returns JSON 401 (step 9)
- [ ] Custom domain Active with TLS, or `pages.dev` explicitly accepted;
  Turnstile allowed-domains updated if on (step 9) **[OWNER LOGIN]**
- [ ] First codes created through the UI (personal per student by
  default), shown once, vaulted, handed to each student offline (step 13)
- [ ] Library imported or uploaded and reconciled (script counts vs.
  Files tab vs. source files) if step 10 was used, exact secret-free
  command recorded
- [ ] Pre-change backup taken and located (D1 export + R2 inventory +
  vaulted pepper/session secret); restore tested on scratch or marked
  `UNVERIFIED` with a dated plan (step 12)
- [ ] Smoke tests 1–19 run against the production URL with actual output,
  incl. role redirects, terms gate, two-step grant delivery with
  distinct view serials, device-limit warn/refuse/reset on a **test**
  student, Turnstile mode, Overview with owner hidden, and mock
  credentials failing (step 11)
- [ ] Council accounts created individually by the owner; no shared
  council password; owner credential stays owner-only
- [ ] Monitoring: an external uptime check on the portal origin
  configured by the owner; support contact + rollback owner named for
  launch week
