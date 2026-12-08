# Audit note f3 — staff code reissue and council password reset (contract v5.11)

## What changed and why

- New file functions/_lib/routes/staffReissue.ts implements the three
  contract v5.11 endpoints as POST routes (405 for other methods on a
  matched path, null for unmatched paths so the router can continue):
  - POST /api/staff/students/:userId/resend-code (council or owner)
  - POST /api/staff/codes/:codeId/regenerate (council or owner)
  - POST /api/owner/council/:userId/reset-password (owner only)
- functions/api/[[route]].ts now imports the new module and registers
  it immediately after staffPeople in the fixed handler order
  (auth, track, terms, documents, staffDocuments, staffPeople,
  staffReissue, staffInsights). Unknown /api paths still return the
  generic 404 from the router.

Behaviour, endpoint by endpoint:

- Resend-code: 404 for a missing student (message "Student not found.",
  matching staffPeople), 409 "Restore this student first." for a
  revoked student. When the student's current code is personal
  (max_students = 1 and bound_email null or equal to the student
  email), only code_lookup is replaced in place on the same row,
  preserving label and binding; expiry is preserved unless expires_at
  is supplied (explicit null clears it), and the row is set active
  because this endpoint has no reactivate option and the caller is
  explicitly issuing a working code to a student whose status is
  active. Otherwise a new personal code is created (label = student
  full name, bound_email = student email, max_students = 1) and
  students.access_code_id is re-pointed in the same DB.batch as the
  insert, leaving a shared group code untouched. The response carries
  email = student email and max_students = 1.
- Regenerate: 409 with the exact contract message for every code whose
  max_students is not 1 (group codes and multi-student codes), 404 for
  an unknown code id. Works for redeemed and unredeemed personal codes
  because it replaces the stored lookup in place (same id, label and
  binding, expiry preserved unless supplied). The active flag is
  preserved unless reactivate is true, so a deactivated code stays
  deactivated without the flag and becomes usable with it.
- Reset-password: owner only (a council caller gets the requireCaller
  403, never a 404 leak). Unknown ids, the owner account, students and
  disabled council rows all return the same 404 "Council account not
  found." so existence is not disclosed. The new password is 16
  characters from the unambiguous letters-plus-digits alphabet (no 0/O
  or 1/I/L look-alikes) drawn with CSPRNG rejection sampling via
  randomBytes, at least one letter and one digit guaranteed. The
  PBKDF2 hash from hashPassword and the revocation of every session of
  that member are written in one DB.batch; the plain password appears
  only in the single response body.

Shared rules applied to all three endpoints: requireCaller first,
then assertSameSiteWrite (CSRF rule), UUID validation, optional body
parsing, then registerAttempt with a per-caller key
(reissue:resend / reissue:regenerate / reissue:reset-password plus
caller user id) at 30 per 3600 seconds, returning 429 when exceeded.
A registerAttempt database failure propagates to the outer handler
and becomes a generic 500, so issuance fails closed. All SQL uses
bound parameters; no user input is concatenated. Candidate codes are
generated with generateAccessCode, stored only as
accessCodeLookup(env, code), and checked for lookup collisions (and,
for replacements, against the outgoing lookup) with retries on the
unique constraint, mirroring staffPeople insertAccessCode. Activity
logging records only staff_action with detail {action, target_id}:
resend_code with the student user id, regenerate_code with the code
row id, reset_council_password with the council user id. Plain codes,
the generated password and target emails never enter detail or logs;
server error logs are constant strings only. Responses use json(),
so every body is Cache-Control: no-store, and errors follow the
{error} shape with contract-exact messages where the contract names
them. Sessions are deliberately not revoked by resend or regenerate:
access is re-derived from the linked code row on every request, and
the lookup swap inside DB.batch means the old string stops working
without a window where the student has no valid code.

## Verified by reading

- functions/_lib/routes/staffPeople.ts: the access_codes insert column
  list and bind order (id, label, code_lookup, active literal 1,
  expires_at, max_students, bound_email, created_by, created_at), the
  personal-code defaults (bound email implies max_students 1), the
  pepper presence guard, the expires_at validation, the
  logStaffAction shape, the student/council 404 messages, and the
  handle/RouteHandler structure with per-module 405 handling and
  handleError wrapping. The new file reuses the same insert columns
  for the created personal code.
- functions/_lib/crypto.ts: generateAccessCode, accessCodeLookup
  (HMAC pepper, upper-trimmed input, throws when the pepper is
  missing), hashPassword (PBKDF2 format), randomBytes and uuid are
  all exported with the signatures used here.
- functions/_lib/auth.ts: requireCaller throws 401 signed-out and 403
  wrong-role; registerAttempt is the single-statement atomic counter
  returning false when over the limit and propagating database errors
  (fail closed), which is why it is called before any mutation.
- functions/_lib/http.ts: assertSameSiteWrite enforces
  X-Requested-With plus Origin and JSON content type on POST;
  readJson enforces the 32 KB bound; json() forces no-store.
- functions/_lib/activity.ts: logActivity accepts the
  {event, user_id, detail, device} row used here and never throws.
- migrations/0001_init.sql: canonical D1 columns for users
  (id, email, password_hash, role, disabled_at), students,
  access_codes (code_lookup unique 64-char hex, active 0/1,
  max_students, bound_email) and sessions (revoked_at), which the new
  queries target directly, matching auth.ts column usage.
- src/types/portal.ts: CreatedAccessCode shape (id, label, code,
  email, max_students); the responses add bound_email and expires_at
  exactly as the existing staffPeople create-code response does, so
  client code typed against CreatedAccessCode keeps working.

## UNVERIFIED

- Typecheck, unit tests and the Cloudflare e2e run were not executed
  for this change (headless batch, no command execution). The
  integrator must run the functions typecheck and add e2e checks for:
  group-codestudent resend creating a personal code while the group
  code still works elsewhere; personal resend keeping the code id,
  killing the old string and preserving or replacing expiry;
  regenerate on an unredeemed personal code; regenerate respecting
  the reactivate flag both ways; group-code regenerate 409; revoked
  student 409; council forbidden from reset-password; owner reset
  revoking prior sessions and the new password signing in while the
  old one fails; owner id returning 404; and the 31st call within an
  hour returning 429.
- ACCESS_CODE_PEPPER must be present and at least 16 characters in
  every environment (contract v5.1 requires 32+ random bytes); when
  missing, these endpoints return a generic 500 and issue nothing.

## Follow-ups for other owners

- Client owner: implement resendStudentCode, regenerateAccessCode and
  resetCouncilPassword in portalApi.ts and portalMock.ts with the
  contract v5.11 semantics (old code stops working at once, shared
  students move to a personal code, revoked student surfaces the
  "Restore this student first." error, council cannot reset
  passwords), plus the IssuedCodeSheet UI and the panel buttons.
  The server already returns the {id, label, code, email,
  max_students} fields those wrappers need.
- E2E owner: extend scripts/e2e-cloudflare.mjs with the checks listed
  under UNVERIFIED, keeping the rate-limit check last for its caller
  or using a dedicated caller so later checks are not throttled.
- staffPeople owner: the pre-existing failures recorded in STATUS
  (council revoke, restore and reset-devices on students returning
  403 because the targetRole.found check is true for student users
  too) still need fixing in staffPeople.ts by checking that the
  target role is actually staff, not merely present. That file is
  outside this change set; the new resend handler avoids the same
  trap by requiring role student when a users row exists.
- Integrator: confirm the router merge keeps staffReissue directly
  after staffPeople, run the typecheck and the full e2e suite, and
  note the one deliberate interpretation for review: rates are keyed
  per endpoint per caller (30/hour each), so the three sensitive
  operations together can reach 90/hour for one caller; change the
  key prefix to a single shared key if a combined cap is preferred.
