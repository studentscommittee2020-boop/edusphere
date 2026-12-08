# p4_people — staffPeople.ts Ponytail trim (audit)

## Changed

1. `functions/_lib/routes/staffPeople.ts` — Deleted PRAGMA schema discovery (`resolveUsersColumns`, `PragmaColumn`, `UsersColumns`, `quoteIdent`) and used the fixed `users` columns from `migrations/0001_init.sql` (`id`, `email`, `full_name`, `password_hash`, `role`, `created_at`) in the role lookup, council list, council create and council remove queries; left a one-line `shortcut:` comment recording the assumption.
2. `functions/_lib/routes/staffPeople.ts` — Replaced the dynamic council INSERT (built column/value lists, `disabled`/`is_disabled`/`is_banned`/`status`/`is_active`/`active` probes) with one static INSERT into the known columns, keeping the email-local-part fallback for the NOT NULL `full_name`.
3. `functions/_lib/routes/staffPeople.ts` — Merged the duplicated staff-target guard in set-status and reset-devices into `studentTargetError`, preserving each handler's distinct 500 message, the single generic staff 403, and the 404 student check (validation order unchanged: body is still read before the guard in set-status).
4. `functions/_lib/routes/staffPeople.ts` — Simplified `lookupUsersRole` to `lookupRole` returning `{ role } | null` (null = lookup failure): not-found, empty role and non-council roles fold together only where every caller already gave them the same outcome (student pass-through, or council-remove 404).
5. `functions/_lib/routes/staffPeople.ts` — Merged the two identical lookup try/catch blocks in `insertAccessCode` into one (same `staff_people_access_code_lookup_failed` log and `{ kind: 'error' }` result; retry/conflict logic unchanged).
6. `functions/_lib/routes/staffPeople.ts` — Dropped redundant trimmed-length pre-checks before `cleanString` for label, batch name and council `full_name` (`cleanString` already trims, bounds and rejects controls; the distinct type-error messages and range messages are unchanged).
7. `functions/_lib/routes/staffPeople.ts` — Compacted `logStaffAction` detail building to a spread and the batch/indexed-failure types to one-line aliases; no other logic touched.

## Deliberately left alone

- Every route, segment shape, 405, HTTP status, error message, response field and log code — the router and all handler contracts are byte-for-byte behaviourally identical.
- `requireCaller` roles, `assertSameSiteWrite` (CSRF), pepper-length check, `parseExpiresAt`, access-code pattern, and all `normalizeEmail`/`cleanString`/`intInRange`/`oneOf` validation at the trust boundary.
- Owner hiding: council/owner student targets share one generic 403, council removal is behind `requireCaller(['owner'])` before its owner branch, and council listing filters `role = 'council'` only.
- Per-handler try/catch returning handler-specific 500 messages: collapsing them into the top-level `handleError` would change messages clients/tests see, so the "repeated try/catch noise" stays where it carries a distinct message.
- Batch protections: 300-item / 512 KB caps, within-batch duplicate detection, active bound-email checks (single and chunked), and sequential inserts with per-item failures sorted by index.
- Council-remove cleanup statements, in order, prepared and run inside the per-statement try/catch so one failure still logs and continues to the guarded DELETE.
- `logStaffAction`'s own try/catch: `deviceFromRequest(req)` is evaluated inside it, outside `logActivity`'s never-throws guarantee.
- `staffReissue.ts` and all other files: not owned by this task, untouched. No new rate limiting was added to staffPeople (out of scope; reissue routes already register attempts).

## Risks for the integrator

- The trim assumes the production/test schema is exactly `migrations/0001_init.sql`. If any deployed D1 or test fixture forked `users` column names (`user_id`, `password`, `email_address`, …) the old PRAGMA discovery masked it and the new direct queries will fail — verify no forked schema exists before merging.
- SQL text for `users` queries changed from quoted/dynamic identifiers to plain static SQL. HTTP behaviour is unchanged on the real schema, but unit tests that match exact SQL strings against this file may need their matchers updated.
- `studentTargetError` folds not-found into `role: null`; do not reuse it anywhere that must distinguish "no users row" from "row with a non-staff role" — those outcomes differ in other contexts (e.g. council removal keeps its own branches).
