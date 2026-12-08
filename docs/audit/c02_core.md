# c02 — Core shared modules audit

Files owned: `functions/_lib/env.ts`, `functions/_lib/http.ts`,
`functions/_lib/crypto.ts`, `functions/_lib/validate.ts`,
`functions/_lib/__tests__/core.test.ts`.

## What was ported

- **env.ts** — the exact contract v5.10 types: `Env`, `Role`,
  `Caller` and `RouteHandler` (with `segments` = path after
  `/api`, split on `/`, and `waitUntil`). No runtime logic.
- **http.ts** — the Pages-Functions replacement for the Supabase
  `_shared/common.ts` JSON/CORS helpers. `json()` always sends
  `Cache-Control: no-store` and `Content-Type: application/json`
  (the no-store value wins over any caller-supplied header).
  `HttpError`/`fail()` give every route one throwable error type.
  `readJson()` reads the body **streaming** with a byte cap
  (default 32 KB): it honours a declared Content-Length, cancels
  the reader the moment the cap is exceeded (so chunked bodies
  without Content-Length cannot bypass it), counts multibyte
  UTF-8 in bytes, decodes with a fatal UTF-8 decoder, and
  requires a top-level JSON object — invalid JSON, arrays and
  scalars are 400, oversize is 413. Bodies without a readable
  stream (test doubles) fall back to `text()` plus a byte-length
  check. `assertSameSiteWrite()` implements the v5.2 CSRF rule,
  `clientIp()` returns only `cf-connecting-ip` (never
  `x-forwarded-for`), and `handleError()` maps `HttpError` to its
  status/message/code and everything else to a generic 500 that
  never leaks the underlying message.
- **crypto.ts** — WebCrypto-only helpers. `uuid()` wraps
  `crypto.randomUUID()`; `randomBytes()` chunks around the
  64 KB `getRandomValues` limit; `b64url()`/`fromB64url()` are
  padding-tolerant on decode and strict on alphabet.
  `sha256Hex` and `hmacHex` return lowercase hex.
  `accessCodeLookup(env, code)` is exactly
  `hmacHex(ACCESS_CODE_PEPPER, upper(trim(code)))` and throws when
  the pepper is unset/blank (fail closed). `generateAccessCode()`
  returns `XXXX-XXXX-XXXX` and `generateViewCode()` 8 chars, both
  from the 31-char alphabet `ABCDEFGHJKMNPQRSTUVWXYZ23456789`
  with **rejection sampling** (bytes >= 248 discarded) over
  `crypto.getRandomValues`. `hashPassword()` emits
  `pbkdf2$210000$<salt b64>$<hash b64>` (PBKDF2-SHA256, 16-byte
  salt, 32-byte key); `verifyPassword()` parses that format,
  derives with the stored parameters and compares in constant
  time via the exported `timingSafeEqual()` (no early exit; the
  length difference is folded into the accumulator). Malformed
  stored hashes return `false` — verify never throws.
- **validate.ts** — total (never-throwing) validators:
  `isUuid`, `normalizeEmail` (trim + NFC + lowercase, single
  `@`, sane local-part dots, labelled domain with an alphabetic
  TLD of >= 2 chars), `cleanString` (NFC, trimmed, length-bounded,
  no control chars — internal tabs/newlines are rejected),
  `intInRange` (numbers and decimal strings, inclusive bounds),
  `oneOf`, and `likeEscape` for `LIKE ... ESCAPE '\'`.
- **core.test.ts** — vitest (Node environment, global crypto)
  coverage for all of the above: known SHA-256/HMAC vectors,
  code formats and alphabet exclusion (no `0 1 I L O`), PBKDF2
  format/salt-uniqueness/verify/tamper/malformed cases, streaming
  and default body caps including multibyte counting, the full
  CSRF matrix (valid, multipart, bodyless DELETE, safe-method
  no-op, missing header, wrong origin, wrong content type),
  `cf-connecting-ip`-only behaviour, and every validator's
  accept/reject edges. Run with
  `npx vitest run functions/_lib/__tests__/core.test.ts`.

## Edge cases handled

- Oversize bodies: declared Content-Length over the cap fails
  before reading; streaming reads cancel at the cap; the
  65 536-byte `getRandomValues` ceiling is chunked.
- `verifyPassword` with garbage, truncated, wrong-scheme,
  zero-iteration or absurd-iteration stored values returns
  `false` instead of throwing or burning CPU (iterations are
  capped at 2,000,000; salt/hash lengths at 1024 bytes).
- `timingSafeEqual` with different lengths (including embedded
  NULs) still returns `false` without an early content exit.
- `handleError` with a non-`HttpError`, or an `HttpError` with an
  out-of-range status, degrades to the generic 500; only the
  error class name is logged server-side.
- CSRF: header values are trimmed and case-folded for
  `X-Requested-With`; Origin comparison is against
  `new URL(req.url).origin` and the opaque `null` origin fails;
  multipart content types with parameters (`; boundary=...`)
  are recognised.
- `readJson` on an empty body, a JSON array/scalar, or invalid
  UTF-8 is a clean 400, not a platform exception.

## Deviations from the reference (and why)

1. **No CORS helpers.** Same-origin Pages Functions make the
   Supabase `corsHeaders`/`handleOptions` machinery unnecessary;
   the router owns method handling. `json()` therefore emits no
   CORS headers.
2. **No legacy bcrypt code path.** v5 keeps only the HMAC
   `code_lookup`; `verify_access_code` (bcrypt scan) has no
   equivalent here and must not be reintroduced.
3. **Default body cap is 32 KB, not 8 KB.** The old student-login
   8 KB cap becomes an explicit `readJson(req, 8192)` at that
   route (see below); the shared default follows v5.4.
4. **Bodyless DELETE passes the content-type check.**
   `assertSameSiteWrite` requires `application/json` or
   `multipart/form-data`, but a DELETE with no body carries no
   Content-Type from plain `fetch`. The `X-Requested-With:
   portal` requirement (which forces a CORS preflight cross-
   origin) plus the Origin check still apply. Clients should
   nevertheless send `Content-Type: application/json` on every
   write, including bodyless ones.
5. **`normalizeEmail` is stricter than the old loose regex.**
   It requires a dotted domain with an alphabetic TLD of >= 2
   chars and rejects dot/hyphen nonsense in labels. Real student
   and staff addresses are unaffected; dotless intranet-style
   addresses (`a@b`) are rejected by design.
6. **`Env` omits `OWNER_EMAIL` / `OWNER_PASSWORD_HASH`.** v5.1
   prose lists them as bootstrap-only, but the authoritative
   v5.10 signature does not include them as runtime bindings.
   The bootstrap script reads its password from a file/env
   outside the Pages bindings; no route should depend on them.
7. **`verifyPassword` tolerates stored parameter variation.**
   Hashing always emits the contract parameters (210000
   iterations, 16-byte salt, 32-byte key), but verification reads
   iterations/salt/key-length from the stored string (bounded)
   so a bootstrap hash produced by Node crypto verifies too.
8. **HMAC pepper keying.** `hmacHex`/`accessCodeLookup` key the
   HMAC with the pepper string's UTF-8 bytes (the reference edge
   function behaviour), not with a base64 decoding of the env
   value. Every writer and reader must go through this helper so
   the choice stays consistent; generate the pepper with
   `wrangler pages secret put` as an opaque random string.

## What another owner must do

- **c01 (wrangler/secrets):** bind `DB` and `LIB` under exactly
  those names; provide `SESSION_SECRET` and
  `ACCESS_CODE_PEPPER` as non-blank strings (locally via
  `.dev.vars`, production via `wrangler pages secret put`).
  `verifyPassword`/`accessCodeLookup` fail closed without them.
- **c03 (auth):** store only `sha256Hex(rawSessionId)` in
  `sessions`; mint raw ids with `randomBytes(32)` + `b64url()`;
  call `assertSameSiteWrite` before any state-changing logic and
  let `handleError` shape every failure. Re-derive role/access
  per request as v5.2 requires — this module deliberately does
  not cache identity.
- **All route owners:** wrap handlers so thrown `HttpError`s and
  unexpected exceptions both reach `handleError`; pass explicit
  caps to `readJson` where the endpoint is tighter than 32 KB
  (sign-in: 8192); never build SQL by string concatenation —
  use bound parameters, `likeEscape` for LIKE patterns.
- **c04 (sign-in route):** the generic 401 stays generic; only
  the post-credential `device_limit` 403 may surface detail, per
  v5.2. Use `verifyPassword` for staff and `accessCodeLookup`
  for student codes; never log either secret.
- **c05/c06 (documents/codes):** generate plain codes only via
  `generateAccessCode()`/`generateViewCode()` (shown once /
  stamped per view), store only lookups and hashes, and return
  stamped content fail-closed.
- **c08 (client):** send `X-Requested-With: portal` and
  `Content-Type: application/json` on every POST/DELETE
  (including sign-out and DELETEs), and multipart only for
  upload — the CSRF helper assumes it.
- **c09 (scripts):** the owner bootstrap hash must use the
  `pbkdf2$<iterations>$<salt b64>$<hash b64>` format above
  (210000 iterations recommended); e2e calls must send the
  portal header or every write will 403.

## Verification status

This batch is headless: the tests above were written but not
executed here. They are the machine check for this module; typecheck
and `npx vitest run functions/_lib/__tests__/core.test.ts` remain
UNVERIFIED until run by the integrator.
