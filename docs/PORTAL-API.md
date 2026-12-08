# EduSphere Portal API

This document describes the client-facing contract between the React
app (`src/services/portalApi.ts`), the Supabase schema
(`supabase/migrations/100_student_portal.sql`,
`101_login_events_stats.sql`, `104_activity_devices.sql`,
`105_more_levels.sql`, `106_library_scale.sql`, and
`107_abuse_controls.sql` for the v4 abuse controls), and the Deno
Edge Functions in `supabase/functions/`. Field names and shapes here
match `src/types/portal.ts` exactly.

Roles: `owner`, `council` (staff), and `student`. There is one
sign-in form for everyone: email + secret, with the full name
additionally required for students. For a staff email the secret is
that account's password; for any other email the secret is the
student's access code (students pay offline and the council gives
them the code). A code is normally personal to one student
(optionally pre-bound to that student's email); the old shared group
code (`max_students = null`) still works and is labelled "Group code
(shared)" in the UI. Every sign-in failure except the explicit
device-limit refusal returns the same generic message, so a response
never reveals whether an email belongs to a staff account. There is
no download path for students: the viewer only ever receives stamped
PDF bytes rendered to canvas, and every view carries an 8-character
`view_code` serial.

Every console tab is available to both staff roles. Students,
Activity, Alerts, Access codes, Files and Overview (including the
three student library sections inside the console) work for council
and owner alike; the only rows either of them cannot see are rows
about the owner, and only council is blind to those. Creating and
removing council accounts stays owner-only (see `staff-admin`).

## Configuration

Edge Functions and the client read these environment variables:

- `SUPABASE_URL` / `VITE_SUPABASE_URL` — project URL. The client uses
  `VITE_SUPABASE_URL` directly for the `get-document` and `track`
  fetches; if it is unset, `getDocumentAccess` fails with a
  connection message and `trackEvents` silently does nothing.
- `SUPABASE_ANON_KEY` / `VITE_SUPABASE_ANON_KEY` — anon (public) key.
- `SUPABASE_SERVICE_ROLE_KEY` — server-only key, never shipped to the browser.
- `ALLOWED_ORIGIN` — comma-separated list of allowed browser origins for the Edge Functions; when unset, no cross-origin access is allowed.
- `ACCESS_CODE_PEPPER` — server-only secret used to HMAC personal access codes (`code_lookup`) so sign-in does not bcrypt-scan every personal code. Required once personal codes exist; random 32+ bytes; never shipped to the browser and never logged.
- `TURNSTILE_SECRET` — optional. When set on the server, `student-login` requires a valid `turnstile_token`.
- `VITE_TURNSTILE_SITE_KEY` — optional. When set, the login form renders the Cloudflare Turnstile widget and sends its token; when unset the widget is absent and nothing changes.
- `VITE_PORTAL_MOCK === '1'` — client-only demo mode; every service function delegates to the in-memory store in `src/services/portalMock.ts`.

## Error shape and client error mapping

All Edge Functions return JSON errors. Simple endpoints return the
short form:

    { "error": "Invalid name, email or access code" }

Some failures add a machine-readable `code` next to the message:

    { "error": "This account is used on too many devices. Ask the student council to reset your devices.", "code": "device_limit" }
    { "error": "Accept the terms first.", "code": "terms_required" }

The client also tolerates a nested message
(`{ "error": { "message": "..." } }`) when reading an error body.
Messages are deliberately generic on authentication failures so a
response never reveals whether an email, name, or code was the wrong
part.

`portalApi.ts` maps raw database, PostgREST, Auth and Storage
messages to short user-readable copy: session-expired, network,
permission (including SQLSTATE `42501` and "staff access required"),
file-too-large, PDF-only, duplicate and not-found cases each get a
plain message, and anything containing technical internals (schema,
constraint, JWT or supabase-js transport wording such as
"Edge Function returned a non-2xx status code") is replaced by the
calling function's fallback message instead of reaching the UI.
Short server messages from Edge Functions are passed through
unchanged (including the 403 device-limit message and the 429
velocity message); server messages longer than 500 characters fall
back to the operation message.

One case is special: when `get-document` refuses a student who has
not accepted the current terms (`403` with `code: "terms_required"`),
`getDocumentAccess` throws an `Error` whose message starts with
`terms_required` (`terms_required: Accept the terms first.`). The
exported helper `isTermsRequiredError(error)` recognises that prefix
(and a raw `terms_required` code) so the viewer and the app-shell
guard can route to `/terms`. Functions never log passwords, access
codes, or tokens, and they handle `OPTIONS` preflight with CORS headers.

## Edge Functions

### Shared helpers — `supabase/functions/_shared/common.ts`

- `corsHeaders: Record<string,string>` — allow-headers include `x-device-id` and `x-session-id`.
- `json(status: number, body: unknown): Response`
- `adminClient(): SupabaseClient` — service-role client.
- `anonClient(): SupabaseClient` — anon-key client.
- `getCaller(req): Promise<{ userId: string; email: string } | null>` — validates the Bearer JWT via `adminClient().auth.getUser(token)`.
- `getRole(userId): Promise<'owner' | 'council' | 'student' | null>` — reads `user_roles`, else an active `students` row (through `student_access_active`), else `null`.
- `handleOptions(req): Response | null`

### Shared helpers — `supabase/functions/_shared/device.ts` (server side)

- `parseUserAgent(ua)` — browser, OS and device type (`mobile` / `tablet` / `desktop` / `bot` / `unknown`).
- `cleanText(value, max)` / `cleanDetail(value)` — trimming and truncation for untrusted device/event fields.
- `deviceFromRequest(req, client?)` — IP from `cf-connecting-ip` else first `x-forwarded-for` entry (display/abuse data only), country from `cf-ipcountry`, plus client-supplied device/session ids, screen, language and timezone; ids are accepted only when they match `^[A-Za-z0-9_-]{16,64}$`.
- `logActivity(admin, rows)` — writes through the `log_activity` RPC and never throws to its caller.

The client relies on this server side only through request shapes:
it sends a `client` object (`ClientInfo`) with sign-in and `track`,
and `x-device-id` / `x-session-id` headers on `get-document`,
`track` and every `staff-admin` call.

### PDF stamping — `supabase/functions/_shared/stamp.ts`

- `stampPdf(lib, input, opts): Promise<Uint8Array>` where `lib` is the injected pdf-lib module (`{ PDFDocument, StandardFonts, rgb, degrees }`), `input` is the original PDF bytes, and `opts` is `{ name: string; email: string; issuedAt: Date; viewCode?: string }`. Injecting `lib` lets the same code run in Deno (esm.sh import) and in the browser/tests (npm `pdf-lib`).
- `sanitizePdfText(s: string): string` — replaces characters Helvetica cannot encode with `?`.

On every page the stamp draws the diagonal tiled watermark
`<name> · <email>` (Helvetica, grey, about 12% opacity, rotated 35
degrees, covering the whole page), a footer line
`Licensed to <name> <email> · <YYYY-MM-DD> · not for distribution`,
and sets PDF metadata: Title unchanged, Subject
`Licensed to <email>`, Keywords `portal-stamp`, Producer
`EduSphere`. When `viewCode` is supplied (v4) it is appended to the
footer line, added to the metadata Keywords, and stored under the
custom info key `PortalViewCode`. Characters Helvetica cannot encode become `?`.

### `student-login` — POST (one sign-in for everyone)

Request body:

    { "email": "...", "secret": "...", "full_name": "...", "turnstile_token": "...", "client": { ... } }

`full_name` is required only for students. The legacy field
`access_code` is accepted server-side as an alias of `secret`. The
optional `turnstile_token` is sent only when the login form obtained
one (see `VITE_TURNSTILE_SITE_KEY`); the server checks it only when
`TURNSTILE_SECRET` is set. The optional `client` object is a
`ClientInfo` (`device_id`, `session_id`, `screen`, `language`,
`timezone`, `platform`); the server combines it with request headers
(IP, country, user agent) through `deviceFromRequest`.

Validation: email format, secret 1–128 characters, body at most
8 KB (student names are 2–80 characters). Rate limiting is atomic
(through `register_login_attempt`, 10/hour per `ip|email`, 30/hour
per `ip` using only `cf-connecting-ip`, 10/hour per `email`; excess
returns 429). Staff sign-ins go through the same rate limits.

Branching is by account, never by what the caller claims:

- If the email belongs to a staff account (a `user_roles` row), the
  `secret` is that account's password and is verified server-side
  with `signInWithPassword`. The returned session is the session
  from that verification; staff are exempt from the device allowance.
- Otherwise the `secret` is the student's access code. Verification
  order (v4): compute `code_lookup = hex(HMAC_SHA256(ACCESS_CODE_PEPPER,
  upper(trim(code))))` and try `verify_access_code_lookup`; if that
  finds nothing, fall back to the legacy bcrypt `verify_access_code`
  scan, which now only scans shared/legacy rows (`code_lookup is
  null`). Then `code_allows_student` must pass: the bound email (if
  any) must match, an already-bound student may re-use their code,
  and `max_students` must not be exhausted. The stored-name,
  revoked-student, and no-takeover rules apply unchanged (a
  returning student's stored name is never overwritten). The plain
  code is never stored; personal codes exist only as the HMAC lookup
  value.

Every failure — including a missing name for a non-staff email and a
failed Turnstile check — is the same generic
`401 { "error": "Invalid name, email or access code" }`, so staff
emails cannot be enumerated. For every 401 or 429 after the body
parsed with a usable email, the server also writes a `login_failed`
activity event (`detail.reason` is `rejected`, `rate_limited`, or
`bot_check`); the response to the caller is unchanged.

On success the response is `200` with `Cache-Control: no-store`:

    {
      "access_token": "...",
      "refresh_token": "...",
      "expires_in": 3600,
      "role": "student",
      "user": { "id": "...", "email": "...", "full_name": "..." }
    }

Soft device allowance (v4, students only): after the credentials
verify, `device_policy(user, device_id)` projects distinct devices
in the last 30 days. Projected 4–5 returns the session with
`"warning": "device_limit"` and `"devices_30d": n`; projected 6+ on
a new device is refused with
`403 { "error": "This account is used on too many devices. Ask the student council to reset your devices.", "code": "device_limit" }`
(only after valid credentials, so it cannot be used to probe
accounts). A known device is never blocked. Every successful
sign-in (student or staff) is recorded through the service-role-only
`record_login_device(p_user_id, p_role, p_device)`, which writes the
`login_events` row with device facts, upserts `user_devices`, and
appends a `login` activity event (severity 1 when the device is new
for a user who already has another device). If that RPC errors, the
server falls back to `record_login(p_user_id, p_role)`. For students
a session is minted server-side (random unknown password,
`email_confirm: true`, then `generateLink` magic-link + `verifyOtp`;
never a reusable password), the `students` row is upserted
(`full_name` only on first creation, `access_code_id` each login),
and `touch_student_login` updates `last_login_at` / `login_count`.

Client note: `portalApi.signIn` sends the secret verbatim (never
trimmed — a staff password may start or end with a space), lowercases
and trims the email, trims the name, omits `full_name` entirely when
empty, sends `turnstile_token` only when a non-empty token was
given, and requires a valid `role` in the response before calling
`setSession`; a missing or unknown role fails sign-in without storing
a session rather than guessing a redirect target. It returns a
`SignInResult`: `{ role }`, plus `warning: "device_limit"` and
`devices_30d` only when the server sent them. `studentLogin` and
`staffLogin` are thin wrappers over `signIn` that also accept an
optional `turnstile_token`, return the same `SignInResult`, and sign
the session back out (with the generic sign-in error) when the
resolved role does not match the wrapper.

Known residual risk, by product design: the personal code plus a
known name and email is the student credential; the per-view stamped
watermark and view serial trace leaks.

### `track` — POST (browser activity beacons)

Request body:

    { "events": [ { "event": "page", "path": "/library" } ], "client": { ... } }

Body at most 32 KB, at most 25 events. Caller identity comes from a
Bearer JWT when present and valid, with the role resolved server-side;
a revoked or unknown account is treated as anonymous. Anonymous
callers may only send `page`, `client_error` and `consent`;
authenticated callers may send every `TrackEventType`. Rate limits
run through `register_login_attempt` (`trk|<ip>` 600/hour and, when
authenticated, `trk|<user_id>` 1500/hour; over limit → 429, RPC
failure → 500). The server decides severity (`violation` → 1,
everything else → 0; any client-sent severity is ignored) and accepts
a `doc_id` only when it is a UUID of an existing document. Success:
`200 { "ok": true, "accepted": n }`.

Client note: `portalApi.trackEvents` never throws. It sends the
session token when signed in and the anon key otherwise, plus the
device/session headers, and splits larger queues into batches of
at most 25 events whose serialized body is at most 28,000 characters so
a big flush is not rejected wholesale by the server limits.

### `get-document` — POST (delivery grant, then server-stamped PDF bytes)

Opening a document is two calls (v4). Both are
`POST` to `<VITE_SUPABASE_URL>/functions/v1/get-document` with
`Authorization: Bearer <user jwt>`, `apikey: <anon key>`, and
`x-device-id` / `x-session-id` headers when the client has them.
The caller must be an active student or staff on both calls.

Step 1 — request a grant:

    { "document_id": "<uuid>", "action": "grant" }

The server runs every check here (role, future-ban for a banned
auth user, terms acceptance for students, the 120-views/hour quota,
and the velocity throttle of more than 15 distinct documents in 10
minutes) and, on success, issues a 60-second single-use grant bound
to the user, the document and the device id:

    200 { "grant_id": "...", "expires_in": 60 }

Step 2 — consume the grant:

    { "document_id": "<uuid>", "grant_id": "..." }

The grant is consumed atomically exactly once; a missing, expired,
used or mismatched grant returns
`403 { "error": "Open the document again." }`. On success the server
inserts the `document_views` row first (with a fresh 8-character
`view_code`), stamps the PDF per request with `_shared/stamp.ts`,
records a `doc_view` activity event (path `/view/<id>`), and returns
the stamped bytes:

- Status: `200`
- `Content-Type: application/pdf`
- `Cache-Control: no-store`
- `X-Doc-Title` — `encodeURIComponent(title)`
- `X-Doc-Kind` — the document kind (`past_exam`, `mock_exam`, `guide`, `notes`, `other`)
- `X-Watermark` — `encodeURIComponent(JSON.stringify({ name, email }))`
- `X-View-Code` — the per-view serial for this opening
- `Access-Control-Expose-Headers` listing `X-Doc-Title, X-Doc-Kind, X-Watermark, X-View-Code`.

Any other body shape returns `400 { "error": "Invalid request." }`.
A student without a current terms acceptance gets
`403 { "error": "Accept the terms first.", "code": "terms_required" }`
on the grant step, and a student over the velocity limit gets `429`
plus a severity-2 `velocity` violation event. Fail closed: if
stamping fails the function returns `500 { "error": ... }` and never
returns the unstamped file. Errors are JSON as described above. No
signed URL is ever handed to the browser, and the client never puts
the bytes into a DOM URL — the viewer passes `{ data }` (an
`ArrayBuffer`) directly to pdf.js.

Client usage (`portalApi.ts`, real mode): `getDocumentAccess`
performs the grant POST, validates a non-empty `grant_id`, then
immediately performs the consume POST. It never consumes with a
missing grant id, and a terms refusal at either step is re-thrown
with the `terms_required` message prefix described above; other
non-200 responses surface the short server message (velocity 429
included). On 200 the client reads `arrayBuffer()` plus the
`X-Doc-Title`, `X-Doc-Kind`, `X-Watermark` and `X-View-Code` headers
(`decodeURIComponent`, and `JSON.parse` for the watermark, each
inside try/catch with safe fallbacks: title `Document`, kind
`other`, empty watermark; the header view code wins over any
`viewCode` inside the watermark JSON, which is also read when
present) and returns a `DocumentAccess`:

    {
      "data": ArrayBuffer,          // stamped PDF bytes, in memory only
      "title": "Anatomy - Final Past Exam 2025",
      "kind": "past_exam",
      "watermark": { "name": "Sara Haddad", "email": "sara@example.com", "viewCode": "ABCD2345" }
    }

In mock mode (`VITE_PORTAL_MOCK === '1'`) `getDocumentAccess` stamps
the sample PDF in memory with `stampPdf` (npm `pdf-lib`) using the
signed-in mock user's name and email and a mock view code, and
returns the stamped `ArrayBuffer` in the same `DocumentAccess`
shape — there is no `url` field in either mode.

### `staff-admin` — POST

Bearer JWT required; caller must be `council` or `owner`. The client
sends `x-device-id` / `x-session-id` headers on every call. For every
successful action the server writes a `staff_action` activity event
whose `detail` carries only the action and, where relevant, a target
uuid or access-code row id — never an access code, a password, or a
target's email. Body is `{ "action": "...", ...params }`. Unknown
actions return 400.

- `create_access_code { label, code?, expires_at?, max_students?, email? }` →
  `CreatedAccessCode { id, label, code, email, max_students }`.
  `max_students` defaults to 1 when `email` is given, otherwise the
  caller's value (`null` = shared group code). When the code is
  personal (`max_students` not null) a 12-character readable code
  (`XXXX-XXXX-XXXX`) is generated unless one was supplied, and only
  its HMAC `code_lookup` is stored (no bcrypt); shared/legacy codes
  keep the bcrypt hash. The plain code is returned once, here only.
- `create_access_codes_batch { items: [{ name, email }], expires_at? }` →
  `{ created: CreatedAccessCode[], failed: [{ email, error }] }`.
  At most 300 items; emails are validated and duplicates rejected
  server-side; one item failing does not create partial duplicates
  for the others. Each created code's label is the student's name
  and each code is personal (`max_students = 1`, bound email set).
- `set_access_code_active { id, active }` → `{ ok: true }`
- `set_student_status { user_id, status }` → `{ ok: true }`. Revoking also bans the auth user (`ban_duration: '876000h'`); restoring lifts the ban.
- `reset_user_devices { user_id }` → `{ deleted: n }` (council and owner). Deletes that student's `user_devices` rows so the 30-day device allowance starts again; logged as a `staff_action`.
- `create_council { email, password, full_name? }` — owner only. Password at least 12 characters. Creates the user (`email_confirm: true`) and a `user_roles` council row → `{ user_id }`.
- `remove_council { user_id }` — owner only. Deletes the role row and bans the user.
- `list_council {}` — the read path behind the Council accounts tab. Per contract v3.9 both council and owner may read it (the client performs no role pre-check and relies on the server check); responses never include the owner account. Creating and removing accounts above remain owner-only on the server.

## Database RPCs and reads used by the client

### Portal overview — `portal_stats()` RPC

`portal_stats()` (current definition in migration
`104_activity_devices.sql`, granted to `authenticated`) is a
SECURITY DEFINER function that raises `42501` for non-staff callers;
the client maps that to a permission message. It returns JSON:

    {
      "students_total": 0,
      "students_active": 0,
      "students_revoked": 0,
      "logins_today": 0,
      "logins_7d": 0,
      "active_students_7d": 0,
      "documents_total": 0,
      "documents_by_kind": {
        "past_exam": 0, "mock_exam": 0, "guide": 0, "notes": 0, "other": 0
      },
      "views_7d": 0,
      "alerts_open": 0,
      "client_errors_24h": 0,
      "devices_total": 0,
      "recent_logins": [
        {
          "full_name": "...", "email": "...", "role": "student",
          "logged_at": "...", "user_id": "...",
          "device": { "browser": "Chrome", "os": "Android", "...": null }
        }
      ]
    }

`recent_logins` holds the 20 most recent `login_events` rows.
`device` is an object with the `DeviceInfo` keys, or JSON `null` for
rows recorded before device capture. The owner stays hidden: for a
non-owner staff caller, owner sign-ins are excluded from
`recent_logins` (and owner counts are excluded from the v3 counters);
an owner caller sees the unfiltered values. The shape is identical
either way. Migration 107 does not change `portal_stats()`. The
`login_events` table itself has RLS on with staff-select only and no
client writes; only the service-role recording functions insert.

### Terms — `terms_status()` / `accept_terms()` RPCs (v4)

- `terms_status()` — granted to `authenticated`; returns JSON
  `{ "version": "v1", "accepted": true|false }` for `auth.uid()`,
  where the version is `current_terms_version()`. The client mapper
  requires a non-empty `version` string (anything else fails closed
  with a load error) and treats only a literal `true` as accepted.
- `accept_terms(p_version, p_device)` — granted to `authenticated`;
  requires `p_version = current_terms_version()` and an active
  student caller, records the acceptance once (`on conflict do
  nothing`) with the client device id and the request IP when
  available. The client sends the trimmed version and the current
  `device_id` from `ClientInfo` (`p_device`, or `null` when none is
  available).

Staff are exempt from terms acceptance; `get-document` enforces it
server-side for students only.

### Library facets — `library_courses()` RPC

`library_courses()` (migration `106_library_scale.sql`) is the
aggregated course list for the ~1,900-document archive. It is
`SECURITY INVOKER`, so the caller's RLS decides what can be counted,
and it is granted to `authenticated` (revoked from `PUBLIC`/`anon`).
PostgREST returns at most 1,000 rows per request, so the client must
never fetch the whole `documents` table to count courses; this RPC
returns one row per level/track/course/kind instead:

    { "semester": "LS1", "track": "french", "course": "Anatomy",
      "kind": "past_exam", "doc_count": 3 }

`doc_count` may arrive as a number or a numeric string depending on
the PostgREST encoding; the client coerces it and drops rows with an
unknown track/kind or a non-positive count. If the RPC is missing
(migration 106 not applied yet — PostgREST `PGRST202`, Postgres
`42883`, or a "library_courses … does not exist"/schema-cache
message), `listCourseFacets()` falls back to a paginated select of
`semester, track, course, kind` ordered by those columns and read
with `.range()` in steps of 1,000 rows, aggregating client-side;
any other RPC error is surfaced as the usual user-readable message.

### Abuse and error aggregates — RPCs

- `abuse_flags(p_hours)` — staff only (raises `42501` otherwise),
  window clamped to 1..720 hours. Returns a JSON array ordered by
  severity desc, then last_at desc. The server payload names the
  flag kind `kind` and does not include `window_hours`; the client
  normalises `kind` (or `flag`) to `AbuseFlag.flag` and fills
  `window_hours` with the clamped requested window. Owner subjects
  are excluded for council callers. Since v4, `device_limit` and
  `velocity` violation events count toward the existing `violations`
  flag (no new flag kind).
- `error_summary(p_hours)` — staff only, same clamping. Returns the
  top 50 `client_error` groups (message truncated to 200 chars) with
  count, distinct users, last_at and the latest path/browser/os.

### Table and view reads

- `documents` — the client selects only
  `id, title, semester, track, course, kind, exam_type, year,
  file_size, created_at`; `storage_path` and `uploaded_by` never
  reach the client types (the storage path is read back only inside
  `deleteDocument`, server-side query within the same client call,
  to remove the object). `listDocuments` never reads the whole
  table: it orders by `year` desc nulls last, then `title` asc, and
  pages with `.range(offset, offset + limit - 1)`.
- `access_codes_public` view — `id, label, active, expires_at,
  created_at, max_students, bound_email, students_used` (students_used
  is a computed count of students bound to the code). `code_hash`
  and `code_lookup` are never exposed to clients. The client mapper
  defaults a missing `max_students` to `null` (shared), a missing
  `students_used` to `0` and a missing `bound_email` to `null`, and
  drops rows without an id or label.
- `students` — `user_id, full_name, email, status, created_at,
  last_login_at, login_count` (never the underlying access code id).
- `activity_events` / `user_devices` — staff-select RLS with owner
  subjects hidden from council; no client write policies exist.

## Client service layer — `src/services/portalApi.ts`

All functions are async and throw `Error` with a user-readable
message. In mock mode each delegates to `src/services/portalMock.ts`
with identical signatures (seeded demo access code `DEMO-1234`,
council `council@example.com` / `council-demo-pass`, owner
`owner@example.com` / `owner-demo-pass`, 52 sample documents — the
original 12 across LS1-LS3 plus 40 more across LS1-LS6, MS1 and
CONCOURS in all three tracks with midterm/final/resit sessions,
years 2018-2026, and several study guides and mock exams — plus
seeded activity: demo students with devices, roughly 90 events
over 14 days including violations, failed logins and client errors,
so the abuse/error aggregates and the overview counters agree with
the seeded data; owner events and devices are hidden from council
sessions).

Auth and tracking:

- `signIn({ email, secret, full_name?, turnstile_token? }): Promise<SignInResult>` — the one sign-in. Real mode POSTs `{ email, secret, full_name?, turnstile_token?, client? }` to `student-login` (secret verbatim, name and token omitted when empty), requires a valid returned `role`, then `supabase.auth.setSession` with the returned tokens, and returns `{ role }` plus `warning` / `devices_30d` when the server sent them (the UI redirects students to `/library` and staff to `/council`, and shows a dismissible banner for a device-limit warning). Mock mode accepts a staff email + password (council/owner demo accounts) or a student name + email + access code `DEMO-1234`, records a login event with a device derived from the browser, and returns a `warning` when that mock student's device count exceeds 3.
- `studentLogin({ full_name, email, access_code, turnstile_token? }): Promise<SignInResult>` — thin wrapper around `signIn` with the access code as the secret. If the resolved role is not `student`, the session is signed out again and the generic sign-in error is thrown.
- `staffLogin(email, password, turnstile_token?): Promise<SignInResult>` — thin wrapper around `signIn` with the password as the secret. If the resolved role is `student`, the session is signed out again and the generic sign-in error is thrown.
- `logout(): Promise<void>`
- `trackEvents(events, client): Promise<void>` — never throws. Real mode POSTs batches (see `track` above) with `keepalive`; mock mode appends accepted events to the in-memory stream, with anonymous callers limited to `page` / `client_error` / `consent` and violations recorded at severity 1.

Library and documents:

- `listDocuments(filters?: DocumentFilters): Promise<PortalDocument[]>` — filters: semester, track, course, kind, exam_type, year, search, plus paging: `limit` (default 200, clamped to 1..500, non-finite values fall back to 200) and `offset` (default 0, clamped to a minimum of 0), applied with `.range(offset, offset + limit - 1)` so a ~1,900-document library is loaded page by page ("Load more"), never in one unbounded request. Ordering is `year` desc with nulls last, then `title` asc, in both real and mock mode. The library sections are this list filtered by kind: `past_exam` (Previous exams), `mock_exam` (Mock exams), and `guide`/`notes`/`other` (Student council summaries); exam-session filtering applies inside each section. Search text is sanitised before it reaches PostgREST: control characters and `"(),*` are stripped, `%`/`_` are escaped, and the term is capped at 100 characters.
- `listCourseFacets(): Promise<{ semester: string; track: Track; course: string; kind: DocKind; count: number }[]>` — the unfolded facet rows: one row per semester/track/course/kind with its document count, sorted by semester, track, course, kind. Real mode calls the `library_courses()` RPC (see above) and falls back to a paginated select in steps of 1,000 rows when the RPC is missing; mock mode aggregates the seeded documents the same way. Summing `count` over all facets gives the visible document total, and folding kinds away gives exactly `listCourses()`.
- `listCourses(): Promise<{ semester, track, course, count }[]>` — the folded course list with kinds summed away, sorted by semester, track, course. Real mode derives it from `listCourseFacets()` (the `library_courses()` RPC, with the same paginated-select fallback), so only aggregated rows cross the wire instead of every document row; mock mode aggregates the in-memory documents directly.
- `getDocumentAccess(documentId): Promise<DocumentAccess>` — the two-step grant-then-consume exchange described above; returns `{ data, title, kind, watermark: { name, email, viewCode? } }`. The viewer adds a second canvas watermark layer (including a `Ref <viewCode>` line) and renders every page with pdfjs-dist from `{ data }`. A terms refusal throws the `terms_required`-prefixed error recognised by `isTermsRequiredError`.
- `isTermsRequiredError(error: unknown): boolean` — synchronous helper; true for the `terms_required`-prefixed `Error` from `getDocumentAccess`, for a message containing `terms_required` or the server's "Accept the terms first." copy, and for a plain object carrying `code: "terms_required"`.
- `uploadDocument(file, meta, onProgress?): Promise<PortalDocument>` — PDF only (a PDF mime type, or a `.pdf` name with an empty/`application/octet-stream` type from mobile pickers), at most 50 MB, storage path `<semester>/<track>/<uuid>.pdf` in bucket `library`, then insert the `documents` row with `uploaded_by` resolved before the upload (an explicit auth-lookup error aborts before any bytes are sent); if the insert fails the uploaded object is removed (one retry if the first removal reports an error). The Supabase statistics upload API used here exposes no progress events, so `onProgress` is called once with `100` on completion in real mode — callers must not treat it as a measured percentage. Mock mode accepts the same inputs against the in-memory store.
- `deleteDocument(id): Promise<void>` — storage object first, then the row. If the row delete fails after the object is gone, calling it again is safe: the object removal is idempotent and the row delete is retried.

Terms (v4):

- `getTermsStatus(): Promise<TermsStatus>` — real mode calls the `terms_status` RPC and maps `{ version, accepted }` (failing closed on a missing version); mock mode returns the mock student's acceptance state. Students who have not accepted are redirected to `/terms` by the app shell.
- `acceptTerms(version: string): Promise<void>` — real mode calls the `accept_terms` RPC with the trimmed version and the current device id as `p_device`; mock mode records the acceptance in memory.

Council administration:

- `listStudents(): Promise<StudentRow[]>`
- `setStudentStatus(userId, status): Promise<void>` — via `staff-admin`.
- `resetUserDevices(userId): Promise<number>` — via `staff-admin` `reset_user_devices`; returns the number of device rows deleted. An empty user id is rejected before calling the server.
- `listAccessCodes(): Promise<AccessCodeRow[]>` — reads the `access_codes_public` view (including `max_students`, `students_used`, `bound_email`), which never exposes `code_hash` or `code_lookup`. Rows are mapped and validated; entries without an id or label are omitted.
- `createAccessCode({ label, code?, expires_at?, max_students?, email? }): Promise<CreatedAccessCode>` — via `staff-admin`; the plain code is shown once and the returned object carries `email` and `max_students` (`null` when shared). The client rejects a custom code longer than 128 characters (the sign-in secret limit), an unparseable expiry, a malformed bound email, and a `max_students` that is neither `null` nor a positive integer, before calling the server. `max_students: null` is sent explicitly (shared group code); omitting it lets the server apply its default (1 when an email is bound).
- `createAccessCodesBatch(items, expires_at?): Promise<{ created: CreatedAccessCode[]; failed: { email, error }[] }>` — via `staff-admin` `create_access_codes_batch`. Items are sent as trimmed `{ name, email }` pairs (emails lowercased); at most 300 per call. Per-item failures come back in `failed` without discarding the created codes; a response whose `created` entries cannot be mapped fails the whole call rather than silently dropping a plain code that can never be recovered.
- `setAccessCodeActive(id, active): Promise<void>` — via `staff-admin`.
- `listCouncil(): Promise<CouncilMember[]>` — via `staff-admin` `list_council` (council-readable read, never returns the owner account). Rows are mapped and validated; entries without a user id or email are omitted rather than cast through.
- `createCouncil({ email, password }): Promise<void>` — owner only, enforced server-side via `staff-admin`.
- `removeCouncil(userId): Promise<void>` — owner only, enforced server-side via `staff-admin`.

Overview, activity and alerts:

- `getStats(): Promise<PortalStats>` — real mode calls `supabase.rpc('portal_stats')` (staff only, enforced server-side). The mapper tolerates older payloads: missing counters default to `0`, missing `documents_by_kind` entries to `0`, and `recent_logins` entries without `user_id`/`device` map to `null`. Mock mode computes the same shape from the in-memory state (seeded students and login events, sign-ins recorded on each `signIn`, views recorded on each `getDocumentAccess`).
- `listActivity(q?: ActivityQuery): Promise<ActivityEvent[]>` — newest first by `id` desc (stable keyset order for `before_id` pagination), default limit 100 clamped to 1..500. Filters: `user_id`, `event`, `severity_min` (clamped to 0..2), `since` (must parse as a date), `search` (same sanitisation as library search, matched against email, full name, path and IP), `before_id`. Rows are mapped to `ActivityEvent` with device facts nested under `device`; unrecognised event values are dropped.
- `listUserDevices(userId): Promise<UserDeviceRow[]>` — last-seen desc; an empty user id is rejected before querying.
- `getAbuseFlags(hours?): Promise<AbuseFlag[]>` — RPC `abuse_flags`, default 24 h, clamped to 1..720 h on both client and server.
- `getErrorSummary(hours?): Promise<ClientErrorSummary[]>` — RPC `error_summary`, default 168 h, same clamping.

## Security notes

- The unified sign-in returns one generic error for every failure, including a missing name on a non-staff email, a role mismatch in the `studentLogin`/`staffLogin` wrappers, and a failed Turnstile check, so staff account emails cannot be enumerated by probing the endpoint. The only non-generic sign-in refusal is the 403 device-limit message, returned only after valid credentials.
- Every successful sign-in is audited with device facts (`record_login_device`, falling back to `record_login`), failed sign-ins and every staff action/page/document/violation beacon are audited server-side, and `portal_stats()` / `abuse_flags()` / `error_summary()` refuse non-staff callers server-side. Event retention is 180 days (`purge_old_activity`, service role only; not called by the client).
- Personal access codes are stored only as an HMAC lookup (`code_lookup`, keyed by the server-only `ACCESS_CODE_PEPPER`); shared/legacy codes remain bcrypt hashes. Neither the pepper nor any plain code is logged or returned beyond the single creation response / batch result. Failures are reported per item in batch creation without leaking other students' codes.
- The soft device allowance is enforced server-side (`device_policy`): warnings ride along on the successful sign-in result, and the 6th distinct device in 30 days is refused. Staff resets go through `reset_user_devices` (logged as a `staff_action` with only the target uuid).
- Terms acceptance is enforced server-side in `get-document` (students only), with the client converting the refusal into the `terms_required` error prefix for routing. Delivery is two-step: a 60-second single-use grant bound to user, document and device, consumed atomically, so a leaked grant URL (there is none — grants are never URLs) cannot be replayed by another user or device. The velocity throttle (15 distinct documents / 10 minutes) and the 120-views/hour quota are checked at grant time.
- The owner account stays hidden from council on every read path: overview `recent_logins` and counters, the activity and device tables (RLS), the abuse/error aggregates, and terms acceptances all exclude owner subjects unless the caller is the owner. The client applies no second, client-side owner filter.
- The `library` bucket is private (50 MB, `application/pdf` only). Students have no direct storage access; staff may select/insert/delete under RLS, and all reads for viewing go through `get-document`, which stamps server-side with the service role.
- Stamping failure is fail-closed (500, no bytes), so an unstamped original can never reach a student browser through this path.
- Watermarking is attribution, not DRM: anyone who can view a page can photograph it. The stamped name/email on every page, the per-view serial (`view_code`, in the footer, the PDF metadata and the viewer overlay), plus the viewer's canvas overlay, exist to trace leaks back to an account and a specific opening.
- Search boxes in the client are escaped before they are interpolated into PostgREST `or(...)` filters (`\`, `%`, `_` escaped; `"(),*` and control characters stripped), and equality filters go through the query builder's parameters, so a search string cannot change the shape of the query.
- Device and session ids used in `track`, sign-in bodies and `x-device-id` / `x-session-id` headers come from the first-party essential cookies described on the Privacy page; the server accepts them only in the documented character/length format.
