# c04 audit — router, sign-in, track, terms

## What was ported

- `functions/api/[[route]].ts` — single `onRequest` entry. Splits the
  path after `/api` into decoded segments, tries route modules in the
  contract order (auth, track, terms, documents, staffDocuments,
  staffPeople, staffInsights), returns the first non-null response,
  maps a known path with the wrong method to 405 and anything else to
  404 `{error:"Not found."}`, and converts thrown errors through
  `handleError`. No CORS headers anywhere (same-origin deployment).
- Daily retention purge hook, scheduled through `waitUntil` on every
  request: when the `meta` timestamp `last_activity_purge` is older
  than 24 h it deletes `activity_events` (`at`) and `login_events`
  (`logged_at`) rows older than 180 days in one `DB.batch`, then
  stamps the meta row. Fully best-effort — any failure (including a
  missing meta table) is swallowed and retried on a later request.
- `functions/_lib/routes/auth.ts` — `POST /api/auth/signin` following
  the v4.3 order on D1: CSRF assertion, 8 KB body cap, parse,
  Turnstile before rate limits (only when `TURNSTILE_SECRET` is set,
  fails closed, logged `bot_check`), rate limits `ip|email` 10/h,
  `ip` 30/h, `email` 20/h via `registerAttempt` (cf-connecting-ip
  only), opportunistic `purgeOldAttempts` through `waitUntil`.
  Staff emails (role owner/council in `users`) verify the secret with
  `verifyPassword` and never touch the student path; after minting
  the session the role is re-read and a changed role destroys the
  session. Students verify the access code by keyed lookup first
  (code before the name gate), then bound-email/capacity, then the
  existing-account evaluation (staff/revoked/name-mismatch all fail
  with the same generic 401), orphan-row refusal, user creation with
  a raced-create adoption path, and partial-creation provisioning
  gated on the name stored on the user row.
- Code binding is atomic where it matters: a new students row is one
  `INSERT ... SELECT ... WHERE max_students IS NULL OR count <
  max_students`; an existing student switching codes is one
  conditional `UPDATE` with the same rule in its WHERE clause. A
  user created by the request whose insert loses the capacity race
  is deleted again, so retries are not locked out. `full_name` and
  `status` are never written by a login update.
- Device policy (shared `devicePolicy`) is consulted for students
  after the write recheck and before minting: block returns 403
  `{error, code:"device_limit"}` with a severity-2 violation row and
  no session; warn (4th/5th device) returns `warning:"device_limit"`
  plus `devices_30d` and logs the violation at severity 1/2. Staff
  never consult it. After minting, account state and
  `student_access_active` semantics (active student + active,
  unexpired code) are re-derived; failures destroy the session.
  Success touches `last_login_at`/`login_count`, records the login
  through `recordLoginDevice`, sets the session cookie, and answers
  `{role}` (plus warning fields). Every 401/429 after a usable email
  was parsed logs a `login_failed` row (reason rejected /
  rate_limited / bot_check), resolving the user id when unknown so
  owner rows stay hidden from council.
- `POST /api/auth/signout` destroys the session best-effort and
  always clears the cookie. `GET /api/me` (plus `/api/auth/me` alias)
  returns `{role, email, full_name}` from `getCaller`, else 401.
- `functions/_lib/routes/track.ts` — `POST /api/track`: CSRF
  assertion, per-IP rate limit (600/h, IP sanitized before it enters
  the key) before the body is read, 32 KB / 25-event caps, optional
  identity through `getCaller` (revoked student resolves to null =
  anonymous), per-user limit 1500/h, anonymous allowlist
  (page/client_error/consent), server-decided severity (violation =
  1), document ids kept only when they exist via one bound-parameter
  `IN` query, paths stored without query/fragment, flat-primitive
  detail cleaning, `{ok:true, accepted:n}`.
- `functions/_lib/routes/terms.ts` — `GET /api/terms` returns
  `{version:"v1", accepted}` for the caller; `POST /api/terms/accept`
  requires an active student (caller role re-derived by
  `requireCaller`), the exact current version, and inserts
  idempotently on `(user_id, version)` with cf-connecting-ip and the
  device id (body `device`, body `device_id`, then
  `x-device-id`/client object through `deviceFromRequest`).

## Edge cases handled

- Staff takeover through the student path is impossible: a staff
  user row short-circuits to password verification, and a role that
  appears mid-request is caught by the post-write and post-mint
  rechecks.
- Two brand-new students racing one personal code: the loser gets
  the generic 401, never a second binding, and never a half-created
  account (created user deleted).
- A 6th-device block mints no session; a concurrent revocation or
  code deactivation between mint and response destroys the session.
- Turnstile token reuse fails closed as `bot_check`; a missing
  pepper fails closed with a generic 500 (no uncoded fallback).
- Rate-limit store failures fail closed (500); track identification
  failures degrade to anonymous instead of breaking page/error
  telemetry, while its rate-limit failures still return 500.
- Unknown document ids, malformed events and query-string-carrying
  paths in track batches are dropped or sanitized per row, never
  rejecting the whole batch.

## Deviations from the Supabase reference and why

- Session model: no tokens in the sign-in response. Cookies only,
  per v5.2/v5.4; the body is `{role, warning?, devices_30d?}`.
- Generic sign-in message is the v5.2 wording ("We could not sign
  you in…"), replacing "Invalid name, email or access code".
- Email rate limit is 20/h per v5.5, not the v4 value of 10/h.
- No legacy bcrypt code path: v5 stores only `code_lookup`, so with
  no pepper configured sign-in fails closed with a generic 500
  instead of falling through to a scan.
- Partial-creation recovery gates on `users.full_name` instead of
  Supabase auth metadata — the D1 equivalent of the metadata name.
- CSRF (`assertSameSiteWrite`) is enforced on sign-in, signout,
  track and terms-accept writes. Same-origin browser calls already
  carry `X-Requested-With: portal`; any direct script caller must do
  the same.
- Terms version `'v1'` is a constant in `routes/terms.ts`; the
  documents owner must use the same value when checking acceptance.

## What another owner must do

- c01 (schema): confirm the column names this code binds against —
  `users(id, email, full_name, password_hash, role, created_at)`,
  `students(user_id, full_name, email, access_code_id, status,
  created_at, last_login_at, login_count)`,
  `access_codes(id, code_lookup, active, expires_at, max_students,
  bound_email)`, `terms_acceptances(user_id, version, accepted_at,
  ip, device_id)` with PK `(user_id, version)`, `meta(key, value)`,
  `activity_events.at`, `login_events.logged_at`, plus indexes on
  `students(access_code_id)`, `students(lower(email))` or equivalent,
  `users(lower(email))`, `activity_events(at)` and
  `login_events(logged_at)`. Sign-in looks users up with
  `lower(email)`; eligibility of a case-preserved stored email
  depends on the unique index chosen there.
- c03 (auth/device/activity libs): `getCaller` must keep returning
  null for revoked students and expired/deactivated codes; sessions
  must store the SHA-256 of the session id as `id_hash`;
  `recordLoginDevice` must tolerate being awaited before the
  response. `purgeOldAttempts` is called best-effort on sign-in.
- c08 (client): sign-in/track bodies must keep sending `client`, and
  every write must send `X-Requested-With: portal` — including
  `trackEvents` anonymous flushes and the import/bootstrap scripts.
- c05 (documents): read the terms version from the same constant
  value `'v1'`; grant consumption (their module) is where terms,
  velocity and quota are enforced per v4.1.
- c09 (e2e): expect sign-in success bodies to contain only `role`
  (plus warning fields for students) with the session in
  `Set-Cookie`; the device-limit block is HTTP 403 with
  `code:"device_limit"`; rate-limit and bot-check failures are
  visible in `activity_events` as `login_failed` rows.
- UNVERIFIED: typecheck and the Cloudflare e2e run could not be
  executed in this headless batch; compile-correctness against the
  c02/c03 shared modules should be confirmed once all files land.
