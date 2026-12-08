# p6_api audit — src/services/portalApi.ts

## Changed

1. src/services/portalApi.ts — Replaced the long if-chain in `mapServerErrorMessage` with an ordered pattern table (`ERROR_RULES`, `null` = caller fallback), keeping the same precedence groups and the same user-facing messages; merged the two same-outcome permission groups and the JWT/session-expiry groups.
2. src/services/portalApi.ts — Merged duplicated scalar parsing into one `rawNumber` core behind `toCountValue`/`parseOptionalCount`, and replaced the separate limit/offset/RPC-hours normalizers with one `clampCount` plus `normalizeDocumentOffset`, keeping every default and clamp (documents 200/1..500, activity 100/1..500, RPC windows 24/168 clamped 1..720).
3. src/services/portalApi.ts — Added one `fetchList` helper (extract array under the same keys, throw the same fallback when absent, drop rows whose mapper returns `null`) and used it for documents, facets, students, access codes, council, activity, devices, abuse flags and error summary, preserving each endpoint's keys, fallback text and device-header flag.
4. src/services/portalApi.ts — Unified device mapping: `deviceFromRecord` now backs both `toDeviceInfo` (nested record) and `toActivityEvent` (flat fields), which previously spelled out the same eleven fields twice.
5. src/services/portalApi.ts — Extracted shared trim/validate helpers (`trimmed`, `cleanEmail`, `requireId`, `cleanExpiresAt`, `setParam`) used by sign-in, code creation/batch, resend/regenerate, terms and every id-taking staff call, keeping the exact error strings and validation order.
6. src/services/portalApi.ts — Shared the student/staff role guard in `signInChecked`: both still sign out the just-created session on a role mismatch and throw the same generic sign-in message, and both still pass the turnstile token to the mock layer only when it is a non-empty string.
7. src/services/portalApi.ts — Reused `parseJsonSafe` for grant/open error bodies and deleted the duplicate clone-based `readJsonPayload` (the error body is never read again after parsing), and funnelled all fetch-failure mapping through one `networkError` helper.
8. src/services/portalApi.ts — Collapsed the three repeated try/catch progress callbacks in `uploadDocument` into one `report` helper, dropped the `SignInResponse` cast in favour of reading the record with the existing field helpers, and shortened comments/formatting throughout (header rationale for verbatim secrets, role guessing, grant steps, `%PDF-` magic checks and XHR progress kept in short form).

## Deliberately left alone

- Every export name and signature, every route, method, header (`X-Requested-With`, device headers, `keepalive` on track), request-body shape, and the mock-first delegation in each function — other code and tests depend on all of them.
- The two-step document grant/open exchange, the `terms_required:` error signalling, `isTermsRequiredError` semantics, the 204 handling in `apiFetchJson`, and logout treating HTTP 401 as success.
- All user-facing error text and its precedence, including the technical-term scrubbing (constraint/postgres/jwt/schema), the 160/500-character caps, and the generic sign-in message that avoids leaking which sign-in field was wrong.
- The tolerant payload mappers and their alternate keys (`flag`/`kind`, `doc_count`/`count`, `user_id`/`id`, nested-or-flat error bodies, minimal `{ id }` upload success body filled from caller-supplied meta) — older payloads and existing fixtures may still use them, so dropping them would be a behaviour change.
- `trackEvents` batching at 25 events / 28,000 body characters with every failure swallowed, since the server rejects oversized posts and tracking must never break the page.
- Client-side PDF checks (extension/MIME/size) deferring magic-byte verification to the server, and the XHR upload path needed for per-row progress in the batch uploader.
- The plain-object fallback in `getResponseHeader` (labelled with a `shortcut:` comment) — test doubles may not provide a real `Headers` object, so removing it risks breaking tests for no user benefit.

## Risks for the integrator

- UNVERIFIED: this batch is headless, so no typecheck, unit test or the 132-check end-to-end script was run here; please run the existing suite and confirm the error-message table against any tests that assert precedence for compound server messages (groups with identical outcomes were merged, which is only observable if one message matches two merged groups).
- `fetchList` applies the same drop-null-row behaviour the individual loops had, but it reads the payload through the same `extractArray` keys — worth a quick check that no test mocked a non-record row expecting it to reach a mapper (mappers that took `unknown` already rejected non-records themselves).
- Grant/open error parsing now reads the body once via `parseJsonSafe` instead of via `clone()`; this is safe because the body is not read again on the error path, but a mock that only implements `clone().json()` without `json()` would need updating.
- Skipped per ponytail: no new tests were written for the internal helpers (their inputs are the already-tested public functions), and nothing outside the two owned files was touched — the integrator should confirm no other file imported the removed internal helpers (they were not exported).
