# c05 audit — stamp, grants, document delivery (Cloudflare port)

Scope owned: `functions/_lib/stamp.ts`, `functions/_lib/grants.ts`,
`functions/_lib/routes/documents.ts`, this note.
Reference behaviour: `supabase/functions/_shared/stamp.ts`,
`supabase/functions/get-document/index.ts`, migrations 100/106/107
(grants, view codes, velocity, terms).

## What was ported

### `functions/_lib/stamp.ts`
- Verbatim semantic port of the Supabase stamper: diagonal repeated
  watermark `<name> · <email>` (Helvetica, grey 0.55, 12% opacity,
  35 degrees, tiled over the whole page including corners), footer
  `Licensed to <name> <email> · <YYYY-MM-DD> · not for distribution`,
  optional `· Ref <viewCode>` suffix, metadata Subject
  `Licensed to <email>`, Keywords `portal-stamp` (+ serial),
  custom info key `PortalViewCode`, Producer `EduSphere`, Title
  untouched, WinAnsi sanitization with NFC normalization (Arabic and
  other non-WinAnsi characters become `?`).
- pdf-lib is now imported inside this module
  (`import * as PDFLib from 'pdf-lib'`), as the v5 contract requires.
  The old injected-library signature `stampPdf(lib, input, opts)` is
  kept as a TypeScript overload alongside the new two-argument form,
  so tests written against either shape compile; there is no `any`.

### `functions/_lib/grants.ts`
- `issueGrant`: inserts one `delivery_grants` row (UUID from
  `crypto.ts`, TTL clamped to 1–300 s, default 60 s, device trimmed /
  capped at 500 chars / empty-as-null) and verifies exactly one row
  was created via `meta.changes`.
- `consumeGrant`: ONE atomic
  `UPDATE ... SET used_at = ? WHERE id/user/document match AND
  used_at IS NULL AND expires_at > now AND (device_id IS NULL OR
  presented device IS NULL OR device_id = presented) RETURNING id`.
  A grant can never be consumed twice, even concurrently — this is
  the D1 equivalent of the Postgres single-statement consume.
- `recentDistinctDocs`: `COUNT(DISTINCT document_id)` over
  `delivery_grants` in the window (default 10 min), feeding the
  velocity throttle. Timestamps are `Date.toISOString()` strings,
  which compare lexicographically consistently across all writers.

### `functions/_lib/routes/documents.ts`
- `GET /api/documents` with `semester` (`^LS[1-9]$`), `track`, `course`,
  `kind`, `exam_type`, `year` (2000–2100), `search` (escaped
  `LIKE ... ESCAPE '\'` over title/course), `limit` (default 200,
  max 500) and `offset`. Only static SQL fragments are concatenated;
  every value is a bound parameter. Empty filter params are treated
  as absent; present-but-invalid values return 400.
- `GET /api/courses`: `semester/track/course/kind` counts (both
  `count` and the legacy `doc_count` alias are returned).
- `POST /api/documents/grant`: auth (full session re-derivation via
  `requireCaller`) -> CSRF (`assertSameSiteWrite`) -> terms gate
  (students) -> hourly quota (120 `document_views`/hour, all roles,
  as in the reference) -> velocity (students, 15 distinct granted
  docs / 10 min, logs a severity-2 `violation` with
  `detail.kind='velocity'`, returns the contract 429) -> document
  existence (404) -> `issueGrant`, returns `{grant_id, expires_in:60}`.
- `POST /api/documents/open`: terms re-check -> body validation ->
  `consumeGrant` (false -> 403 `Open the document again.`) -> load
  document -> student watermark re-check (`students.status` must
  still be `active`) -> insert `document_views` FIRST with a fresh
  `generateViewCode()` serial, retrying up to 5 times only on a
  unique-collision on `document_views.view_code`, any other insert
  error fails closed with 500 -> R2 read (`env.LIB.get`), size checks
  (object size and byte length, 50 MB cap, `%PDF-` magic) -> stamp
  (any stamp failure -> 500, unstamped bytes are never returned) ->
  `doc_view` activity log -> 200 PDF with `Content-Type:
  application/pdf`, `Content-Disposition: inline`,
  `Cache-Control: no-store`, `X-Doc-Title` (encodeURIComponent),
  `X-Doc-Kind`, `X-Watermark` (encodeURIComponent of JSON
  `{name,email}`), `X-View-Code`.
- Wrong method on a known path -> 405; unknown paths return `null`
  for the router. `HttpError`s from the shared helpers are converted
  to `{error, code?}` JSON; unexpected errors become a generic 500
  with a static log tag (no error details, ids, or secrets logged).

## Edge cases handled
- Missing/expired/used/mismatched grant, unknown document, missing
  R2 object, oversized object, non-PDF bytes, and stamp failure all
  fail closed (no bytes served).
- A revocation landing between grant and open is caught twice:
  `getCaller` re-derivation at request start and the `students.status`
  re-check at watermark time.
- Terms are checked on BOTH grant and open (a version change between
  the two calls is honoured); staff are exempt; lookup failures are
  500s, never passes.
- View-code collision retry distinguishes the `document_views.view_code`
  unique violation from other insert failures by error message; other
  failures do not retry.
- Velocity logging failure never blocks the 429 and activity logging
  never blocks the PDF response on failure (caught, static log tag).
- Empty/whitespace filter params, non-numeric year/limit/offset,
  out-of-range enums -> 400 rather than silent ignores or SQL errors.

## Deviations from the Supabase reference (and why)
1. **No future-ban check.** The reference consulted Supabase
   `banned_until`. Cloudflare has no equivalent auth table; the
   v5.2 session re-derivation in `getCaller` (c03) is the ban/revoke
   gate — a banned/disabled/revoked user must resolve to `null`
   there and this route inherits it. c03 must keep that property.
2. **No CORS / OPTIONS / signed URLs.** Same-origin Pages Functions
   need none; `Access-Control-Expose-Headers` is unnecessary and the
   storage key never leaves the server. The client reads the custom
   headers same-origin.
3. **Terms version is the literal `'v1'`** in this module (v4.2
   `current_terms_version()`). c04's terms route must use the same
   constant; if the version is ever bumped, both places change
   together (ideally it moves to a shared module in a later wave).
4. **List ordering/defaults are new.** The Supabase client read rows
   directly; v5.4 fixes the query shape but not ordering. This port
   orders by semester/track/course/kind/exam_type/year/title/id
   (stable for pagination) with limit default 200 / max 500.
5. **Activity logging is awaited** (caught, never throws per c03
   contract) instead of `waitUntil` fire-and-forget, so the
   `doc_view`/velocity rows are deterministic for the HTTP e2e;
   failure still cannot break the response.
6. **Grant is consumed before the student-status re-check**, exactly
   as in the reference: a revoked student burns the grant and gets
   403. Document existence is checked after quota/velocity in grant
   mode, preserving the reference error precedence (429 before 404).

## What other owners must do
- **c01 (schema/wrangler):** `delivery_grants` needs indexes on
  `(user_id, created_at)` and `created_at`; `document_views.view_code`
  needs a UNIQUE index (partial `WHERE view_code IS NOT NULL` is
  fine — the collision-retry detection matches D1's
  `UNIQUE constraint failed: document_views.view_code` message);
  `wrangler.toml` must keep `compatibility_flags = ["nodejs_compat"]`
  so `pdf-lib` runs in Workers; `pdf-lib` must be a dependency.
- **c02/c03 (`http`/`crypto`/`auth`/`activity`):** `readJson` must
  enforce the 32 KB cap; `requireCaller`/`getCaller` must re-derive
  role + student-active + disabled/banned state on every request;
  `logActivity` must honour its never-throws contract and resolve
  email/name/role from `user_id`; `generateViewCode` must use the
  31-char alphabet with rejection sampling.
- **c04 (router/terms/track):** register this handler in the stated
  order; `terms_status`/`accept_terms` must use version `'v1'`
  (see deviation 3); `/api/documents/grant` and `/open` must not be
  shadowed by a wildcard.
- **c08 (client):** `getDocumentAccess` must send
  `X-Requested-With: portal` and `x-device-id`/`x-session-id`
  headers on both calls, surface `code:'terms_required'` to the
  `/terms` redirect, and read `X-View-Code`/`X-Watermark`/
  `X-Doc-Title`/`X-Doc-Kind` from the open response.
- **Cleanup still owed (not in this wave's files):** periodically
  purge `delivery_grants` older than 1 day (reference
  `purge_delivery_grants`), e.g. opportunistically from the router
  or a scheduled job; no caller in this module purges them.
