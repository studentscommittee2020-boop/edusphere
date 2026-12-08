# CLAUDE.md

EduSphere is a **small student exam portal** on a **Cloudflare-only**
stack: Pages (static SPA) + Pages Functions (`/api/*`, same origin) + D1
(SQLite) + R2 (private PDF bucket). The old doctor/dean/assignments/
schedule app is gone (git tag `pre-student-portal`), and so is Supabase:
`supabase/` in the repo is a read-only behavioural reference until the
port is verified, then it is archived. Do not deploy it or run its
migrations.

## What it does

Students pay offline. The council issues access codes — **one personal
code per student by default** (optionally pre-bound to that student's
email), with a legacy shared group code still supported. There is **one
sign-in form for everyone** (email + secret; students also enter their
full name because their secret is the access code, council/owner leave
the name empty because theirs is a password). After sign-in the browser
redirects **by role**: students to the library, council/owner to the
council console. Students accept the current terms once (v1) before any
document opens, then can only **view** documents — no download; their
name/email and a per-view `Ref` code are stamped into every PDF page by
the server and drawn again by the viewer overlay. The library has three
sections: **Previous exams**, **Mock exams**, **Student council
summaries**, with semester/track/course/exam-session filters inside each.
The council console (Overview, Files, Students, Activity, Alerts, Access
codes, Council accounts) handles batch uploads, code management,
revocation/device resets, sign-in/device history, and abuse flags. The
**hidden owner** signs in on the same form, is the only role that can
create/remove council accounts, and must never appear in any council
list, stat, activity row, or device list.

## Single source of truth

The build contract (v2–v5 history; v5 replaces only the technology,
v3/v4 product behaviour still applies) plus the shared module
signatures in its v5.10 section. Deployment: `docs/DEPLOY-CLOUDFLARE.md`.
Scaling/cost: `docs/SCALING.md`. API behaviour is the `/api/*` surface
in `functions/` — there is no Supabase client, RLS, or RPC anymore.

## Commands

| Command | Does |
|---|---|
| `npm run dev` | Vite UI only (no `/api/*`). Real API work needs wrangler below |
| `$env:VITE_PORTAL_MOCK='1'; npm run dev` (PowerShell) | Whole UI against the in-memory mock (demo code `DEMO-1234`, council `council@example.com` / `council-demo-pass`, owner `owner@example.com` / `owner-demo-pass`). Never in a production build |
| `npm run typecheck` | `tsc -b --force` (never bare `tsc --noEmit`: the root tsconfig has empty `files`) |
| `npm test` | vitest, incl. mock-service and function-helper tests |
| `npm run build` | typecheck + production build → `dist/` |
| `npm run cf:migrate:local` | Apply D1 migrations to the local state (fallback: `npx wrangler d1 migrations apply <D1_NAME> --local`) |
| `npm run cf:dev` | `wrangler pages dev dist --d1=DB --r2=LIB --port 8788` after `npm run build`; local secrets in gitignored `.dev.vars` |
| `npm run cf:deploy` | Build + `npx wrangler pages deploy dist` (fallback: that wrangler command directly) |
| `node scripts/e2e-cloudflare.mjs` | Full HTTP end-to-end suite against `http://127.0.0.1:8788` (needs `cf:dev` running; creates/deletes throwaway accounts) |
| `node scripts/import-library.mjs <manifest.json> [--dry-run]` | Bulk-import PDFs through the owner staff API (`PORTAL_BASE_URL`, `OWNER_EMAIL`, `OWNER_PASSWORD` from env; never argv) |
| `node scripts/bootstrap-owner.mjs <password-file>` | Create the one hidden owner directly in D1 (per its header for local/remote selection); there is no owner-signup API route |

## Rules that are easy to get wrong

- **Sessions are cookies, not tokens.** Sign-in sets HttpOnly
  `es_session` (the server stores only its SHA-256). `AuthContext` state
  comes from `GET /api/me`; there is nothing to persist in JS storage.
  Every request re-derives role/access server-side, so revoking a
  student, disabling their code, or removing a council account takes
  effect on the **next request**, not at expiry. Sliding expiry is 12 h.
- **CSRF:** every write (`POST`/`DELETE`) carries
  `X-Requested-With: portal` and a same-origin `Origin` when present.
  The shared client fetch layer and scripts must send it; the server
  rejects writes without it (403).
- **Students never get a file URL.** No R2 URL, no signed URL, ever.
  Bytes come only from grant → open: `POST /api/documents/grant` (60 s,
  single-use, bound to user+document+device) then
  `POST /api/documents/open` with the returned stamped PDF
  (`Cache-Control: no-store`, fail closed if stamping fails). A consumed
  or expired grant is 403 "Open the document again." — reopen, don't
  retry the same grant.
- **Terms gate:** a student who has not accepted the current terms
  (`v1`) gets `terms_required` on any open and is routed to `/terms`.
  Staff are exempt. Acceptance is logged with IP/device.
- **Device allowance:** 3 devices per rolling 30 days. Devices 4–5 sign
  in with a `device_limit` warning; the 6th new device is refused (403,
  only after valid credentials). Council "Reset devices" is the fix —
  never work around it by sharing codes.
- **Access codes:** only `hex(HMAC_SHA256(ACCESS_CODE_PEPPER,
  upper(trim(code))))` is stored (unique `code_lookup`). Plain codes are
  shown once at creation and never stored, logged, or put in activity
  `detail`. Losing/rotating the pepper invalidates every personal code —
  it is backed up like a database and rotated only as a planned reissue.
  Personal codes (`max_students=1`, optional bound email) are the
  default; shared group codes have `max_students=null`. Batch creation
  reports per-item failures; duplicates are rejected server-side.
- **Sign-in failures are indistinguishable.** Every failure is the same
  generic 401 ("We could not sign you in…") so staff emails cannot be
  enumerated; rate limits (10/h `ip|email`, 30/h `ip`, 20/h `email`,
  keyed on `cf-connecting-ip` only) are the only other answer (429).
  The 403s that exist (`device_limit` after valid credentials,
  `terms_required`) must never leak earlier in the flow.
- **Owner hidden, everywhere.** Users/students/council lists, stats
  (`recent_logins`, counters), activity, devices, and abuse flags exclude
  owner subjects and owner rows for council callers; an owner caller sees
  the unfiltered view. The owner never appears in the Council accounts
  list (council sees that tab read-only if shown at all).
- **D1 discipline:** bound parameters only — never concatenate user input
  into SQL; escape `LIKE` patterns (`ESCAPE '\'`); JSON is TEXT checked
  with `json_valid`; timestamps are ISO-8601 UTC text; booleans are 0/1.
  Multi-statement atomicity is `DB.batch()`; single-use grant consume is
  one `UPDATE … RETURNING`. Schema truth is `migrations/` — the old
  Postgres migrations under `supabase/` must not be run.
- **Uploads:** server checks `%PDF-` magic bytes (not MIME, not the file
  name), 50 MB cap, and derives the R2 key
  (`<semester>/<track>/<sha256-24>.pdf`); a duplicate content key is 409.
  Compress sources to a few MB before bulk import — 50 MB is a safety
  limit, and stamp CPU/memory scale with file size.
- **Activity:** only server code writes events, via a helper that never
  throws and never blocks the response. `detail` holds flat primitives
  only — never codes, passwords, tokens, or target emails (UUIDs only).
  Events are kept 180 days. The tracker (`es_did`/`es_sid`/`es_consent`
  cookies, fail-quiet client errors) is disclosed as essential on
  `/privacy`; there are no third-party trackers.
- **Secrets:** `SESSION_SECRET`, `ACCESS_CODE_PEPPER`, optional
  `TURNSTILE_SECRET` exist only as Pages secrets / local `.dev.vars`
  (gitignored). The only public one is `VITE_TURNSTILE_SITE_KEY`
  (basic site key, shipped in the bundle by design). Set Turnstile
  secret + site key together or neither. Rotating `SESSION_SECRET`
  logs everyone out; rotating the pepper reissues every personal code.
- **Palette is fixed:** dark surfaces, red primary, green secondary,
  via the existing Tailwind tokens — no orange/amber/yellow/violet, no
  raw hex in components. UI is English, labelled, keyboard-accessible,
  44 px targets, works at 360 px.
- **Mock mode is a loaded gun pointed at production:** `VITE_PORTAL_MOCK=1`
  builds in public demo council/owner credentials. Production is always
  `=0`, and the deploy smoke tests prove mock credentials fail there
  before anyone is told the portal is live.
