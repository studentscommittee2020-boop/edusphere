# n05 audit — client service layer (portalApi.ts) for contract v4

Owner: n05. Files: `src/services/portalApi.ts`, `docs/PORTAL-API.md`,
this note. Nothing else was changed by this owner.

## What was implemented

Sign-in (v4.4):

- `signIn(input: { email; secret; full_name?; turnstile_token? })`
  now returns `Promise<SignInResult>` instead of `{ role }`. It still
  sends the secret verbatim, lowercases/trims the email, trims and
  omits an empty name, and now sends `turnstile_token` only when a
  non-empty token was supplied. It still requires a valid returned
  `role` before calling `setSession`, and still fails closed without
  storing a session on a contract violation.
- `SignInResult` passthrough: `warning` is copied only when the
  server sent exactly `"device_limit"`; `devices_30d` is copied only
  when it arrived as a finite count (number or numeric string,
  truncated, clamped at 0). A plain successful sign-in still returns
  exactly `{ role }` with no extra keys, so existing deep-equality
  expectations are unchanged. The 403 device-limit refusal is not
  special-cased client-side: the short server message is passed
  through by the existing Edge error handling, which is the copy the
  login page shows.
- `studentLogin({ full_name, email, access_code, turnstile_token? })`
  forwards the optional token and now returns the `SignInResult`
  (role-mismatch sign-out behaviour unchanged). `staffLogin(email,
  password, turnstile_token?)` does the same, so no existing caller
  needs to change; awaiting the extra return value is optional.
- Mock dispatch: `signIn` delegates to `mock.signIn(input)` as before,
  so the mock's `{ role }` / warning behaviour flows through.

Access codes (v4.4):

- `createAccessCode` signature is now
  `{ label; code?; expires_at?; max_students?: number | null; email? }`
  returning `CreatedAccessCode` (`id, label, code, email,
  max_students`). Client validation added before any network call:
  label required; custom code ≤ 128 chars (unchanged); expiry must
  parse (unchanged); a supplied email is trimmed/lowercased and must
  look like an email and be ≤ 254 chars; `max_students`, when present
  and not `null`, must be an integer in 1..2147483647. Body assembly:
  `code`/`expires_at`/`email` only when non-empty; `max_students`
  only when not `undefined`, so an explicit `null` (shared group
  code) is sent as JSON `null` and an omitted value lets the server
  apply its default (1 when an email is bound). The response is
  mapped through a strict `toCreatedAccessCode` validator (id/label/
  code required strings; `email` string-or-null; `max_students`
  parsed or `null`); a malformed response fails the call instead of
  returning a code the UI could mis-store.
- New `createAccessCodesBatch(items: BatchCodeInput[], expires_at?)`
  returning `{ created: CreatedAccessCode[]; failed: { email; error }[] }`.
  Rejects an empty list and lists over 300 before calling (mirrors
  the server cap). Items are normalised to trimmed `{ name, email }`
  with lowercased emails; structurally malformed items become empty
  fields and are reported back by the server per item rather than
  aborting the batch client-side. `failed` entries are mapped with
  an empty-email / generic-message fallback for malformed rows.
  Every `created` entry must map cleanly or the whole call throws,
  because silently dropping an entry would lose a plain code that
  can never be shown again.
- `listAccessCodes` now selects
  `id, label, active, expires_at, created_at, max_students,
  students_used, bound_email` from `access_codes_public` and maps
  each row (`toAccessCodeRow`): rows without id/label are dropped,
  non-boolean `active` becomes `false`, missing v4 columns default
  to `max_students: null`, `students_used: 0`, `bound_email: null`,
  and numeric strings are coerced. Mock dispatch unchanged.

Devices and terms (v4.4):

- New `resetUserDevices(userId): Promise<number>` via `staff-admin`
  action `reset_user_devices`; device headers are attached by the
  existing `invokeEdge` staff-admin path. Empty ids are rejected
  client-side; the `{ deleted }` response is parsed strictly
  (number or numeric string, truncated, clamped ≥ 0) and anything
  else throws the operation fallback.
- New `getTermsStatus(): Promise<TermsStatus>` via RPC
  `terms_status`. Fails closed: a missing/empty `version` throws the
  load fallback instead of guessing `v1`; `accepted` is true only
  for a literal `true`. A JSON-string payload is tolerated by
  parsing it once before the record check.
- New `acceptTerms(version): Promise<void>` via RPC `accept_terms`
  with `{ p_version: trimmedVersion, p_device: deviceId | null }`,
  where the device id comes from the same `getClientInfo()` source
  used for sign-in/track headers. Empty versions are rejected
  client-side.

Document access (v4.4, two-step):

- `getDocumentAccess` real mode now performs grant-then-consume:
  POST `{ document_id, action: "grant" }`, require a JSON record
  with a non-empty string `grant_id` (a 200 carrying an error
  message, or the terms code, is converted to the corresponding
  thrown error; no grant id means the consume call is never made),
  then POST `{ document_id, grant_id }` and read the stamped bytes.
  Both calls carry the session Bearer token, the anon `apikey`, and
  `x-device-id` / `x-session-id` headers, exactly as the single call
  did before. Network failures on either step map to the existing
  connection message; non-200 JSON errors on either step pass the
  short server message through (velocity 429 included).
- View serial: `X-View-Code` is read from the consume response and
  set as `watermark.viewCode` (trimmed, header wins). A `viewCode`
  or `view_code` inside the `X-Watermark` JSON is also honoured when
  no header is present. When neither is present the `viewCode` key
  is absent entirely, preserving the previous `DocumentAccess`
  shape for deep-equality checks.
- Terms routing: exported `isTermsRequiredError(error: unknown):
  boolean` recognises the `terms_required:`-prefixed `Error` this
  layer throws, any message containing `terms_required` or the
  server's "Accept the terms first." copy, and plain objects with
  `code: "terms_required"` (including nested `error.code`). The
  throw itself is produced from either the HTTP `code` field or the
  exact server message on both the grant and consume steps, always
  with the message starting `terms_required: Accept the terms first.`
- Mock dispatch for every new/changed export: `signIn`,
  `listAccessCodes`, `createAccessCode`, `createAccessCodesBatch`,
  `resetUserDevices`, `getTermsStatus`, `acceptTerms`,
  `getDocumentAccess` (and the pre-existing wrappers, which route
  through `signIn`) all delegate to `portalMock` when
  `VITE_PORTAL_MOCK === '1'`, under the same export names.

Everything else (documents, courses/facets, upload/delete, students,
council, stats, activity, devices list, abuse flags, error summary,
tracking batching) is unchanged from the pre-v4 service layer.

`docs/PORTAL-API.md` was updated to v4: new env vars
(`ACCESS_CODE_PEPPER`, `TURNSTILE_SECRET`, `VITE_TURNSTILE_SITE_KEY`),
the `code` error field, the Turnstile + `code_lookup` +
`code_allows_student` + device-policy student-login flow, the
two-step `get-document` exchange with `X-View-Code`, the new
`staff-admin` actions and `CreatedAccessCode`/batch shapes, the
terms RPCs, the widened `access_codes_public` view, and the updated
client signatures.

## Edge cases handled

- Double submit / replay on the client side: `getDocumentAccess`
  never reuses a grant id across calls, never consumes without one,
  and a second click simply requests a fresh grant (server-side
  single-use consumption is n03's atomic update).
- Expired grant between the two calls: surfaces the server's
  "Open the document again." message unchanged; no automatic retry
  loop that could hammer the velocity limiter.
- Huge input: batch creation caps at 300 items client-side before
  serialising; custom codes still capped at 128 chars; `signIn`
  still sends the body the server bounds at 8 KB.
- Malformed server payloads fail closed at every new mapping point
  (sign-in tokens/role, created codes, batch `created`/`failed`
  shape, reset count, terms version, grant id, empty PDF bytes)
  with user-readable fallbacks instead of casts reaching the UI.
- Partial batch success: per-item server failures are returned in
  `failed` alongside all `created` codes; the client does not throw
  away created plain codes because another item failed.
- `max_students` semantics preserved through JSON: explicit `null`
  is sent (shared), omitted stays omitted (server default), values
  are validated as bounded positive integers, and floats/strings
  from JS callers are rejected with a readable message.
- Header parsing: `X-View-Code` and `X-Watermark` going missing or
  malformed degrade to the previous fallbacks (no view code, empty
  watermark name/email) rather than breaking the document open.
- Owner hiding: no new client-side filtering was added anywhere;
  owner-exclusion remains server/RLS-enforced on every read path
  these functions use, including the new terms/device reads.

## Possible breaking points (deliberate, per contract)

- `createAccessCode` now always returns `email` and `max_students`
  keys (possibly `null`). Targeted by the v4 `CreatedAccessCode`
  type; destructuring `{ id, label, code }` callers are unaffected.
- `signIn`/`studentLogin`/`staffLogin` return `SignInResult`
  instead of `{ role }` / `void`. Extra keys appear only when the
  server sends `warning`/`devices_30d`; callers that ignore the
  return value are unaffected.
- `getDocumentAccess` makes two POSTs instead of one. Any test stub
  or proxy that only understands the old single-call shape must be
  updated to answer the grant call first.

## What other owners must do

- n06 (`portalMock.ts`): export, with these exact names and
  signatures, `createAccessCodesBatch(items, expires_at?)`,
  `resetUserDevices(userId): Promise<number>`,
  `getTermsStatus(): Promise<TermsStatus>`,
  `acceptTerms(version: string): Promise<void>`, and update
  `signIn` to return `SignInResult` (warning from the mock device
  count), `createAccessCode` to return `CreatedAccessCode`, and
  `listAccessCodes` rows to carry `max_students`, `students_used`,
  `bound_email`. Mock device-warning and terms seeding must make
  `getTermsStatus` agree with what the app shell shows.
- n02 (`student-login`): success body must include `warning` /
  `devices_30d` exactly as named; the 403 body must be
  `{ error, code: "device_limit" }`; `turnstile_token` accepted in
  the body and `bot_check` used as the `login_failed` reason.
- n03 (`get-document` + stamp): grant response `{ grant_id,
  expires_in }`; consume response must expose `X-View-Code` in
  `Access-Control-Expose-Headers`; terms refusal must carry
  `code: "terms_required"` (or the exact "Accept the terms first."
  message — the client accepts either, on both steps).
- n04 (`staff-admin`): `create_access_codes_batch` response shape
  `{ created, failed }` with `CreatedAccessCode` entries, and
  `reset_user_devices` returning `{ deleted: number }`; honour an
  explicitly-sent `max_students: null`.
- n01 (migration 107): `terms_status()` returns a JSON object with
  `version`/`accepted`; `accept_terms(p_version, p_device)` argument
  names must match (the client sends `p_device`); the
  `access_codes_public` view must expose the six v4 columns the
  client now selects, or the select will error until migrated.
- n08 (login/App/AuthContext): read `warning`/`devices_30d` from the
  `signIn` result (or `studentLogin` result) for the device banner;
  gate `/library` and `/doc/:id` on `getTermsStatus`; route viewer
  failures through `isTermsRequiredError`.
- n09 (viewer): use `isTermsRequiredError` around
  `getDocumentAccess` and render `watermark.viewCode` as the
  `Ref …` line; mock mode supplies the same field.

## Verification

UNVERIFIED: typecheck and tests were not run in this batch (the
batch harness forbids shell access and file reads beyond the
provided context, so no command output could be captured). Claimed
here is implementation against the contract text only. The
integrator must run, and paste output for, at least:

- the project typecheck (strict TS) — `src/services/portalApi.ts`
  must compile against the merged n06 `portalMock.ts` export names
  listed above;
- the vitest suite, especially `src/test/portalMock.test.ts` and
  the new abuse-controls tests, covering: sign-in warning
  passthrough, `createAccessCodesBatch` partial failure,
  `resetUserDevices` count parsing, `getTermsStatus`/`acceptTerms`
  RPC argument names, the two-step `getDocumentAccess` with
  `X-View-Code`, and `isTermsRequiredError` true/false cases;
- a grep of this file for `any` and for leftover markers, expecting
  zero hits introduced by this change.
