# Deploying EduSphere Student Portal — Cloudflare Pages + Supabase

Exact runbook for first go-live and for repeat deploys. Follow it in
order. Steps tagged **[OWNER LOGIN REQUIRED]** need the project owner's
own Supabase / Cloudflare (and possibly registrar) account — do not ask
the owner to share credentials; the owner performs or witnesses those
steps directly and records secrets in the team password vault.

Conventions used below:

- Run every command from the repository root, on a recorded commit.
- `<PROJECT_REF>` — Supabase project ref (subdomain of the project URL).
- `<SUPABASE_URL>` — `https://<PROJECT_REF>.supabase.co`.
- `<OWNER_UUID>` — `auth.users.id` of the hidden owner account.
- `<OWNER_EMAIL>` — owner login email; never publish it to students.
- `<pages-origin>` — `https://edusphere-student-portal.pages.dev`
  until a custom domain replaces it.
- `UNVERIFIED` — a provider UI label, quota, or CLI flag that must be
  re-confirmed against the live dashboard / `--help` output on deploy
  day. This runbook deliberately invents no quotas or metrics.

Safety gate (applies to every production change, hotfix included):

1. Confirm the change with the owner before running anything destructive.
2. Confirm a restorable backup exists before schema or storage changes.
3. State the rollback trigger before deploying: smoke-test failure, or a
   sustained spike in 5xx / failed logins after release.
4. Never force-push, never commit `.env`, the service-role key, the
   access-code pepper, or the Turnstile secret. Before any build/deploy,
   verify `.env` is ignored and not tracked (`git check-ignore -v .env`
   prints a rule; `git ls-files --error-unmatch .env` must fail).
5. Record `git rev-parse HEAD` and a clean `git status --short` in the
   evidence log. Never deploy unrecorded local changes: frontend and
   Edge Function deploys both ship the working tree you run them from.
6. The production build must have `VITE_PORTAL_MOCK=0`. Mock mode ships
   seeded demo council/owner credentials in the client contract, so a
   production bundle built with mock mode on is an unauthenticated
   staff-login hole — smoke test 3 (step 11) is the gate that proves it
   off, before the deploy is announced.

---

## 0. Prerequisites

- Node.js + npm; project installs with `npm ci` and builds with
  `npm run build` (`tsc -b --force && vite build`). Use the Node version
  recorded from the last successful build in the evidence log.
- Supabase CLI and Wrangler available (check versions; flag formats
  below are UNVERIFIED against your installed versions):

  ```bash
  node -v
  npm -v
  supabase --version
  npx wrangler --version
  git status --short   # expect: clean, or the diff recorded in evidence
  ```

- CLI accounts authenticated **[OWNER LOGIN REQUIRED]**: `supabase
  login` and `npx wrangler login` by the owner (or scoped CI tokens held
  in the CI secret store). Without this, `supabase link`, secret
  setting, function deploys and Pages deploys below all fail at the
  first authenticated call.
- A password vault entry ready to receive, before anything is created:
  Supabase DB password, service-role key, owner password,
  `ACCESS_CODE_PEPPER` (step 4), first access codes (step 6), and —
  only if bot protection is enabled — the Turnstile secret (step 4).

## 1. Create the Supabase project **[OWNER LOGIN REQUIRED]**

1. Sign in at dash.supabase.com with the **owner's** account and create
   a new project (name e.g. `edusphere-student-portal`), choosing a
   region close to the students. Record `<PROJECT_REF>`, `<SUPABASE_URL>`,
   the DB password, the anon key, and the service-role key in the vault —
   values themselves never go into chat, tickets, or git.
2. **Plan for the peak: Supabase Pro, ~2,000 students.** The portal is
   designed to stay on Supabase **Pro** + Cloudflare Pages at the
   expected peak of about 2,000 students — no Cloudflare Worker and no
   R2 are part of this design. Choose the Pro plan before go-live rather
   than discovering free-tier limits mid-term. Note the current quotas
   that matter here (database size, storage, Edge Function invocations,
   egress, backup / point-in-time recovery) **from the dashboard on
   deploy day** and record them in the evidence log — do not plan
   capacity from numbers copied into any document; providers change
   them (UNVERIFIED exact values). The named owner is responsible for
   the plan staying active and paid.
3. **Free-tier warning — do not go live on free at this scale:** free
   projects can be paused after a period of inactivity (stated as
   7 days for this deployment; UNVERIFIED — confirm the current policy
   and exact grace period in the dashboard / pricing page on deploy day
   and write the confirmed value into the go-live evidence log in
   step 11). While paused, student login, uploads, and document access
   all fail until the owner restores the project from the dashboard.
   If a throwaway staging project is ever left on free, record who
   restores it and how students are told — production must not depend
   on that path.

## 2. Link the CLI and run migrations 100–107

Fresh project only: apply every portal migration in
`supabase/migrations/` in filename order, from
`100_student_portal.sql` through `107_abuse_controls.sql`. That range
includes `101_login_events_stats.sql` (the `login_events` table,
`record_login()` and the staff-only `portal_stats()` overview), the
v3 activity/device migrations (notably `104_activity_devices.sql`:
`user_devices`, `activity_events`, `record_login_device()`,
`log_activity()`, `abuse_flags()`, `error_summary()`, the document
audit triggers), and `107_abuse_controls.sql` (personal-code lookup
columns and helpers, `device_policy()` / `reset_user_devices()`,
`terms_acceptances` / `accept_terms()`, `delivery_grants`, per-view
view codes, and the velocity helper). The legacy migrations under
`supabase/legacy_migrations/` must **not** be applied to this project.
All migrations must land before the Edge Functions are deployed
(step 5): `student-login` records sign-ins and device rows,
`get-document` requires the terms and delivery-grant tables from 107,
`staff-admin` personal/batch codes require the 107 lookup columns, and
`track` requires the 104 activity tables — deploying the functions
against a database that only has migration 100 gives you working
logins with a broken audit trail, a broken overview, and no terms or
grant enforcement.

```bash
supabase link --project-ref <PROJECT_REF>
supabase migration list        # expect: no portal rows applied yet
supabase db push               # applies 100 through 107 in order
supabase migration list        # expect: 100, 101, ..., 107 all applied
```

Dashboard alternative (SQL Editor → paste each file in order → Run) is
acceptable for a first install, but the CLI path is preferred because
migration history stays truthful. Warning: the dashboard route does
**not** record migration history, so afterwards `supabase db push`
will try to re-apply 100–107 and fail on existing objects. If you used
the dashboard route, stop and have the DB owner reconcile migration
history before any later CLI push — never hand-edit objects and pretend
the files applied. If `db push` fails part-way, stop: fix forward with
a new migration.

Verify the schema against the contract (SQL Editor or `supabase db` SQL).
Note the SQL Editor runs privileged, so these queries prove objects
exist and are shaped correctly — they do **not** prove what the
`authenticated` role can do; the step-11 smoke tests prove client
access:

```sql
-- expect: access_codes, activity_events, delivery_grants, document_views,
-- documents, login_attempts, login_events, students, terms_acceptances,
-- user_devices, user_roles (all in public)
select tablename from pg_tables where schemaname = 'public' order by 1;

-- expect: one private row for bucket `library`, 50 MB, pdf only
select id, public, file_size_limit, allowed_mime_types
from storage.buckets where id = 'library';

-- expect: RLS enabled on every portal table above, including
-- activity_events, user_devices, terms_acceptances, delivery_grants
select relname, relrowsecurity from pg_class
where relnamespace = 'public'::regnamespace
  and relname in ('user_roles','access_codes','students','documents',
                  'document_views','login_attempts','login_events',
                  'user_devices','activity_events','terms_acceptances',
                  'delivery_grants')
order by 1;

-- expect: the v1/v2 helpers plus the v3/v4 functions exist
select proname from pg_proc
where pronamespace = 'public'::regnamespace
  and proname in ('is_owner','is_staff','is_active_student',
                  'verify_access_code','verify_access_code_lookup',
                  'find_user_id_by_email','touch_student_login',
                  'register_login_attempt','record_login','portal_stats',
                  'record_login_device','log_activity','abuse_flags',
                  'error_summary','purge_old_activity',
                  'code_allows_student','device_policy',
                  'reset_user_devices','new_view_code',
                  'current_terms_version','terms_status','accept_terms',
                  'student_terms_accepted','issue_delivery_grant',
                  'consume_delivery_grant','purge_delivery_grants',
                  'recent_distinct_docs')
order by 1;

-- expect: access_codes_public exposes id, label, active, expires_at,
-- created_at, max_students, bound_email, students_used ONLY —
-- never code_hash, never code_lookup, never a plain code
select column_name from information_schema.columns
where table_schema = 'public' and table_name = 'access_codes_public'
order by ordinal_position;
```

If the `library` bucket row is missing or public, halt — students must
never get direct storage access. Per the contract, `get-document`
(the service role) is the only reader of stored objects: it runs the
two-step grant flow, downloads the PDF, stamps it per requesting
student (including the per-view Ref code), and returns the stamped
bytes. No signed URL is ever handed to the browser. Fix the migration
(DB owner) and redeploy before continuing.

## 3. Create the hidden owner account **[OWNER LOGIN REQUIRED]**

The owner uses the same single sign-in form as everyone else (email +
secret; for staff accounts the secret is the account password) — there
is no separate owner UI and no staff-only form. The account is created
via the dashboard so the password is hashed by Supabase Auth, then
promoted by SQL:

1. Dashboard → Authentication → Users → Add user: `<OWNER_EMAIL>` with a
   long unique password (stored in the vault), email auto-confirmed
   (exact label UNVERIFIED — dashboard wording varies). Copy its UUID.
2. SQL Editor — insert the owner role row:

   ```sql
   insert into public.user_roles (user_id, role)
   values ('<OWNER_UUID>'::uuid, 'owner')
   on conflict (user_id) do update set role = excluded.role;

   -- verify: exactly one owner row, with the intended email
   select u.email, r.role, r.created_at
   from public.user_roles r
   join auth.users u on u.id = r.user_id
   where r.role = 'owner';
   ```

3. Hand-off rules: the owner credential lives only in the vault and with
   the owner personally. Council members get their own accounts created
   later by the owner (`create_council`); nobody else is ever given the
   Supabase dashboard password, which is a different credential from the
   portal owner login.

## 4. Set Edge Function secrets **[OWNER LOGIN REQUIRED]**

### 4.1confirm the exact pepper name the deployed code reads

Personal (per-student) codes are verified through a fast HMAC lookup:
the server computes `hex(HMAC_SHA256(ACCESS_CODE_PEPPER,
upper(trim(code))))` and matches `access_codes.code_lookup`. The
secret the code reads is **`ACCESS_CODE_PEPPER`** — confirm it against
the code and `.env.example` before setting anything; a secret set
under a name the code never reads is a silent no-login outage for
every personal code. If the code uses a different name, stop and have
the code owner align code, `.env.example`, and this runbook first:

```bash
grep -R "ACCESS_CODE_PEPPER" -n \
  supabase/functions/student-login supabase/functions/staff-admin \
  supabase/functions/_shared supabase/functions/get-document
# expect: hits in the personal-code paths (student-login lookup and
# staff-admin creation). No hit anywhere = name mismatch: do not proceed.
```

### 4.2 Generate and set `ACCESS_CODE_PEPPER` (required)

Generate once (32+ random bytes), store in the vault, and treat it as
unrotatable in normal operations (see step 10 for why: rotating it
invalidates every stored personal-code lookup, while shared bcrypt
codes are unaffected):

```bash
openssl rand -base64 48        # paste output into the vault first

# in a private terminal only, value taken from the vault:
supabase secrets set ACCESS_CODE_PEPPER="<value-from-vault>"
```

Use a freshly generated **production** value — do not copy the local
development pepper from `supabase/.env.local` into production, and the
local value must never be committed either. Set the pepper **before**
creating the first personal code (step 6): codes created while the
pepper is missing or wrong cannot be verified afterwards.

### 4.3 Optional: Turnstile bot check

When the Edge Function env var **`TURNSTILE_SECRET`** is set,
`student-login` requires a `turnstile_token` in the request body and
verifies it with Cloudflare's siteverify endpoint; failures return the
same generic sign-in error and are logged with reason `bot_check`.
When it is unset, no token is required and nothing changes. Decide
explicitly whether go-live enables it, and record the decision:

```bash
# only when enabling the bot check (owner's Cloudflare Turnstile keys):
supabase secrets set TURNSTILE_SECRET="<value-from-vault>"
```

`TURNSTILE_SECRET` is a server secret: it goes **only** to Supabase
Edge Functions — never to Cloudflare Pages variables and never in any
`VITE_*` value. Its public pair, `VITE_TURNSTILE_SITE_KEY`, is a
build-time client variable (step 7) and is safe to ship in the bundle.
The two must be set together or not at all: a site key with no secret
renders a widget whose tokens the server never checks, and a secret
with no site key makes real sign-ins fail the bot check.

Locally/e2e note: run the functions for `scripts/e2e-local.mjs`
**without** `TURNSTILE_SECRET` set (the script mints no tokens), but
**with** `ACCESS_CODE_PEPPER` set (personal-code checks need it).

### 4.4 Origins and injected secrets

```bash
supabase secrets set ALLOWED_ORIGIN="https://edusphere-student-portal.pages.dev"
```

`ALLOWED_ORIGIN` is a **comma-separated list** of exact origins (scheme
+ host, no trailing slash, no spaces), per the contract — every origin
actually in use must be listed. When a custom domain is attached
(step 8), **append** the new origin and keep the list containing both
origins during cutover; do not replace the list in one step, or users
still on the old origin get CORS failures. The same applies to apex vs
`www` if both serve the app. For a local preview/dev origin against
the deployed functions, append `http://localhost:5173` (dev) or
`http://localhost:4173` (preview) temporarily and remove it afterwards.

`SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` are
injected automatically for a linked project (verify their names via
`supabase secrets list`; set them explicitly from Project Settings → API
only if missing). Caution: depending on CLI version, `supabase secrets
list` may print secret **values**, not just names (UNVERIFIED — check
your version's `--help`/behaviour in a private terminal first). Run it
only where nobody can see the screen, never screenshot or paste its raw
output into the evidence log or a ticket; record secret **names** and
the date only, and treat any terminal that displayed values as
secret-bearing. The service-role key, the pepper, and the Turnstile
secret must never appear in Cloudflare variables, `VITE_*` values,
`.env` files for the client, or support screenshots.

When a custom domain is attached (step 8), re-run the
`ALLOWED_ORIGIN` line with the domain origin **added** to the list —
CORS failures for students are almost always this value disagreeing
with the real origin.

## 5. Deploy the Edge Functions

Migrations 100–107 must already be applied (step 2) before this step.
Four deployable functions exist (`student-login`, `get-document`,
`staff-admin`, `track`); `_shared/common.ts`, `_shared/device.ts`, and
`_shared/stamp.ts` are helpers bundled into them, not extra functions.
`supabase/config.toml` sets `verify_jwt = false` only for
`student-login` (students have no JWT until they log in; that function
validates the access code itself) and `track` (anonymous page/error
events must be accepted), and `true` for `get-document` and
`staff-admin` — the handlers additionally check the caller's role
server-side. `get-document` now implements the two-step grant flow
(`action:"grant"` → consume with `grant_id`) with terms, quota, and
velocity checks in the grant step.

```bash
git rev-parse HEAD             # record with the version evidence below
supabase functions deploy student-login get-document staff-admin track
# equivalently, deploy everything defined in config.toml:
supabase functions deploy
```

Record the deployed versions / commit SHA in the evidence log. To roll
back functions later, check out the previous app commit and redeploy
the same command; do not edit function code in the dashboard. Do not
roll functions back across the migration-107 boundary (personal-code
lookups, delivery grants, terms) as a casual operation — see step 12.

## 6. Create the first access codes

The default is now **one personal code per student**. Three kinds
exist in the council UI: "One student" (optionally pre-bound to the
student's email, `max_students = 1`), "Many students (paste list)"
(one code per `Name, email` line, shown once, downloadable as CSV
from the staff browser), and "Group code (shared)" (the legacy shared
code, `max_students = null`, bcrypt-verified). Personal codes are
stored **only** as an HMAC `code_lookup` under `ACCESS_CODE_PEPPER`
(the plain code is returned once and never stored); shared codes keep
the bcrypt `code_hash` path and still work exactly as before.

Preferred path (after the frontend is live, step 7): sign in as owner
or council → Council → Access codes → create the personal code(s).
Write each plain code into the vault (or the downloaded CSV, kept in
the vault) immediately and hand it to its student offline — never by
email thread, commit, or group-chat screenshot, and never give one
student another student's code: a personal code presented with a
different email, or by a second student after its single slot is
bound, fails with the same generic sign-in error as a wrong code.

Bootstrap path (needed only if students must log in before the UI is
reachable) — SQL Editor, replacing the placeholder code once, in a
private session. This creates a **shared** code (the default
`max_students` is null), which is the right emergency credential but
must be replaced by per-student codes at launch:

```sql
insert into public.access_codes (label, code_hash, created_by)
values ('Launch code',
        crypt('<ONE-TIME-CODE>', gen_salt('bf')),
        '<OWNER_UUID>'::uuid);
```

Treat that bootstrap code as burned the moment it is typed: the full
query text — literal code included — can persist in SQL Editor history
and database logs, which clearing your shell history does nothing
about. Once the UI is reachable, **disable the bootstrap-labelled code
and issue real codes through the UI**; never let the bootstrap code
remain a live student credential.

A human-readable format such as `KITE-4821-MOSS` matches what
`staff-admin create_access_code` generates for shared codes; personal
codes are generated in the `XXXX-XXXX-XXXX` shape. Either way the
plain code is shown **once** — there is no "view code again" path.

## 6A. Import an existing library (`scripts/import-library.mjs`)

When the council already holds a folder of exam PDFs, import them with
the operator script instead of uploading one by one. The script is a
runbook tool run from the repository root; it is **not** deployed to
Cloudflare Pages or Supabase Edge Functions. Its exact flags and
credential mechanism are UNVERIFIED in this document — confirm them
from the script's own `--help`/header on deploy day and record the
exact command (without any secret values) in the evidence log.

1. Back up first (step 9): database dump plus a bucket/files inventory,
   so a bad import can be reconciled or removed.
2. Rehearse against the local stack (`supabase start` + functions
   served with `supabase/.env.local`, which carries
   `ACCESS_CODE_PEPPER`). Verify what the script says it will write —
   target project, source directory, and how `semester`, `track`,
   `course`, `kind`, `exam_type`, and `year` are derived — before
   pointing it at production. Never run it against an ambient env that
   might target the production project by accident; print the target
   URL/ref (not keys) and check it twice.
3. Run the import on the rehearsal stack and reconcile counts:
   files offered vs. documents rows created vs. objects in the
   `library` bucket, by semester/track/kind. Spot-open one document of
   each kind as council and as a test student (the stamped, two-step
   viewer flow, step 11 test 5).
4. Schedule the production import inside an owner-approved window.
   Run `node scripts/import-library.mjs` with the documented arguments
   for the production target, in a private terminal. Record: command
   used, source folder, started/finished times, and the
   created/skipped/failed counts the script reports.
5. Reconcile production the same way as the rehearsal (rows vs.
   objects vs. source files). Fix failures through the council UI
   (per-row skip/delete exists in the upload queue) or by re-running
   the import for the missing files only — never hand-edit
   `storage_path` values in SQL to paper over a mismatch.
6. Keep the source PDFs outside the bucket as the master copies. A
   restored database without its objects (or objects without rows) is
   not a restore — see step 9.

## 7. Build and deploy to Cloudflare Pages **[OWNER LOGIN REQUIRED]**

The Pages OAuth/project step needs the owner's Cloudflare login; the
build itself is local or CI.

1. Set build-time variables. Locally, copy `.env.example` to `.env`
   with the real `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY`, and
   `VITE_PORTAL_MOCK=0` (and confirm `.env` passes the safety-gate
   ignore check). For the hosted build, set the same three names
   in the Cloudflare dashboard (Pages project → Settings → Variables
   and secrets, Production — and Preview if previews are used).
   `VITE_SUPABASE_ANON_KEY` is a public client key by design (RLS, not
   secrecy, protects the data) — but the service-role key, the pepper,
   and `TURNSTILE_SECRET` must never be set here. `VITE_*` values are
   baked in at build time: changing them does nothing until the next
   build.
   - **Optional Turnstile:** when the bot check is enabled (step 4.3),
     also set `VITE_TURNSTILE_SITE_KEY` (public site key) for the build
     environment. The login page then renders the Cloudflare widget
     (script loaded lazily from
     `https://challenges.cloudflare.com/turnstile/v0/api.js`) and
     submits are blocked until a token exists. UNVERIFIED: the exact
     Content-Security-Policy directives the deployed `public/_headers`
     needs for that script/frame — confirm against the shipped headers
     file and the browser console on the login page (step 11) on deploy
     day. When the variable is unset, no widget renders and nothing
     breaks.
2. Build and verify locally first:

   ```bash
   npm ci
   npm run build        # typecheck + vite build -> dist/
   npm run preview      # spot-check the production bundle locally
   ```

   `npm run preview` serves the shell on `http://localhost:4173`; API
   calls from that origin will be CORS-blocked unless you temporarily
   added the localhost origin in step 4 — that is expected, not a
   bundle defect. Never deploy a dist/ built with `VITE_PORTAL_MOCK=1`
   for a local look; rebuild with real variables before deploying.
3. Create the project once if needed (dashboard → Workers & Pages →
   Create → Pages → Upload assets → name `edusphere-student-portal`),
   then deploy:

   ```bash
   npx wrangler pages deploy dist --project-name edusphere-student-portal
   ```

   `wrangler.toml` already pins the name and `pages_build_output_dir =
   "dist"`; keep the CLI flag and the file in agreement. Record the
   deployment URL and ID from the output as a rollback target.
   (Git-integration deploys are an acceptable alternative; pick one
   method per environment and write it in the evidence log — the
   git-connected build must use build command `npm run build`, output
   directory `dist`, repository root as root directory, and the same
   variables.)
4. Confirm the shipped headers/redirects are live:
   `public/_headers` (CSP `frame-ancestors 'none'` incl. the pdf.js
   `worker-src 'self' blob:` and `'wasm-unsafe-eval'` entries, HSTS,
   `no-referrer`, immutable `/assets/*`, `no-store` on the HTML shell
   at `/`, `/index.html` and deep-link routes) and `public/_redirects`
   (`/* /index.html 200`). A deep link such as
   `<pages-origin>/library` must load the app, not a 404.

## 8. Custom domain **[OWNER LOGIN REQUIRED]**

Owner-only: domain/registrar/DNS access. Dashboard labels are
UNVERIFIED and change over time; the sequence is what matters.

1. Pages project → Custom domains → Set up a custom domain →
   `<portal-domain>`; follow the DNS instruction shown (CNAME to
   `edusphere-student-portal.pages.dev` when DNS is on Cloudflare).
2. Wait until the domain shows **Active** with a valid certificate
   (HSTS in `_headers` assumes HTTPS everywhere).
3. Update every place that still says `pages.dev`:
   - `supabase secrets set ALLOWED_ORIGIN="https://edusphere-student-portal.pages.dev,https://<portal-domain>"`
     — **append** the custom domain; keep `pages.dev` in the list until
     cutover is proven and students have been told to switch, because
     anyone still opening the old URL needs CORS to keep working.
     Include the `www` host too only if it actually serves the app.
   - Supabase dashboard → Authentication → URL Configuration: Site URL
     `https://<portal-domain>` plus the redirect URL entries the
     dashboard asks for (UNVERIFIED exact pattern syntax). The portal's
     sign-in is verified server-side, so treat this as dashboard
     hygiene, not a login dependency.
   - Cloudflare build variables only if a `VITE_*` value embeds the
     origin (normally none do) — then rebuild/redeploy.
4. Re-run the step-11 smoke tests against the custom domain, not
   `pages.dev`.

## 9. Backups and restore testing

Confirm on the Pro plan what automated backups are actually included
(UNVERIFIED — read the dashboard/plan page on deploy day and record
it; do not assume point-in-time recovery exists or does not). Until
backups are confirmed, the manual duty is:

- Before every schema migration or bulk change, take a dump and store
  it outside the project (encrypted, access-controlled):

  ```bash
  # confirm exact flags for your CLI version first (UNVERIFIED):
  supabase db dump --linked -f backup-pre-deploy.sql
  # or, with a vault-held connection string (never paste it in docs/logs):
  pg_dump "<DATABASE_URL>" -Fc -f backup-pre-deploy.dump
  ```

- Export the `library` bucket contents (the PDFs themselves are not in
  the DB dump) plus a CSV of `documents` (storage_path, title,
  uploaded_by). A restored database pointing at missing objects is not
  a restore. Keep the import source folder (step 6A) as master copies.
- **The pepper is part of the backup.** `ACCESS_CODE_PEPPER` must be
  in the vault alongside every dump taken after migration 107: without
  it, personal codes (stored only as HMAC lookups) cannot be verified
  on the restored project and every student needs a reissued code.
  Back up the pepper value itself only into the vault — never into the
  dump file, a ticket, or git.
- **Test the restore** on a scratch Supabase project at least once
  before go-live and after any plan change: apply every migration in
  `supabase/migrations/` (100 through 107 in order — not the legacy
  folder), load the dump, set the scratch project's own secrets
  (step 4 values for that project, including its
  `ACCESS_CODE_PEPPER` if you want restored personal codes to verify),
  upload or import one PDF to the restored bucket (step 6A), and open
  it through the viewer. The browser check needs the scratch project's
  functions deployed with scratch-appropriate secrets; if you only
  restore data, record the viewer part as `UNVERIFIED`, never as
  verified. Record date + outcome in the evidence log; "backup exists,
  restore UNVERIFIED" must be reported as such, never as verified.
- Owner credentials needed for a restore live in the vault, not with
  council members. Recovery of a paused project is a dashboard action
  by the owner (step 1 warning) — rehearse who clicks it.

## 10. Rotating codes and secrets (and what never to rotate casually)

Normal access-code rotation (e.g. end of term, suspected leak):

1. Council (or owner) → Access codes → create the replacement code(s)
   — personal codes per student where possible; store them in the
   vault and distribute each offline as in step 6.
2. Announce a cutover window and leave **both** codes active during it.
   Student login verifies the supplied code on every login, so once the
   old code is disabled, students must present the new one — there is no
   silent grandfathering. Expect a support spike on cutover day.
3. After the window, disable the old code through the UI
   (`set_access_code_active`). The app has no delete-access-code
   action, and `students.access_code_id` references the row — do not
   delete codes ad hoc in SQL. Fresh logins with the old code fail
   immediately with the generic sign-in error. Already-issued sessions
   are a separate question: do not promise students either behaviour
   until you smoke-test it (step 11) — sign in as a test student, disable
   their code, then try opening a document on the existing session and
   record whether access continues until expiry or stops at the next
   request. Use Students → Revoke for individuals (this also bans their
   auth user and ends access regardless of session state).
4. Verify in `students.last_login_at` / `login_count` (and each student's
   `access_code_id`) that active students have re-logged in under the new
   code before calling the rotation complete.

Rotating `ACCESS_CODE_PEPPER` is **not** part of a normal code
rotation, and it is not a casual operation: personal codes are verified
by HMAC lookup, so changing the pepper makes every stored
`code_lookup` stop matching (the server computes the lookup with the
new pepper). Shared bcrypt codes are unaffected. Rotating the pepper
therefore means reissuing personal codes to all students in a planned
cutover (new codes created under the new pepper, old ones disabled
after the window) — never rotate it alone, never mid-term without a
comms plan, and keep the old vault value until the cutover is proven.
Sessions are minted server-side per login (no reusable password is
derived from the pepper), so the pepper no longer underpins student
auth passwords — it underpins personal-code lookup only.

`TURNSTILE_SECRET` rotation is ordinary: set the new secret in
Supabase (step 4.3), keep the site key in step unless Cloudflare
issued a new key pair, and smoke-test login once. Removing the secret
(unset it; exact CLI verb UNVERIFIED — check `supabase secrets --help`
on deploy day) turns the bot check off again.

Legitimate device trouble (student replaced a phone) is **not** a code
rotation: council opens the student activity drawer → "Reset
devices" (`reset_user_devices`). That clears the 30-day device
allowance and is logged as a staff action — use it for genuine device
changes, not to reset abuse counters by habit.

## 11. Smoke tests (run against the real deployment target)

Run immediately after every deploy, against the production URL — not
just staging. Capture actual output into the evidence log; an honest
`UNVERIFIED: <what and why>` beats an assumed pass. The deep API
checks (grant replay, velocity, device limits) are scripted in
`scripts/e2e-local.mjs` against a local stack; on production run only
the browser-safe rows below by hand, with dedicated test students, and
record the scripted rows as run locally (date + commit) rather than
replaying grants against real students.

| # | Check | Expected |
|---|-------|----------|
| 1 | `GET /` signed out (browser) | Lands on `/login` after app boot with the single unified sign-in form (email + secret; students also supply their full name). No separate council form or toggle exists. A bare `curl` only proves the shell loads (test 2's probes) — the redirect is client-side. |
| 2 | `GET /library` signed out; deep link `/doc/<id>` | Redirect to `/login`, no blank page, no 404 (SPA fallback) |
| 3 | Sign-in failures, then mock-mode probe | Wrong code for a student email, wrong password for a staff email, and a name that does not match the stored name all return the **same** generic error "Invalid name, email or access code" (401) — staff emails must not be enumerable, and a failed attempt creates no account. On the production origin, signing in with the documented mock-only council credentials must also fail generically; if it succeeds, mock mode shipped — roll back immediately (step 12). If Turnstile is enabled, a missing/invalid token fails with that same generic error (never a bot-specific message) |
| 4 | Student sign-in, correct code | Lands on `/library`. The section tabs show documents correctly: Previous exams (`past_exam`), Mock exams (`mock_exam`), Student council summaries (`guide`/`notes`/`other`); semester/track/course filters work inside each section |
| 5 | Open a PDF as student (two-step) | Network shows **two** calls: a grant request (`action:"grant"`) then a consume carrying the `grant_id`. All pages render with no CSP/worker errors in the console (the pdf.js worker asset loads as a worker, not HTML); the server-stamped watermark `"<full name> · <email>"` is on every page in the PDF itself plus the viewer's canvas/CSS layer; the footer and the viewer overlay show a per-view `Ref <8-char code>`; footer/metadata name the signed-in student, and stamping the same document as a second test student shows **that** student's identity — never the first student's. No download/print/new-tab button; Ctrl+P / Ctrl+S / right-click / drag / selection neutralised; print preview shows no content |
| 6 | Student hits `/council` | Denied by guard (and API would 403) |
| 7 | Council sign-in; upload a small test PDF (PDF only, ≤ 50 MB) | Council lands on `/council`. The file appears in the library under the chosen semester/track/course/kind; delete it again (storage object + row both gone) |
| 8 | Create access codes as council; disable one; try student sign-in | Personal, batch, and group creation each return the plain code(s) once (batch shows per-item created/failed rows and a browser-only CSV download). A personal code presented with a different email fails with the generic 401, as does a disabled code on fresh sign-in (test its effect on an existing session separately, per step 10.3, and record the result) |
| 9 | Revoke a test student, then restore | Revoked: fresh sign-in fails with the same generic 401 as a wrong code (indistinguishable by design — there is no "Access revoked" message to students), and document access on any pre-revoke session is denied with no PDF returned. Confirm the revoked state in the council Students tab, not from the error text. Restored: sign-in works again |
| 10 | Council Overview + owner-only paths | Council/owner sign-in lands on `/council`; the Overview tab loads real stats (totals, 7-day logins/views, alerts/errors/devices counters, recent sign-ins ≤ 20 incl. your test sign-in) — this proves migrations 101+ are live. Staff can still open `/library` manually. As council (not owner): "Council accounts" tab is read-only (owner never listed); `create_council`/`remove_council` refused server-side, not just hidden |
| 11 | Owner creates a council account, council member signs in, owner removes it | Member can log in (lands on `/council`); after removal they cannot |
| 12 | Stamped delivery — no signed URL | In DevTools Network: the document fetch goes to `get-document` — grant first, then consume returning `application/pdf` with `Cache-Control: no-store`, `X-Watermark`, `X-View-Code`, and `Access-Control-Expose-Headers` listing them; no browser-accessible signed `library` URL exists — an anonymous direct request for the stored object is denied. Reopening the viewer fetches a fresh grant and fresh stamped bytes (do not look for a 60-second URL expiry; the 60s lifetime applies to the grant, and there is no URL because there never is one) |
| 13 | Headers on the live origin | On `/`, `/login` and `/library`: CSP/`frame-ancestors 'none'` (with `worker-src 'self' blob:`), HSTS, `X-Content-Type-Options`, `Referrer-Policy: no-referrer`, and `Cache-Control: no-store` for the HTML shell; `/assets/*` immutable. A cached shell after redeploy means this test failed — re-check `/library`, not only `/index.html` |
| 14 | 360 px viewport + keyboard | No horizontal scroll; every control reachable with visible focus; form errors announced (`aria-live`) |
| 15 | Terms gate (fresh test student) | First document open is refused and the student lands on `/terms`; after checking the box and accepting ("I agree"), the same document opens. Staff accounts open documents without accepting |
| 16 | View serials | Open the same document twice as a test student: the two `X-View-Code` headers, the two footer `Ref` lines in the PDF text, and the two viewer overlays all show **different** 8-character codes from the serial alphabet |
| 17 | Device allowance (test student only) | After a council "Reset devices": devices 1–3 sign in cleanly; the 4th and 5th sign in with the dismissible device-limit warning banner; the 6th distinct device is refused (`device_limit`). Council reset from the student drawer restores sign-in. Do not run this against a real student account |
| 18 | Turnstile (only if enabled in steps 4.3/7) | Login page renders the widget and submit stays disabled until a token exists; a sign-in with a bad/absent token returns the generic error and appears in council Activity as a failed login with reason `bot_check`. If disabled: no widget anywhere and logins are unchanged. Record which mode production is in |
| 19 | Imported library (if step 6A was used) | Document counts in the council Files tab match the import reconciliation (rows vs. bucket objects vs. source files); one document per kind opens stamped in the viewer |

Useful probes (replace placeholders; never paste real codes/tokens in logs):

```bash
# CORS preflight against the deployed function — expect 2xx with
# Access-Control-Allow-Origin exactly equal to the Origin you sent
curl -i -X OPTIONS "<SUPABASE_URL>/functions/v1/student-login" \
  -H "Origin: https://<portal-domain>" \
  -H "Access-Control-Request-Method: POST" \
  -H "Access-Control-Request-Headers: authorization, apikey, content-type, x-device-id, x-session-id"

# Live headers + SPA fallback (status alone proves little because the
# fallback serves HTML for everything — check the body is the app shell,
# and check Cache-Control on a deep-link route, not just /index.html)
curl -sI "https://<portal-domain>/login" | head -20
curl -sI "https://<portal-domain>/library" | head -20
curl -s "https://<portal-domain>/any/deep/link" | grep -o '<div id="root"[^>]*>'
```

Troubleshooting quick map: sign-in always generic-401 → wrong/disabled
code, email differs from the stored lowercase email, submitted name does
not match the stored name, a revoked student (same generic error by
design — confirm status in the council UI), a staff email presented
with the access code instead of that account's password, a personal
code presented with a different email than it was bound to, or — with
Turnstile enabled — a missing/failed bot token; personal codes all fail
at once after a secret change → `ACCESS_CODE_PEPPER` changed or was set
under the wrong name (step 4.1/10): restore the vault value or reissue
codes, never "fix" by editing lookups in SQL; CORS errors in console →
`ALLOWED_ORIGIN` list does not contain the exact browser origin, has a
trailing slash, or the custom domain was substituted instead of
appended (step 8); login works but council Overview errors → migrations
101+ missing or `portal_stats()` not deployed — re-check step 2
verification; `terms_required` on open → the student has not accepted
the current terms yet: route them through `/terms` (staff are exempt —
a staff hit means role resolution is wrong); `device_limit` 403 after a
successful password/code check → the account is on too many devices in
30 days: council resets devices from the student drawer (step 10) —
never tell the student to just keep retrying, and never share codes to
work around it; "Open the document again." → the delivery grant expired
(60s), was already consumed, or was issued for a different user,
document, or device: reopen the viewer (fresh grant) — a repeat on a
fresh open is a bug, capture the request ids; 429 "opening documents
very quickly" → the velocity throttle (>15 distinct documents in
10 minutes): wait a few minutes, and check Activity for the linked
violation row before assuming abuse; fonts/CSP console errors →
deployed `_headers` is stale (or, with Turnstile on, missing the
challenges.cloudflare.com entries — step 7); blank PDF → check the
console for CSP errors, that the pdf.js worker asset returned a worker
(200, JavaScript) not the HTML shell, and that `get-document` returned
stamped bytes (it fails closed with 500 rather than ever returning the
unstamped file — there is no signed URL to expire); 401 from
`get-document`/`staff-admin` → expired JWT (sign in again) or
`verify_jwt` deployment drift vs `config.toml`; mock credentials work
in production → `VITE_PORTAL_MOCK=1` was baked into the build: roll
back (step 12), fix the variable, rebuild, redeploy.

Abuse-control reminders for the console: a grant is single-use and
bound to user + document + device; velocity counts **grants**, so a
student hammering reopen can throttle themselves without ever
consuming — that is the design, and the violation row in Activity is
the evidence; `device_limit` and velocity violations feed the existing
violations abuse flag (no separate alert kind) — triage them in the
Alerts tab like any other violation.

## 12. Rollback

- **Frontend:** Cloudflare Pages → Deployments → previous deployment →
  Rollback. Instant; no rebuild. This is the normal rollback path, and
  it also restores the previous bundle's baked-in `VITE_*` values
  (including an older `VITE_TURNSTILE_SITE_KEY` state).
- **Edge Functions:** `git checkout <previous-sha>` (functions + config)
  → `supabase functions deploy student-login get-document staff-admin track`.
  **Do not roll functions back across the migration-107 boundary**
  (personal-code HMAC lookups, delivery grants, terms, view codes)
  without an explicit owner/DB plan: pre-107 code cannot verify
  personal codes created under 107, and pre-107 `get-document` knows
  neither grants nor terms. Rolling back within the 107 world (same
  contracts, older commit) is the safe path; crossing the boundary is
  a migration, not a rollback.
- **Secrets:** reverting a secret change needs no redeploy — set
  `ALLOWED_ORIGIN` back to the previous list. `TURNSTILE_SECRET`
  likewise (restore the previous pair with its site key, or unset the
  secret to disable the check — exact CLI verb UNVERIFIED, step 10).
  Pepper changes are the exception: restoring the previous
  `ACCESS_CODE_PEPPER` vault value is only safe as a planned migration
  (step 10), because personal-code logins attempted under the wrong
  pepper fail in between — and codes issued under the new pepper stop
  working the moment you revert.
- **Database:** migrations are forward-only. Roll back by fixing
  forward; restore from backup (step 9) only with explicit owner
  approval, accepting data loss since the backup. Backward-compatible
  migrations (release notes' duty) are what make frontend/function
  rollback safe. Restoring a pre-107 dump also restores pre-107 codes:
  personal codes issued since are gone with the dump — warn the council
  before choosing this path during term.
- Trigger rollback when smoke tests fail or post-deploy logins/uploads
  error at a sustained rate — do not debug forward on a broken
  production portal during exam access.

## 13. Go-live checklist

Copy into the release record; tick only with evidence pasted beside it.

- [ ] Supabase project created on the **Pro plan** (peak ≈ 2,000
  students; no Worker/R2 in this design); `<PROJECT_REF>`/URL in vault;
  quotas + backup offer + any pause policy recorded from the dashboard
  on deploy day (step 1, UNVERIFIED items resolved)
- [ ] Migrations 100 **through 107** applied via CLI in order; schema /
  bucket / RLS verification queries pass, incl. `login_events`,
  `portal_stats`/`record_login`, `user_devices`/`activity_events`
  (104), terms + delivery-grant tables/functions (107), and
  `access_codes_public` exposing `max_students`/`bound_email`/
  `students_used` but never `code_hash` or `code_lookup` (step 2)
- [ ] Owner user created via dashboard; `user_roles` owner row verified
  by SQL; credential vaulted (step 3) **[OWNER LOGIN]**
- [ ] Edge secrets set: `ACCESS_CODE_PEPPER` present under the exact
  name the code reads (grep evidence, step 4.1), generated for
  production (not copied from local `.env.local`) and vaulted with the
  backups; Turnstile explicitly **on** (`TURNSTILE_SECRET` set +
  `VITE_TURNSTILE_SITE_KEY` in the build) or explicitly **off** (both
  unset) — decision recorded (step 4.3); `ALLOWED_ORIGIN` contains
  every live origin as a comma-separated list with no trailing slash;
  secret **names only** recorded (step 4)
- [ ] Functions deployed: `student-login`, `get-document`,
  `staff-admin`, `track`; versions + commit SHA recorded (step 5)
- [ ] First codes created through the UI (personal per student by
  default; any bootstrap shared code disabled and replaced), shown
  once, vaulted, handed to each student offline (step 6)
- [ ] Library imported or uploaded and reconciled (rows vs. bucket
  objects vs. source files) if `scripts/import-library.mjs` was used,
  with the exact command (secret-free) recorded (step 6A)
- [ ] `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` / `VITE_PORTAL_MOCK=0`
  set for the build, plus `VITE_TURNSTILE_SITE_KEY` iff Turnstile is on;
  no service-role key, pepper, or Turnstile secret in any
  client/Cloudflare variable (step 7)
- [ ] `wrangler pages deploy dist` succeeded for
  `edusphere-student-portal`; deployment ID recorded as rollback target
  (step 7)
- [ ] Custom domain Active with TLS, or `pages.dev` origin explicitly
  accepted; `ALLOWED_ORIGIN` updated by appending the new origin (both
  origins kept during cutover) and Supabase Auth URLs updated to match
  (step 8) **[OWNER LOGIN]**
- [ ] Pre-change backup taken and located (dump + bucket export +
  vaulted `ACCESS_CODE_PEPPER`); restore tested on scratch project
  (all migrations 100–107) or marked `UNVERIFIED` with a dated plan
  (step 9)
- [ ] Smoke tests 1–19 run against the production URL with actual output
  captured, incl. role redirects, library sections, terms gate,
  two-step grant delivery with distinct view serials, device-limit
  warning/refusal/reset on a **test** student, Turnstile mode, Overview
  stats, stamped/no-signed-URL delivery, deep-link `no-store`, and mock
  credentials failing (step 11); scripted abuse checks (grant replay /
  mismatch, velocity 429) recorded from a local
  `scripts/e2e-local.mjs` run at the release commit
- [ ] Council accounts handed over individually (owner-created); no
  shared council password; owner credential stays owner-only
- [ ] Monitoring: an external uptime check on the portal origin
  configured by the owner; support contact + rollback owner named for
  launch week; Pro-plan billing owner named (who keeps the plan paid
  so ~2,000 students are never paused mid-term)
- [ ] Known limits and the pause/recovery owner (who restores service,
  how fast students are told) written into the council handover note
