# p1_auth audit — session, device, activity

## Changed

1. `functions/_lib/auth.ts` — Deleted speculative `userLooksDisabled` probing (status/active/is_active/disabled flags, seven lifecycle timestamps); schema (migration 0001) has only `users.disabled_at`, now the sole check. `isDbTruthy/isDbFalsy` collapsed to one inline active-code check.
2. `functions/_lib/auth.ts` — Deleted local `errorCodeForLog`/`nonEmptyString` copies; imports the shared helpers from `device.ts`. `cookieIsSecure` and `parseTimeMs` compressed with identical outcomes.
3. `functions/_lib/device.ts` — `errorCodeForLog`, `trimmedString`, `isRecord` now exported once here and reused by `auth.ts`/`activity.ts` (previously copy-pasted in all three files, plus `asNonEmptyString` variants).
4. `functions/_lib/device.ts` — `cleanText` reimplemented as filter-lone-surrogates + code-point slice (equivalent for astral/lone-surrogate inputs); Windows NT switch became a lookup map; bot/in-app substring chains became arrays with `.some()`; `isValidIpv6`/`isValidIpv4` loops compressed.
5. `functions/_lib/activity.ts` — Deleted local `errorCodeForLog`/`isRecord`/`asNonEmptyString`; device-field cleaning inlined at the bind site via `cleanField(rawDevice.*)`.
6. All three — Module/function docblocks trimmed to the load-bearing contract; no SQL, bind order, cookie attributes, statuses, messages, export names or log event names changed.

## Deliberately left alone

- `parseUserAgent` browser/OS/device-type order and regexes — unit tests pin exact labels; only formatting changed.
- Cookie building/parsing (Secure-on-local-http exception, Max-Age/Expires, invalid-value rejection) and sliding refresh — pinned by session-cookie tests.
- Atomic `registerAttempt` INSERT…SELECT…WHERE COUNT, `devicePolicy` 30-day/4-warn/6-block rules, `recordLoginDevice` severity-before-upsert and its three batch writes — security behaviours, unchanged.
- `logActivity` 50-row cap, UUID existence caches, identity cache, authoritative-DB-role rule, 2000-char detail cap — prevents N+1 round-trips and owner-filter spoofing.
- `ownerHiddenSql`/`ownerHiddenActivitySql` fragment text and alias validation — callers embed these verbatim; tests assert substrings.
- IPv6 validator structure — a URL-parser shortcut was rejected: WHATWG parsing differs on leading-zero IPv4 tails and other edge inputs the current tests cover.

## Risks for the integrator

- If a future migration adds another lifecycle column to `users` (e.g. `suspended_at`), `getCaller` will not honour it until `userLooksDisabled` is extended — deliberate, since migration 0001 defines only `disabled_at`.
- Unified `errorCodeForLog` now uses the `device.ts` control range (`\u007F-\u009F`) in auth/activity logs too; log codes only, no API surface change.
- `access_codes.active` check accepts `1/true/'1'/'true'/'TRUE'`; D1 stores INTEGER 0/1, so other spellings would now fail closed.
- New internal exports from `device.ts` (`errorCodeForLog`, `trimmedString`, `isRecord`) — additive only; no existing export removed or renamed.
- UNVERIFIED: no tests were run in this headless batch. Integrator must run `device.test.ts` (UA/cleanText/cookie/owner-hidden cases) plus the 132-check e2e script before merge.
- Skipped: no new abstractions, config or dependencies added; `SELECT u.*`/`SELECT *` in identity/student/code lookups kept verbatim because mock/e2e DBs may key on the existing query shapes.
