# Audit b02 — shared device module, track edge function, config

Scope owned by this audit: `supabase/functions/_shared/device.ts`,
`supabase/functions/track/index.ts`, `supabase/config.toml`, and this
note. Method: static line-by-line verification against CONTRACT v3
(§v3.2 device columns and log_activity semantics, §v3.3 device/track
specs, §v3.9 council visibility) plus the STATUS block supplied with
the task (client typecheck clean; edge functions and migration 104
not yet run — see U2/U4 below). No files outside the owned set were
changed; no dependencies were added.

## Verified (no change needed)

1. `device.ts` exports exactly the contract surface:
   `DeviceFacts`, `parseUserAgent`, `cleanText`, `cleanDetail`,
   `deviceFromRequest`, `logActivity` — same names, signatures and
   return shapes other functions import.
2. `parseUserAgent` ordering is correct: bot/in-app first,
   Samsung/Edge/Opera/Firefox/Chrome-iOS tokens before the generic
   Chrome check, Chrome before Safari; Windows Phone before Android;
   iPadOS via `iPad` or Macintosh+Mobile; Android without a Mobile
   token and `SM-T…` classify as tablet; empty UA returns
   `unknown`/`null` instead of throwing.
3. `deviceFromRequest` header trust matches §v3.3: country is two
   uppercase letters with `XX`/`T1` dropped, city is
   percent-decoded once with a safe fallback, user-agent is capped
   at 300 chars, `device_id`/`session_id` are accepted only when
   they match `^[A-Za-z0-9_-]{16,64}$` (client object first, then
   `x-device-id`/`x-session-id` headers), screen must match
   `^\d{2,5}x\d{2,5}$`, language ≤ 20 and timezone ≤ 64 chars.
4. The display IP source order is `cf-connecting-ip`, else first
   `x-forwarded-for` entry, else null — used for display/abuse flags
   only, never for rate limiting (see 10).
5. `cleanDetail` enforces the contract caps before this audit's
   hardening: ≤ 20 keys, keys ≤ 40 chars, string values ≤ 300 chars,
   flat primitives only, non-finite numbers to null, nested values
   dropped.
6. `logActivity` calls the service-role `log_activity` RPC, is a
   no-op on an empty batch, never throws, and logs only an error
   code — never row contents, tokens or credentials.
7. `track` returns generic JSON for every failure (400 invalid,
   413 too large, 405 wrong method, 429 rate limited, 500 generic,
   503 not configured) and contains no secret-bearing log lines:
   rate-limit/doc-lookup failures log only an error code and the
   internal limit value.
8. `track` body handling matches §v3.3: hard 32 KB cap enforced on
   the byte stream (chunked bodies without Content-Length cannot
   bypass it, multibyte UTF-8 counted in bytes) plus a declared
   Content-Length pre-check; `events` must be an array of ≤ 25.
9. Identity handling matches §v3.3: optional caller via `getCaller`
   + `getRole`; a null role (revoked student, unknown account,
   expired access code) is treated as anonymous. Anonymous callers
   may send only `page`, `client_error`, `consent`; authenticated
   callers may send all seven track event types; anything else is
   silently dropped from the batch, not rejected wholesale.
10. Rate limiting matches §v3.3: `register_login_attempt` with
   `trk|<ip>` at 600/hour (IP from `cf-connecting-ip` only — never
   the spoofable XFF display value) and, when authenticated,
   `trk|<user_id>` at 1500/hour; RPC failure → generic 500, exhausted
   bucket → 429. The IP check runs before token validation, so an
   exhausted bucket never triggers `auth.getUser` work.
11. No client field is trusted for identity or severity: `user_id`,
   `email` and `role` come from the verified caller, severity is
   server-set (`violation` → 1, else 0, client value ignored), and
   `doc_id` is kept only when it is a UUID and a document lookup
   (one `.in()` query per batch of distinct ids) finds it — unknown
   ids become null and processing continues. A lookup error fails
   open for tracking (titles map stays empty) and logs only a code.
12. CORS is request-scoped: `track` passes the request to
   `handleOptions`/`json` in `_shared/common.ts`, resolving the
   allow-origin per request with `Vary: Origin` (see U1 for the
   allow-headers dependency owned elsewhere).
13. Fail-safe logging holds in `track`: rows are written through
   `logActivity`, which swallows RPC failures, so a logging outage
   degrades to dropped events rather than a broken client response.
14. `config.toml` gateway settings match §v3.3: `verify_jwt = false`
   for `student-login` and `track` (both must accept anonymous
   requests and re-check identity in the handler), `true` for
   `get-document` and `staff-admin`; `_shared` correctly has no
   function entry. No role gate exists in track/device/config that
   would hide any tab from council (§v3.9): `council` and `owner`
   callers both resolve as authenticated staff here, and owner
   hiding is enforced at the database read layer (w01, see U2).
15. Strict typing preserved: no `any` in either TypeScript file, all
   external input passes through `unknown` + narrowing helpers, and
   no new imports or dependencies were introduced.

## Defects found and fixed

1. `_shared/device.ts` — display IP accepted any string up to 64
   chars from `cf-connecting-ip`/`x-forwarded-for`, so hostnames,
   ports, zone ids and garbage were stored as addresses and could
   fork or poison the `many_ips` abuse buckets. Fixed with a strict
   IPv4/IPv6 literal validator (`cleanIp`): bracketed IPv6 is
   unbracketed, IPv6 output is lower-cased, everything else → null.
2. `_shared/device.ts` — `cleanText` truncated by UTF-16 code units,
   which can split a surrogate pair, and passed lone surrogates
   (producible via `\ud800` JSON escapes) through, which Postgres
   text/jsonb cannot store — one such value could fail a whole
   `log_activity` batch. Fixed: truncation is now by code points and
   lone surrogates are dropped.
3. `_shared/device.ts` — `cleanDetail` accepted `__proto__`,
   `constructor` and `prototype` keys and keys containing lone
   surrogates. Fixed: those keys are now skipped, so a crafted
   detail object can neither mutate prototypes nor poison the RPC.
4. `_shared/device.ts` — UA parser reported Brave, Yandex, Vivaldi,
   DuckDuckGo and UC Browser as Chrome/Safari (their UAs embed
   Chrome/WebKit tokens), and missed generic headless agents,
   Bytespider and Meta's external crawlers. Fixed: those browser
   tokens are now recognised before the generic Chrome check, and
   `headless`/`bytespider`/`meta-external…` join the bot signals.
5. `_shared/device.ts` — `logActivity` forwarded an unbounded row
   array (the RPC only ever processes the first 50) and logged the
   raw upstream error code. Fixed: rows are sliced to 50, non-array
   input is a no-op, and the logged code is stripped of control
   characters and truncated to 64 chars.
6. `track/index.ts` — the rate-limit key accepted any 64-char
   `cf-connecting-ip` value, including one containing the `|`
   key delimiter, letting a crafted header smuggle collisions
   between IP and user buckets. Fixed: the value is now accepted
   only when it consists of IP-literal characters with at least one
   hex digit and a `.` or `:` (and is lower-cased so IPv6 case
   cannot fork buckets); anything else uses the shared `unknown`
   bucket.
7. `track/index.ts` — per-IP rate accounting ran only after the
   body was read and JSON-validated, so malformed or chunked floods
   were rejected without ever consuming quota. Fixed: the IP check
   now runs before the body is read (after the cheap declared
   Content-Length pre-check, which still returns 413 immediately);
   malformed bodies now consume quota like any other attempted call.
8. `track/index.ts` — the client-supplied `path` was stored
   verbatim (≤ 500 chars), so a query string or fragment appended
   by a client (potentially carrying a token or email) would land
   in the staff-only activity stream. Fixed: the path is cut at
   the first `?`/`#` server-side before cleaning, so only the route
   portion is ever stored.
9. `track/index.ts` — logged error codes were unsanitised (same
   issue as fix 5). Fixed: control characters stripped, truncated
   to 64 chars, empty → `unknown`.
10. `track/index.ts` — the configuration check treated a
    whitespace-only `SUPABASE_URL`/`SUPABASE_SERVICE_ROLE_KEY` as
    configured and failed later with a generic 500. Fixed: env
    values are trimmed before the emptiness check, so the 503
    "not configured" path fires correctly.
11. `config.toml` — comments said "the other functions require a
    valid JWT" directly above a `verify_jwt = false` track entry,
    and the `project_id` guidance was ambiguous enough to invite
    deploying against a made-up ref. Fixed: comments now state the
    per-function rule accurately and instruct `supabase link` to
    rewrite `project_id`. No `verify_jwt` value was changed.

## Not fixed here / other owners must act

1. `supabase/functions/_shared/common.ts` (owner w04) — `track`
   depends on its per-request CORS resolution, its
   `Access-Control-Allow-Headers` including `x-device-id` and
   `x-session-id` (verified present in the supplied context), its
   fail-closed `getCaller`/`getRole` (including
   `student_access_active` for students), and the three-argument
   `json(status, body, req)` signature. Any change there must keep
   those behaviours; this audit could not edit that file.
2. `supabase/migrations/104_activity_devices.sql` (owner w01) — the
   RPC contracts relied on here (`register_login_attempt(p_key,
   p_limit, p_window)`, `log_activity` first-50/sanitisation,
   owner-hiding RLS on the read side) are assumed from CONTRACT v3.
   Per the STATUS block, migration 104 has not yet been run against
   a real database; that verification is still outstanding.
3. `docs/DEPLOY-CLOUDFLARE-SUPABASE.md` (deploy owner) — confirm on
   the deployed Supabase edge that `cf-connecting-ip` is present
   and cannot be spoofed by direct callers. If it is absent, every
   caller shares the `trk|unknown` bucket: fail-closed, but one
   noisy client (or a tracker bug) could throttle tracking for all
   users for an hour. This is an infra fact to verify at deploy
   time, not something the function can decide locally.
4. Runtime verification outstanding for both TypeScript files
   (UNVERIFIED): this batch is headless, so no Deno check or smoke
   test was run. Before production, run `deno check
   supabase/functions/track/index.ts` and a local smoke pass
   (anonymous `page`/`client_error` accepted, anonymous
   `doc_open` dropped, revoked-student bearer treated as anonymous,
   oversized/malformed bodies counted against the IP bucket,
   429 after the bucket fills) against `supabase functions serve`.
5. `track`'s `accepted` count reports rows handed to `logActivity`,
   which by contract returns `void` and swallows RPC failures — so
   on a logging outage the count is "submitted", not
   "database-confirmed". This is the deliberate fail-safe semantics
   of §v3.3 (tracking must never break the client); if confirmed
   counts are ever required, that needs a contract change owned by
   the device-module and database owners together.
6. UA classification remains heuristic (no TV/console category
   exists in `DeviceFacts`, and some webviews/TVs will still report
   as desktop/unknown). The categories now cover every browser
   family the contract names; further tokens should only be added
   with real-world UA samples, not speculation.
