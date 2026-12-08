# f4_client — client-side reissue services (contract v5.11)

## What changed

Append-only edits to the two owned client service files, plus a new test
file.-exported functions mirror `portalApi.ts` function for function, so
callers never need to know whether mock mode is on.

- `src/services/portalApi.ts` (appended at the end of the file):
  - `resendStudentCode(userId, opts?)` — `POST /api/staff/students/:userId/resend-code` with an optional `expires_at`, `X-Requested-With: portal` plus device headers via the shared `apiFetchJson` helper, response mapped with the existing `toCreatedAccessCode`.
  - `regenerateAccessCode(codeId, opts?)` — `POST /api/staff/codes/:codeId/regenerate` with optional `expires_at` and `reactivate` (sent only when a boolean is supplied), same mapping.
  - `resetCouncilPassword(userId)` — `POST /api/owner/council/:userId/reset-password`; the `{ email, password }` body is read with the existing `getStringField` helper and both fields are required before anything is returned.
  - Each function trims and rejects an empty id locally, validates an optional expiry with `Date.parse` (the same check `createAccessCode` uses), dispatches to `mock.<fn>` first when `USE_MOCK` is true, and otherwise reuses the existing user-facing error mapping (`apiFetchJson` / `userFacingError`), so server messages such as `Restore this student first.` and the group-code refusal pass through unchanged while transport internals stay hidden.
- `src/services/portalMock.ts` (appended at the end of the file), using the existing module state (`students`, `accessCodes`, `credentials`), existing helpers (`requireStaffSession`, `requireOwnerSession`, `parseOptionalExpiry`, `generatePersonalAccessCode`, `createAccessCodeRecord`, `randomIntBelow`, `PERSONAL_CODE_ALPHABET`) and the existing `safeRecordStaffAction` wrapper around `recordMockStaffAction`:
  - `resendStudentCode` — staff only; unknown student → `The requested item was not found.`; revoked student → exactly `Restore this student first.`. When the student's current code is personal (`max_students === 1`) and bound to that student's email, its plain `code` is replaced in place (same row id and label, expiry kept unless a new one is supplied), so the old string no longer signs in because mock sign-in searches the same `accessCodes` list. Otherwise (shared group code or none) a new personal code is created with `createAccessCodeRecord` (label = student name, `bound_email` = student email, `max_students` 1), `students.access_code_id` is repointed, and the shared code is left untouched. Logs `resend_code` with `target_id` = the student id only; the plain code exists only in the return value.
  - `regenerateAccessCode` — staff only; unknown code → not found; non-personal code → exactly `Group codes cannot be regenerated. Create a personal code instead.`. The plain code is replaced in place (works for unredeemed and redeemed personal codes alike), expiry is updated only when supplied, `active` is set only when `reactivate === true`. Logs `regenerate_code` with the code row id only.
  - `resetCouncilPassword` — owner only (`requireOwnerSession`, so a council caller is refused with the standard permission message); the lookup filters `role === "council"`, so an unknown id and the owner's own id both produce the not-found error and the owner is never modifiable here. A 16-character password is generated from `PERSONAL_CODE_ALPHABET` (letters and digits without look-alikes) with `randomIntBelow`, stored on the mock credential, and returned once with the member's email. Logs `reset_council_password` with the target id only, never the password.
- `src/test/reissue.test.ts` (new) — vitest, mock mode, same `vi.resetModules()` + `vi.stubEnv("VITE_PORTAL_MOCK", "1")` + dynamic-import pattern as `portalMock.test.ts` so every test reseeds the mock store. Eight tests, well over twelve assertions, covering: resend replaces a personal code in place and the old code no longer signs in (new code does, list never exposes either plain code); a shared-code student (Sara) moves to a personal bound code while the DEMO group code still works for a new student and the personal code rejects a different email; regenerate works for an unredeemed personal code (old rejected, new signs in, list exposes neither); regenerate refuses the group code with the exact contract message and DEMO-1234 still signs in afterwards; owner reset-password returns a 16-character look-alike-free password, the old council password is rejected and the new one signs in as council; a council caller is refused the reset and the password is unchanged; a revoked student (Youssef) is refused resend with `Restore this student first.`; plus unknown-student and student-caller refusals.

## Why

Contract v5.11 makes resend/regenerate/reset staff operations with
one-time plain secrets. The client layer must call the three new Pages
Function endpoints exactly like its neighbours (same-origin fetch, CSRF
header, device headers, `CreatedAccessCode` mapping, readable errors)
and the mock must reproduce the server rules closely enough that the UI
and its tests behave identically in demo mode: old codes die at once,
shared-code students move to personal codes without breaking the group,
group codes cannot be regenerated, revoked students must be restored
first, and only the owner can reset a council password.

## Verified by reading

- Existing neighbouring functions in the supplied `portalApi.ts` context (`setAccessCodeActive`, `resetUserDevices`, `createAccessCode`, `createCouncil`, `removeCouncil`): reused `apiFetchJson`, `toCreatedAccessCode`, `getStringField`, `isRecord`, `USE_MOCK`/`mock` dispatch, `encodeURIComponent` id segments and the operation-specific fallback messages; no new helper was introduced and no existing name was redeclared.
- Existing helpers and state in the supplied `portalMock.ts` context: `requireStaffSession`/`requireOwnerSession` produce the standard permission error; `students`/`accessCodes`/`credentials` are the mutable module arrays sign-in reads; `parseOptionalExpiry` throws the standard expiry message before any mutation happens (expiry is parsed before the code is replaced in both resend and regenerate, so a bad date cannot half-apply); `generatePersonalAccessCode` guarantees the replacement differs from every live code; `safeRecordStaffAction` never logs plain codes or passwords (details carry only `target_id`).
- Seeded mock data used by the tests: Sara/Omar/Lina/Youssef(revoked)/Mariam on the shared `DEMO-1234` code, council `council@example.com` / `council-demo-pass`, owner `owner@example.com` / `owner-demo-pass`, and the sign-in rules in `completeStudentSignIn`/`performSignIn` (bound-email and capacity checks, name must match the stored name for existing students) — test sequences sign in, log out, and re-login as staff wherever the caller role changes.
- Types in the supplied `src/types/portal.ts`: `CreatedAccessCode` is `{ id, label, code, email, max_students }`; the reset result `{ email, password }` matches contract v5.11. No `any`, no TODOs, no new types.

## Not verified here

UNVERIFIED: typecheck and the vitest run — this batch is headless and
cannot execute commands. The integrator must run the project typecheck
and `src/test/reissue.test.ts` (and the existing `portalMock.test.ts`
suites) after combining the appends; the mock-dispatch calls in
`portalApi.ts` only compile once the `portalMock.ts` append is in place,
and vice versa the mock exports are exercised through `portalApi` in
the tests.

## What another owner must do

- Server owner (`staffReissue.ts` + router registration): the three
  endpoints must return exactly `CreatedAccessCode` for resend and
  regenerate (resend must include the student's `email` and
  `max_students: 1`) and `{ email, password }` for reset-password, with
  the contract messages `Restore this student first.` and `Group codes
  cannot be regenerated. Create a personal code instead.` — the client
  passes server messages through its existing mapping, so wording drift
  here is user-visible. Owner-only enforcement and 404-for-owner on
  reset must stay server-side (the mock mirrors it, real enforcement is
  the Function's job).
- UI owner (`IssuedCodeSheet`, Students panel, student drawer, access
  codes list, council accounts panel): call these three functions and
  display the returned plain code/password exactly once; never log,
  persist, or put them in URLs. Council viewers must not see the
  reset-password button (the mock and the server both refuse council
  callers regardless).
- No other client wiring is needed: `signIn` already accepts codes
  case-insensitively through the same mock list, so a resent or
  regenerated code signs the student in with no further client change.
