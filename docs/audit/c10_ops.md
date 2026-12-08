# c10 ops audit — import script, deploy runbook, scaling, CLAUDE.md

## Scope delivered

- `scripts/import-library.mjs` — rewritten from direct Supabase
  service-role storage/database writes to the v5 staff API: owner sign-in
  via `POST /api/auth/signin`, HttpOnly `es_session` cookie capture, then
  `POST /api/staff/documents` multipart uploads (`file` + `meta` JSON) at
  concurrency 4 (configurable, clamped 1..8).
- `docs/DEPLOY-CLOUDFLARE.md` — new Cloudflare-only runbook:
  prerequisites, Workers Paid cost/free-tier note for ~2,000 peak
  students, D1 + R2 creation with wrangler, `wrangler.toml` bindings,
  secret setting (incl. Turnstile pairing), local-then-remote D1
  migrations, owner bootstrap by script, local rehearsal, build, Pages
  deploy (app + Functions together), custom domain (no origin-list step —
  same-origin API), import-library section, 19-row smoke table adapted to
  `/api/*`, backups/restore, rotation consequences, rollback, go-live
  checklist.
- `docs/SCALING.md` — rewritten for the Cloudflare-only stack: request/
  CPU/D1/R2 cost drivers, parametric sizing formulas with stated
  assumptions, stage table (mock → launch ≤2,000 → growth → re-evaluate),
  free-tier rationale, measured triggers, cheapness rules.
- `CLAUDE.md` — rewritten for v5: what the project is now, the command
  table (`cf:dev`/`cf:migrate:local`/`cf:deploy`, `e2e-cloudflare.mjs`,
  import/bootstrap scripts), and the easy-to-get-wrong rules (cookie
  sessions re-derived per request, CSRF header, grant→open only, terms
  gate, device allowance, HMAC-only codes/pepper, owner hiding, D1
  bound-parameter discipline, magic-byte uploads, secrets/mock traps).

## Behaviour ported from the Supabase reference

- Manifest validation preserved and tightened to the server contract:
  semester/track/kind/exam_type enums, year 2000–2100, existing regular
  file, 1 byte–50 MB, `%PDF-` magic bytes (the v5 server checks magic
  bytes itself; the script now catches bad files before any sign-in).
- Idempotency preserved, mechanism changed: the old script pre-checked
  `documents.storage_path` and skipped existing rows. The new script
  relies on the server's content-derived R2 key
  (`<semester>/<track>/<sha256-24>.pdf`) and treats HTTP **409 as skipped**
  — race-free under concurrency, no pre-query needed.
- Concurrency-4 worker pool, progress logging every 50 files, aggregate
  uploaded/skipped/failed counts, and exit 1 when anything failed are
  carried over from the reference script.
- `--dry-run` carries over and is strengthened: it validates, reports
  counts and total MB, and exits 2 if any row is invalid (the reference
  exited 0 despite problems). It performs **no sign-in and no upload**.
- Added per the task: bounded retry (3 attempts) on network errors and
  HTTP 5xx with exponential backoff + jitter; a fresh `FormData` body is
  built per attempt; 4xx (except 409) fails the row without retry.

## Edge cases handled in the script

- **No cookie jar in Node fetch:** the `es_session` cookie is extracted
  from `Set-Cookie` (via `getSetCookie()` when available, falling back to
  the combined header) and replayed on uploads; sign-in without the
  cookie is a hard error instead of 4,000 confusing 401 uploads.
- **CSRF (v5.2):** every request sends `X-Requested-With: portal` and an
  `Origin` exactly equal to the normalized `PORTAL_BASE_URL` origin.
  A pasted base URL with userinfo/path/trailing slash is normalized to
  its origin rather than producing a mismatch.
- **Role check:** if the sign-in response carries a `role` that is not
  `owner`, the script stops before uploading (the import account must be
  the owner, per v5.8).
- **Credentials hygiene:** `OWNER_EMAIL`/`OWNER_PASSWORD` come only from
  the environment; never argv, never logged, never echoed in errors
  (non-JSON error bodies are not echoed at all; JSON `error` strings are
  truncated). The signed-in log line prints only the origin.
- **Partial failure is safe to re-run:** successful uploads stay;
  re-running skips them via 409, so operators fix the manifest/sources
  and re-run instead of reconciling by hand.
- **Manifest defects don't abort valid rows:** invalid rows are reported
  (first problem per row, capped listing) and excluded; the run proceeds
  and exits 1 so the defect can't pass silently.

## Deviations from the reference, and why

1. **Server-derived storage keys.** The manifest `sha` is now optional
   reconciliation metadata only and is not sent: v5 derives the R2 key
   from the file bytes server-side, so a client-supplied key could only
   diverge from the server's duplicate detection.
2. **Semester regex narrowed** to the contract's `^LS[1-9]$`. The old
   script also accepted `MS*`, `CONCOURS`, `OLD`, which the v5 document
   validation would reject per-file; failing them in `--dry-run` is the
   useful behaviour.
3. **No pre-upload existence query.** Skipped-counting is driven by the
   server's 409 (see above) instead of a client lookup + upload pair.
4. **Docs/script naming:** base URL is `PORTAL_BASE_URL` (not a Supabase
   URL), and the runbook's `npm run cf:*` aliases are always paired with
   their underlying wrangler commands as fallback until c08's scripts
   are confirmed present.

## UNVERIFIED (headless batch — nothing here was executed)

- `UNVERIFIED: scripts/import-library.mjs was not run — syntax-check and
  dry-run it against a local wrangler pages dev server before first use`
  (suggested: `node --check scripts/import-library.mjs`, then a `--dry-run`
  on a two-row manifest, then a local import against `cf:dev`).
- `UNVERIFIED: wrangler flag spellings (d1 create/migrations apply/execute
  --local/--remote, pages secret put, pages deploy) and dashboard labels
  (R2 payment prompt, Turnstile widget creation, quotas) — confirm with
  --help / the dashboard on deploy day; the runbook says so at each step.`
- `UNVERIFIED: scripts/bootstrap-owner.mjs argument shape — the runbook
  deliberately says "a password-file path argument, per its header" and
  instructs verifying its printed target before running. c09 must align
  the script header with that wording (or the runbook line with the
  script) before go-live.`

## What other owners must do

- **c06 (staff documents route):** the script depends on this exact
  contract — cookie session from sign-in; multipart fields named `file`
  (PDF bytes) and `meta` (JSON string: title, semester, track, course,
  kind, exam_type, year); CSRF via `X-Requested-With: portal` + matching
  `Origin`; 2xx on create; **409 on duplicate content key**; `%PDF-`
  magic and 50 MB enforced server-side. If field names or the duplicate
  status differ, the import script and runbook step 10 must change.
- **c01 (`wrangler.toml`):** confirm the runbook's worked names match the
  committed file — project `edusphere-student-portal`, bucket
  `edusphere-library`, D1 name from `wrangler d1 create edusphere-portal`,
  bindings `DB`/`LIB`, `migrations_dir = "migrations"`. Replace the
  runbook placeholders if c01 chose different names.
- **c09 (bootstrap-owner):** document the local/remote selector and the
  password-file argument in the script header exactly as the runbook
  describes; confirm the owner verification query's `users.role` column.
- **c08 (client/package):** confirm `cf:migrate:local`, `cf:dev`,
  `cf:deploy` script names exist as the runbook and CLAUDE.md cite them,
  or update both docs to the chosen names.
- **Deploy owner:** fill every `UNVERIFIED` quota/flag item from the
  live dashboard/`--help` on deploy day and record the values in the
  evidence log; run smoke tests 1–19 against the production origin and
  replace the sizing assumptions in `docs/SCALING.md` with first-term
  measurements.
