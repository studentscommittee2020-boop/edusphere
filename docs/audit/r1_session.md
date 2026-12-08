# Audit r1_session — sessions, cookies, CSRF, sign-in, router, HTTP helpers

Scope of files reviewed line by line: `functions/_lib/auth.ts`, `functions/_lib/routes/auth.ts`, `functions/_lib/http.ts`, `functions/api/[[route]].ts`, cross-checked against `functions/_lib/crypto.ts`, `validate.ts`, `device.ts`, `activity.ts`, `migrations/0001_init.sql` and contract v5/v5.11. No commands were run in this headless batch; build/typecheck and `scripts/e2e-cloudflare.mjs` remain for the integrator (see Verification).

## Fixed

### R1-01 Cookie tossing / session fixation via a duplicate `es_session`
- Attack: plant a second `es_session` cookie from a sibling subdomain (Domain-scoped) carrying the attacker's own session id or garbage; browsers then send both cookies and order is not guaranteed. The old reader took the first match, so the victim could be silently authenticated as the attacker, or locked out.
- Impact: session fixation / forced sign-out confusion.
- Fixed: `functions/_lib/auth.ts` `readSessionCookie` collects every `es_session` value; two different values fail closed (null). Duplicates with the identical value still work.

### R1-02 Removed/disabled council & disabled student could still "sign in" with HTTP 200
- Attack: a council account removed by the owner has `users.disabled_at` set (`getCaller` refuses it), but the sign-in route never selected or checked `disabled_at`, so the correct password returned `200 {role}` and minted a session + login event. The session was unusable afterwards, but the 200 alone confirms the password and pollutes login history; the same applied to a disabled student user row.
- Impact: credential confirmation for removed staff; audit-trail pollution; possible transient UI state as signed-in.
- Fixed: `functions/_lib/routes/auth.ts` selects `disabled_at` (with a legacy-column fallback for minimal test schemas), rejects disabled staff after password verification, rechecks `disabled_at` on the fresh row before returning, and `evaluateExistingAccount` returns `revoked` for disabled student users. Files: `functions/_lib/routes/auth.ts`.

### R1-03 Staff-email enumeration through PBKDF2 timing (CWE-208)
- Attack: submit candidate emails with any secret. A staff email forced a 210,000-iteration PBKDF2 verify (plus a `null` stored hash short-circuited instantly); a student/unknown email only did a fast HMAC lookup. Response time alone revealed which emails were council/owner accounts despite the generic 401 body.
- Impact: targeted password attacks against named staff, owner discovery attempts.
- Fixed: `functions/_lib/routes/auth.ts` runs a dummy PBKDF2 verification (well-formed all-zero hash, can never match) on every failure path that did not already perform a real verification, and also when the stored hash is missing/malformed/low-iteration. Staff password checks, disabled checks after a correct password, and success flows are unchanged.

### R1-04 Turnstile verification could be flooded, and tokens were not host-bound
- Attack: with `TURNSTILE_SECRET` set, every unauthenticated request forced an outbound `siteverify` fetch (5 s timeout) before any rate limit ran — cheap request, expensive held execution. Separately, a token solved on a different host (same Turnstile account/secret reused elsewhere) was accepted.
- Impact: CPU/concurrency exhaustion of the sign-in endpoint; bot-check replay across sites.
- Fixed: `functions/_lib/routes/auth.ts` (count-only read of the per-IP login-attempt bucket; at 30/h the request gets the existing 429 before any outbound call) and hostname check on the siteverify payload when Cloudflare reports one (`hostname` mismatch fails closed). `functions/_lib/http.ts` unchanged for this item.

### R1-05 `cf-connecting-ip` accepted arbitrary text
- Attack: send a huge or control-character-laden `cf-connecting-ip` header. The old `clientIp` returned it verbatim, poisoning rate-limit keys (`login_attempts.key` is unbounded TEXT) and any downstream log/display use, and IPv6 case variants rotated through separate buckets.
- Impact: storage bloat, bucket bypass by spelling rotation, log injection risk.
- Fixed: `functions/_lib/http.ts` `clientIp` accepts only IP-shaped values (≤64 chars, hex/digits/dots/colons/brackets, must contain a digit and a dot or colon) and lower-cases them. `functions/_lib/auth.ts` `registerAttempt` additionally caps keys at 512 chars and rejects control characters (fail-closed: treated as over-limit).

### R1-06 Header injection and error-message log leaks in the HTTP layer
- Attack: (a) a handler-supplied header name/value containing CR/LF or other controls was passed straight to `Headers`; (b) `handleError` logged the raw exception message, and D1/runtime messages can embed bound values (emails are the least of it — a future query error could carry a token fragment).
- Impact: response splitting attempts; secrets/PII in logs.
- Fixed: `functions/_lib/http.ts` `json()` rejects control characters in header names/values and out-of-range statuses; `handleError` logs only the sanitised error class name, never the message. Client-visible bodies (generic 500) unchanged.

### R1-07 Concurrent first sign-in cleanup could cascade-delete the winner's student row
- Attack/race: two simultaneous first logins for the same new email. Request A creates the `users` row; request B provisions the `students` row; A's guarded insert then fails and the old cleanup deleted the `users` row, cascade-deleting B's student row — both requests fail and the half-provisioned account vanishes under a legitimate user.
- Impact: availability/race, account churn under retry storms.
- Fixed: `functions/_lib/routes/auth.ts` `deleteUserBestEffort` now refuses to delete when a `students` row exists for the user (and fails safe without deleting on check errors).

### R1-08 Unbounded `sessions` and `login_attempts` growth
- Attack: sign in/out repeatedly (sessions from explicit sign-outs are kept forever; expired rows were never removed) or spray attempts from rotating keys to grow `login_attempts`, then make the opportunistic purge delete an unbounded span in one statement on someone else's sign-in.
- Impact: D1 storage/CPU denial of service over time.
- Fixed: `functions/_lib/auth.ts` — `createSession` best-effort deletes that user's expired sessions and revoked sessions older than 7 days before inserting (never blocks sign-in); `purgeOldAttempts` deletes at most 1000 rows per call via an indexed subquery.

### R1-09 Sliding session refresh could resurrect a just-expired/revoked session
- Attack: race the refresh UPDATE against expiry/revocation: the row was read as valid, then expired, then the unconditional-by-expiry UPDATE extended it back to life.
- Impact: expired session revival in a narrow race window.
- Fixed: `functions/_lib/auth.ts` refresh now requires `expires_at > now` in the UPDATE itself (revoked check was already present).

### R1-10 Sessions could slide forward forever
- Attack: steal one session cookie and use it at least once per 12 h window; each use after 30 min re-extended `expires_at` with no absolute cap, so a stolen token could live indefinitely.
- Impact: unbounded stolen-session lifetime.
- Fixed: `functions/_lib/auth.ts` `getCaller` now refuses sessions older than 30 days from `created_at` (when parseable). Honest users simply sign in again monthly; the 12 h sliding behaviour inside that bound is unchanged.

### R1-11 Router path confusion (`%2F`, `%5C`, `%2e%2e`, malformed escapes, deep paths)
- Attack: `/api/auth%2Fsignin`, encoded dot segments, invalid percent escapes, or very deep paths hoping for a handler to reinterpret structure or blow up dispatch.
- Impact: route-confusion reaching handlers under unexpected shapes; minor CPU waste.
- Fixed: `functions/api/[[route]].ts` (new file this audit) decodes per segment, rejects decoded `/`, `\`, controls, `.`/`..`, malformed escapes and >8 segments with the generic 404, dispatches modules in contract order, funnels throws through `handleError`, and returns 405 for known paths with wrong methods (contract shapes: 404 `{error:'Not found.'}`, 405 `{error:'Method not allowed'}`).

### R1-12 Loose access-code `active` representations accepted by `getCaller`
- Attack: nothing could write `'true'`/`'TRUE'` into `access_codes.active` through the API, but accepting stringly booleans meant any future writer/type drift silently activated codes.
- Impact: defence-in-depth.
- Fixed: `functions/_lib/auth.ts` accepts only `1`, `true`, or `'1'` (the representations D1/test doubles actually produce), matching the SQL `active = 1` checks used by sign-in.

## Checked, already sound (no change)

- SQL injection in owned files: every query uses bound `?` parameters; the only interpolated SQL fragments in context are column-name allowlists in my own SELECT lists. Email/id/code values are never concatenated.
- Staff takeover through the student path: existing `user_roles`-equivalent check (staff branch taken before the student path, `evaluateExistingAccount` → `staff` ⇒ generic 401, stored name never overwritten).
- Group-code fallback after personal reissue: `superseded_code` gate already present and kept.
- Capacity races: single-statement `INSERT ... SELECT ... WHERE count < max` and the existing-user guarded UPDATE already re-enforce binding atomically; kept.
- CSRF: `assertSameSiteWrite` (custom header + content-type + origin when present) is applied before body parsing on sign-in and before session destruction on sign-out; sign-out is POST-only, so logout CSRF is blocked too.
- Session storage: only SHA-256 of the 32-byte random id is stored; cookies are HttpOnly, SameSite=Lax, Path=/, Secure except on literal loopback http (dev), Max-Age 12 h; sign-in always mints a fresh id (no fixation via client-supplied ids) and re-derives role/access on every request.
- Turnstile/rate-limit failure bodies stay the contract-generic 401/429; the device-limit 403 is still only reachable after valid credentials.
- Errors/logs in the sign-in route never include passwords, codes, tokens or Turnstile secrets (log lines are fixed strings; DB-error logging in `http.ts` is now name-only per R1-06).

## Residual / accepted (not changed, with reason)

### R1-13 Device allowance is client-asserted (by contract design)
An attacker who shares an account can omit/invent/copy the `device_id` cookie value; a null device id is level `ok` per v4/v5. Compensating controls (IP/country/UA facts on every login, `many_ips`/`many_countries`/`many_devices` flags) live in `device.ts`/`activity.ts` (not owned here). Not hardened further: synthesised device ids would false-positive whole school NATs.

### R1-14 Per-email rate bucket allows distributed lockout of one victim email
Rotating IPs can burn the 20/h `email` bucket and lock one account out for an hour. This is the contract's chosen brute-force trade-off; the per-`ip|email` bucket still stops single-source attacks first, and Turnstile (when configured) raises the cost. Changing limits would break the contract/e2e expectations.

### R1-15 Stolen cookie is replayable from any IP/device until revoke/expiry/30 days
No IP/UA binding by contract (mobile students roam networks; binding would break honest use). R1-10 bounds the lifetime; explicit sign-out and staff revocation kill the session row immediately on the next request. Mitigations are the cookie attributes above plus the device/activity trail.

### R1-16 First-bind account creation with a known code (product design)
Whoever presents a valid unbound personal code with a name+email first creates the student account; anyone holding the shared group code can do the same for any email. This is the v2/v4 product model (paper code handed to the paying student). The per-page watermark/view-code trail is the stated compensating control.

### R1-17 Turnstile `hostname` absent ⇒ accepted
Production Cloudflare siteverify returns `hostname`; the check only fires when present so that test doubles returning `{success:true}` keep working. If a future Cloudflare response ever omitted it, R1-04's host binding would silently not apply.

## For another owner

- **staffPeople / council UI (secret length contract):** sign-in rejects `secret` over 128 chars before the staff check (`MAX_SECRET_LENGTH` in `functions/_lib/routes/auth.ts`). Council creation/reset-password flows must cap manual passwords at 128 chars too, or a legitimately created long password could never sign in. Generated reset passwords (16 chars, v5.11) are unaffected.
- **staffPeople (removal path):** R1-02 relies on council removal setting `users.disabled_at` (per migration 0001). If removal instead deletes the row, the fix is harmless; if it sets neither, re-check that path.
- **Deploy/docs owner:** `assertSameSiteWrite` derives the expected origin from `req.url` (Host). Primary CSRF defence is the un-forgeable cross-site `X-Requested-With` header plus SameSite cookies, but exposing the app via a raw `*.pages.dev`/`workers.dev` host with attacker-controlled Host headers weakens the origin leg. Prefer custom-domain-only exposure in `docs/DEPLOY-CLOUDFLARE.md`.
- **documents/grants owner:** nothing in the owned files serves document bytes; grants/terms/quota enforcement must keep calling `requireCaller`/`getCaller` (which now also enforces R1-02/R1-10) on every request — verified only to the interface level from context, route bodies were out of this slice.
- **device.ts owner:** `deviceFromRequest` falls back to `x-forwarded-for` for display/abuse facts (contract-allowed); in production `cf-connecting-ip` is present and wins, but on any direct-origin exposure the XFF value is attacker-controlled and can manufacture false `many_ips` flags. Rate limiting itself uses only `cf-connecting-ip` and is unaffected.

## Verification

- UNVERIFIED in this batch (headless; no command execution available): TypeScript build, unit tests, and `scripts/e2e-cloudflare.mjs` against `wrangler pages dev`. Integrator should run the normal build + the 155-check e2e (sign-in matrix, removed-council sign-in now expecting generic 401, rate limits, device policy) before deploy. Expected behaviour changes are attacker/malformed-input only: duplicate-cookie rejection, disabled-account sign-in rejection, ≥30-day-old session rejection, non-IP `cf-connecting-ip` treated as absent for rate limiting, uniform PBKDF2 cost on failed sign-ins, and router 404s for encoded-separator paths.
