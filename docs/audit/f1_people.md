# f1_people — staffPeople.ts target-role bug fix

## Bug

In `functions/_lib/routes/staffPeople.ts`, `handleSetStudentStatus`
(`POST /api/staff/students/:id/status`) and `handleResetDevices`
(`POST /api/staff/students/:id/reset-devices`) refused the request
whenever `lookupUsersRole` found any `users` row for the target id:

```ts
if (targetRole.found) return json(403, { error: 'You do not have permission to do that.' });
```

In the D1 schema every person has a `users` row whose
`role` is `'student' | 'council' | 'owner'`
(`migrations/0001_init.sql`, CHECK on `users.role`), and students
additionally have a `students` row. So an ordinary student target
was misclassified as staff and council callers always got 403 on
revoke / restore / reset-devices. This matches the STATUS failures:
"council revoke/restore/reset-devices on students -> 403".

## Fix

- `lookupUsersRole` still reports whether a `users` row exists, but
  now returns the role trimmed and lower-cased (`null` when absent
  or empty), so callers test a normalized role value.
- Added `isStaffRole(role)`: true only for `'council'` or `'owner'`.
  Row presence alone is never treated as staff.
- Both student handlers now refuse only staff targets:

```ts
if (targetRole.found && isStaffRole(targetRole.role)) {
  return json(403, { error: 'You do not have permission to do that.' });
}
```

  A `role = 'student'` target falls through to the existing
  `students` existence check (404 when there is no student row,
  otherwise the handler proceeds exactly as before: status update
  plus session revocation on revoke, `DELETE FROM user_devices`
  for reset-devices, and the existing `staff_action` activity log).

- Owner hiding: there is no owner-specific branch anywhere in these
  two handlers. A council target and the hidden owner target produce
  the byte-identical generic response — HTTP 403 with
  `{ error: 'You do not have permission to do that.' }` — and no
  email, role, or existence detail beyond that. A council caller
  therefore cannot learn whether an id is the owner. Unknown ids
  keep the pre-existing generic 404 `Student not found.` path via
  `studentExists`. Error paths (role lookup failure, batch failure)
  are unchanged generic 500s, and the CSRF rule
  (`assertSameSiteWrite`) plus `requireCaller(['council', 'owner'])`
  are untouched.

## Every other handler re-checked for the same mistake

`lookupUsersRole` is used in exactly three handlers in this file.
The other two usages and all remaining handlers were re-read:

- `handleRemoveCouncil` (`DELETE /api/owner/council/:id`): already
  correct — it tests the role value, not row presence. Owner target
  -> 403 `Only council accounts can be removed.`, student or unknown
  target -> 404 `Council account not found.`, council target ->
  proceeds and the DELETE is additionally pinned with
  `role = 'council'`. No leak to council callers is possible: the
  handler is owner-only (`requireCaller(['owner'])` runs first and
  gives council callers a generic 403 before any target lookup).
  Left functionally unchanged; added a comment recording this.
- `handleListCouncil` (`GET /api/staff/council`): filters
  `role = 'council'` in SQL, so students and the owner can never
  appear. Correct, unchanged.
- `handleListStudents`: reads only the `students` table; staff
  users have no student row and cannot appear. Correct, unchanged.
- `handleCreateCouncil` (`POST /api/owner/council`): owner-only; it
  checks for an existing `users` / `students` row by email and
  returns one generic 409 for either. That is an existence-conflict
  response to the owner about an email they supplied, not a
  role-based classification of a target id. Correct, unchanged.
- Access-code handlers (`handleListCodes`, `handleCreateCode`,
  `handleCreateCodesBatch`, `handleSetCodeActive`): no target-user
  role lookup at all (codes are keyed by code id / bound email and
  never expose `code_lookup`). Nothing to fix, unchanged.
- Router (`handle`): segment routing and method checks unchanged.

No `any`, no TODOs, no new dependencies, bound parameters only, and
no D1 compound-SELECT terms were introduced.

## Verified by reading (this batch cannot run code)

- Traced both fixed handlers end to end: auth (`requireCaller`
  council/owner) -> CSRF (`assertSameSiteWrite`) -> UUID validation
  -> role lookup -> new staff test -> `studentExists` -> the
  original update/delete + activity log. Student targets now reach
  the `students`-row logic; council and owner targets stop at the
  single generic 403 before any student-row probe or write.
- Confirmed against `migrations/0001_init.sql` that `users.role`
  is exactly `'student' | 'council' | 'owner'`, which is why
  `found` alone was wrong and why the `isStaffRole` test is
  exhaustive for real data.
- Confirmed the generic message and status are unique to this one
  branch, shared by both staff roles in both handlers.
- Runtime status: UNVERIFIED in this headless batch — no commands
  were run here. The fix is a pure condition change on an existing
  lookup; no signatures, routes, or response shapes changed.

## What another owner must do

- Integrator: re-run the typecheck and
  `scripts/e2e-cloudflare.mjs` against `wrangler pages dev`.
  Expected change: the council revoke / restore / reset-devices
  checks on ordinary student targets flip from 403 to 2xx; all
  other checks should be unaffected by this file.
- The remaining STATUS failure (abuse-flags harness reads `f.kind`
  while the API field is `flag`) is outside this file — it belongs
  to the staffInsights owner / the e2e harness owner and was not
  touched here.
- No migration, config, client, or contract change is needed.
