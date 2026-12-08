# n02 — student-login v4 audit note

Owns: `supabase/functions/student-login/index.ts`.

## Implemented

- **Turnstile (optional until keys exist).** When `TURNSTILE_SECRET` is set, the
  request must carry `turnstile_token`; it is verified before the rate limits via
  `POST https://challenges.cloudflare.com/turnstile/v0/siteverify` with
  `secret`, `response`, and `remoteip` taken only from `cf-connecting-ip`
  (omitted when that header is absent). A missing/invalid token, a network
  error, a timeout (5 s), a non-2xx response, or a non-`success` payload fails
  closed with the unchanged generic `401 {error:"Invalid name, email or access
  code"}` and is logged through the existing failed-login path as
  `login_failed` with `detail.reason='bot_check'`. When the secret is unset the
  check is skipped entirely and nothing changes for existing clients. The
  secret and token are never logged (only an HTTP status or sanitised error code).
- **HMAC code lookup for personal codes.** When `ACCESS_CODE_PEPPER` is
  configured, the student path first computes
  `hex(HMAC_SHA256(pepper, upper(trim(code))))` with Web Crypto
  (`crypto.subtle`, lowercase hex) and calls `verify_access_code_lookup(p_lookup)`.
  When the pepper is missing/blank the lookup path is skipped and only the
  legacy `verify_access_code` bcrypt path runs. A lookup miss or lookup RPC
  error falls through to the legacy path (migration 107 restricts that scan to
  `code_lookup is null` rows), so legacy shared/group codes keep working and
  personal codes never cost a bcrypt scan per login.
- **`code_allows_student`.** After a code verifies (lookup or legacy) and the
  name gate passes, `code_allows_student(p_code_id, p_user_id, p_email)` runs
  with the already-resolved auth user id (or `null` for a first-ever login).
  `false` returns the byte-identical generic 401 (bound-email mismatch or full
  allowance is indistinguishable from a wrong code). A definite RPC error or
  malformed payload fails closed with the generic 500.
- **Device allowance.** For students only, after credentials, name/status
  rechecks and the students-row write pass and before any session is minted,
  `device_policy(p_user_id, p_device_id)` is consulted:
  - `block` → no session is minted; the violation is logged (time-bounded,
    best-effort) and the response is
    `403 {error:"This account is used on too many devices. Ask the student council to reset your devices.", code:"device_limit"}`.
  - `warn` → sign-in proceeds; the success body gains
    `warning:"device_limit"` and `devices_30d:<projected>` after `role`, and a
    `violation` activity row is logged with `detail.kind='device_limit'` and
    `severity` 1 for 4 devices, 2 for 5 (blocked attempts log severity 2).
  - `ok` → the success body is byte-identical to before (no new fields).
  Staff sign-ins never consult `device_policy` and are unchanged.
- **Unchanged behaviour.** Rate-limit keys/limits/order (after Turnstile),
  body 8 KB streamed cap, generic 401/429/500 bodies, staff
  `signInWithPassword` path, magic-link minting, post-mint rechecks,
  `touch_student_login`/`record_login_device` recording, `Cache-Control:
  no-store`, CORS via `_shared/common.ts`, and the wrapper that logs every
  post-parse 401/429 as `login_failed` (`rejected`/`rate_limited`, now also
  `bot_check`) are all preserved. No `any`, no TODOs, no new exports.

## Edge cases handled

- Pepper unset/blank, crypto failure, lookup RPC error, and lookup miss all
  degrade to the legacy path only; personal codes still fail closed there.
- `code_allows_student` / `device_policy` treat only a not-yet-deployed RPC
  (Postgres `42883` / PostgREST `PGRST202`) as unavailable for rollout
  compatibility with pre-107 databases; every other error or unexpected
  payload shape fails closed (generic 500). Payloads are parsed strictly
  (level enum, integer `devices >= 0`, boolean `is_new`).
- The 403 is revealed only after valid credentials and an active, name-matched
  account (post-write recheck), so revoked/mismatched/unknown accounts still
  get the identical 401 and cannot be probed for device state.
- A blocked login mints no session and records no login; a warned login logs
  its violation only after the session and post-mint rechecks succeed, so a
  failed mint produces no spurious violation row. Violation logging is
  `settleWithin`-bounded (3 s) and never changes or blocks the response.
- Turnstile tokens are single-use at Cloudflare: a replayed/consumed token
  fails siteverify and returns the generic 401 (`bot_check`), which is the
  intended fail-closed behaviour; the client widget must supply a fresh token
  per attempt.
- Concurrent logins on a new device can both pass `device_policy` before
  either records its device (the policy is a read, per contract); this is the
  documented soft-allowance race — the 6th-device block still applies from
  the next sign-in once `user_devices` rows exist.
- Double-submit/retry safety is unchanged: sessions are minted server-side per
  request, the students upsert uses ignore-duplicates, and failed-login
  logging never alters the response.

## What another owner must do

- **n01 (migration 107):** provide `verify_access_code_lookup(p_lookup text)`,
  `code_allows_student(p_code_id uuid, p_user_id uuid, p_email text)`, and
  `device_policy(p_user_id uuid, p_device_id text)` returning JSON
  `{"level":"ok"|"warn"|"block","devices":<int>,"is_new":<bool>}` exactly as
  parsed here; keep `verify_access_code` restricted to `code_lookup is null`.
- **n04 (staff-admin):** compute stored `code_lookup` with the identical
  recipe — lowercase hex of HMAC-SHA256 keyed by the raw
  `ACCESS_CODE_PEPPER` value over `upper(trim(code))` — or personal codes
  created there will never match logins here.
- **Ops:** set `ACCESS_CODE_PEPPER` (32+ random bytes) in the Edge Function
  secrets before personal codes are issued, and `TURNSTILE_SECRET` when the
  widget is enabled; keep both out of logs/repos.
- **n05 (portalApi) / n08 (Login):** send `turnstile_token` when the site key
  is configured; surface `warning`/`devices_30d` from the sign-in result and
  show the exact 403 `device_limit` message (the client must not collapse it
  into the generic login error).
- **n10 (verification):** run `deno check
  supabase/functions/student-login/index.ts` (or the repo typecheck) and an
  end-to-end login against local Supabase with migration 107 applied,
  covering: legacy shared code, personal code (lookup hit), wrong-email
  personal code → generic 401, 4th-device warning fields, 6th-device 403 with
  no session, and Turnstile failure → generic 401 plus a `login_failed` row
  with `detail.reason='bot_check'`.

## Verification status

UNVERIFIED: deno check / typecheck and runtime e2e were not run in this
headless batch (no command execution available to this author). The file was
written to the existing strict-TypeScript style of the pre-v4 function; the
integrator/n10 must run the checks above before deploy.
