# c03 audit — device, activity, and the auth.ts cookie helpers

Owner wave: c03 (contract v5.9, signatures v5.10). Delivered in this
batch: functions/_lib/device.ts, functions/_lib/activity.ts,
functions/_lib/__tests__/device.test.ts, and this note.
functions/_lib/auth.ts was already written by a previous run and is
imported here, not rewritten; its pure cookie helpers are covered by
the tests in device.test.ts.

Execution status: this batch is headless and runs no commands, so the
tests below are UNVERIFIED until the integrator runs them
(`npx vitest run functions/_lib/__tests__/device.test.ts` from the
repo root, with the c02 modules env.ts, http.ts and crypto.ts in
place) and the D1-backed paths until scripts/e2e-cloudflare.mjs runs
against `wrangler pages dev`. No result is claimed here without that
output.

## What was ported

### device.ts

- parseUserAgent(ua) and cleanText / cleanDetail: ported from
  supabase/functions/_shared/device.ts with unchanged behaviour —
  in-app webviews, bot and HTTP-client detection (facebookexternalhit
  precedence over In-app), Chromium forks (Samsung Internet, Brave,
  Yandex, Vivaldi, DuckDuckGo, UC Browser) before generic Chrome,
  versioned Android, Windows NT to release mapping, macOS / Linux /
  ChromeOS, iPad heuristics including Macintosh plus Mobile token;
  cleanText strips controls, drops lone surrogates and truncates by
  code point; cleanDetail keeps flat primitives only (at most 20
  keys, keys at most 40 chars, strings at most 300 chars, non-finite
  numbers become null, reserved prototype keys dropped). The two
  cleaners are exported in addition to the v5.10 list because v3.3
  exported them from this module and activity.ts needs cleanDetail.
- deviceFromRequest(req, client?): IP from cf-connecting-ip, else
  first x-forwarded-for entry, validated as an IPv4/IPv6 literal
  (bracketed IPv6 unbracketed, IPv6 lower-cased; hostnames, ports and
  garbage become null). Country from cf-ipcountry (2 letters
  upper-cased, XX and T1 dropped). City from cf-ipcity (URI-decoded,
  120 chars). User-agent truncated to 300 chars and parsed.
  device_id / session_id accepted only when matching
  `^[A-Za-z0-9_-]{16,64}$`, client object first, then the
  x-device-id / x-session-id headers. Screen must match
  `^\d{2,5}x\d{2,5}$`; language at most 20 chars; timezone at most
  64 chars.
- devicePolicy(env, userId, deviceId): migration 107 semantics.
  devices = COUNT(DISTINCT device_id) in user_devices with
  last_seen inside the rolling 30-day window; isNew when the shown
  device is not in that recent set; projected = devices + (isNew
  ? 1 : 0); block when isNew and projected >= 6, warn when isNew and
  projected is 4 or 5, else ok. Null or empty device id: ok with
  devices = recent count and isNew false. Empty user id: ok / 0 /
  false without a query. Bound parameters only; database errors
  propagate so the sign-in route fails closed instead of silently
  allowing an over-limit sign-in.
- recordLoginDevice(env, userId, role, device): migration 104
  semantics. One login_events insert with the device facts, one
  user_devices upsert on PK conflict (login_count + 1, last_seen
  refreshed, previously known facts preserved via COALESCE), and one
  activity_events login row with severity 1 when the device is new
  for a user who already has another device (read before the
  upsert), else 0. All writes run in one DB.batch() with bound
  parameters. Identity (email, full_name) is resolved from students
  then users; the stored role is resolved authoritatively from
  users, using the caller role only as a validated fallback. Never
  throws; failures are logged by sanitised error code only.

### activity.ts

- ActivityRow: the exact v5.10 shape (user_id, email, full_name,
  role, event, doc_id, doc_title, path, severity, detail, device).
- logActivity(env, rows): port of migration 104 log_activity.
  At most the first 50 rows; rows that are not objects or whose
  event is outside the known list are skipped without aborting the
  batch; every text column cleaned and truncated to 500 chars;
  detail flattened by cleanDetail and replaced with '{}' when its
  JSON exceeds 2000 chars; severity parsed defensively and clamped
  to 0..2; user_id / doc_id kept only when well-formed UUIDs that
  still reference a users / documents row (checked once per distinct
  id per call, cached), else NULL, so a stale id cannot fail the
  batch on a foreign key; email / full_name resolved from the
  user_id when missing; invalid device_type becomes NULL. One
  DB.batch() of bound inserts. Never throws; only a sanitised error
  code is logged.
- ownerHiddenSql(alias, callerIsOwner): contract fragment. Returns
  '1 = 1' for an owner caller; otherwise a parenthesised NOT EXISTS
  against users (by alias.user_id, role = 'owner') — the
  authoritative lookup, not a stored label. Works against
  activity_events, login_events and user_devices because all three
  carry user_id.
- ownerHiddenActivitySql(alias, callerIsOwner): additional export
  for activity_events only. Also excludes stored role = 'owner' and
  rows whose email belongs to a users row with role owner; this
  covers login_failed rows with NULL user_id. Requires user_id,
  role and email columns on the aliased table.

### auth.ts cookie helpers (pre-existing, tested here)

- sessionCookie / clearSessionCookie: es_session, HttpOnly,
  SameSite=Lax, Path=/, Max-Age=43200 (clearing: Max-Age=0 plus epoch
  Expires). Secure on https and on non-local http; omitted only for
  http 127.0.0.1 / localhost so local wrangler dev works.
- readSessionCookie: parses the Cookie header, URL-decodes, and
  returns null for a missing, empty, over-long or
  whitespace/control-bearing value. Unknown values simply hash to no
  session row in getCaller and fail closed there.

## Edge cases handled

- Invalid cf-connecting-ip falls back to the first x-forwarded-for
  entry; both invalid means null rather than a stored pseudo-IP.
  Equal IPv6 addresses in different cases cannot fork abuse buckets.
- A device last seen more than 30 days ago counts as new again in
  both the device_policy count and the known-device check; a known
  device is never warned or blocked at any count.
- recordLoginDevice severity is decided before its own upsert, so a
  first-ever device is severity 0 and a second distinct device is
  severity 1.
- logActivity with one bad event, one stale user_id and one valid
  row inserts the valid row and skips or nulls the rest instead of
  losing the batch.
- city header that fails URI-decoding is cleaned as received instead
  of throwing.
- UA classification keeps facebookexternalhit as Bot rather than
  In-app, Android without a Mobile token as tablet, and
  Macintosh plus Mobile token as iPad.
- ownerHiddenSql validates its alias as a plain identifier and
  throws otherwise, so the fragment cannot be turned into SQL
  injection by a bad call site; aliases must be server constants.

## Deviations from the Supabase reference, and why

1. No advisory locks. Postgres serialised concurrent first logins
   per user around the severity read in record_login_device. D1 has
   no interactive transactions; two truly concurrent first logins
   from two new devices can both read no other device and both log
   severity 0. Worst case is a missed severity-1 row, never a wrong
   allow or block decision, because devicePolicy (the gate) does its
   own fresh count at sign-in time.
2. Resolved database role beats a supplied role in logActivity and
   recordLoginDevice. The SQL log_activity trusted a role supplied
   in the payload when present. Server-side callers in this codebase
   resolve roles themselves, so honest rows are unchanged, while a
   supplied label can no longer mislabel a row to escape (or trip)
   owner hiding.
3. login_events.role is NOT NULL in the D1 schema (migration 0001)
   whereas the Postgres column tolerated null. recordLoginDevice
   always binds the resolved role or the validated caller role
   (Role type), so a real user insert satisfies the check; a missing
   user still fails the batch on the foreign key, is caught, and is
   logged by code only.
4. Batch writes go through DB.batch() instead of one SQL function
   call. logActivity therefore issues per-distinct-id existence
   reads before inserting; results for a batch are identical,
   including truncation, event skipping and identity resolution.
5. SESSION_SECRET is not used by auth.ts (pre-existing): v5.2 stores
   SHA-256 of a 32-byte random session id, so no keyed hash is
   needed. If keyed hashes are ever wanted, createSession, getCaller
   and destroySession in auth.ts are the only three touch points.

## What another owner must do

- c01 (schema): the code binds exactly these columns, already
  present in migrations/0001_init.sql — verify no rename lands:
  users(id, email, full_name, password_hash, role, disabled_at,
  created_at); students(user_id, full_name, email, access_code_id,
  status, created_at, last_login_at, login_count);
  sessions(id_hash, user_id, device_id, created_at, expires_at,
  last_seen_at, revoked_at); user_devices(user_id, device_id,
  first_seen, last_seen, login_count, last_ip, last_country,
  browser, os, device_type, screen, language, timezone, user_agent)
  with PK (user_id, device_id); login_events(user_id, role,
  logged_at, device_id, ip, country, city, browser, os, device_type,
  user_agent, screen, language, timezone); activity_events(at
  quoted, user_id, email, full_name, role, event, doc_id, doc_title,
  path, session_id, device_id, ip, country, city, user_agent,
  browser, os, device_type, screen, language, timezone, severity,
  detail); documents(id) existence for doc_id;
  login_attempts(key, attempted_at) for auth.ts rate limits.
- c04 (sign-in / track routes): call devicePolicy before minting the
  session (its errors propagate — fail closed); after success await
  recordLoginDevice via waitUntil; on 401 / 429 with a usable email
  call logActivity with event login_failed and device facts from
  deviceFromRequest(req, body.client). Track route must decide
  severity server-side (violation = 1) — logActivity clamps but does
  not invent it. Anonymous track events stay restricted to page,
  client_error and consent in the route, not here.
- c05 / c06 (document and staff routes): pass the DeviceFacts object
  (or the fields under ActivityRow.device) to logActivity; never put
  access codes, passwords or target emails in detail — cleanDetail
  flattens values but does not judge sensitivity.
- c07 (stats / activity / devices / abuse reads): embed
  ownerHiddenSql(alias, caller.role === 'owner') for login_events
  and user_devices; for activity_events embed
  ownerHiddenActivitySql instead, because NULL-user_id
  login_failed owner rows are invisible to the user_id-only
  fragment. Alias arguments must be literal table aliases written
  in the query code, never request input.
- Integrator: run the vitest file and the Cloudflare e2e checks;
  this note claims no executed result.
