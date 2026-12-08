# Red-team audit — r2_codes (access codes, crypto, validation, reissue endpoints)

Date: 2026-12-08
Scope reviewed line by line: functions/_lib/crypto.ts, functions/_lib/validate.ts,
functions/_lib/routes/staffReissue.ts, plus (read-only context) auth.ts, http.ts,
staffPeople.ts, migrations/0001_init.sql and contract v5.11. Owned files below were
edited in place; everything else is listed under "For another owner".

Method: attacker first (valid student session, code-sharing student, curious council
member, anonymous scraper, stolen device), then fix. Honest-flow behaviour, routes,
status codes, messages and response shapes from the contract were preserved; behaviour
changes only for attackers, malformed input, races, and codes that were already dead.

## Fixed attacks

### R2-01 — Concurrent resend/regenerate silently overwrites the just-issued code
Attack: two staff calls race (double-click, retry storm, or a malicious council member
racing an honest resend). Both read the same current lookup, both UPDATE; the last
writer wins. The first response contains a plain code that is already dead, and the
student may be handed the dead one (lockout, then a second confusing resend).
Impact: availability/integrity of issuance; no confidentiality loss.
Fix: every in-place swap in staffReissue.ts (resend and regenerate) is now a
compare-and-swap — WHERE id AND code_lookup = observed AND active = observed AND
expires_at IS observed — and a 0-change result returns 409 "That access code changed.
Try again." instead of overwriting. Exactly one concurrent issuance stays live.
Status: FIXED — functions/_lib/routes/staffReissue.ts (handleResendCode in-place
branch, handleRegenerateCode).

### R2-02 — Concurrent resend from a group code mints multiple live personal codes
Attack: student is on a shared group code. Two concurrent resends both take the
"create new personal code" branch, both INSERT+point students.access_code_id. The
loser's code row stays active, bound to the student's email, max_students = 1 with
zero students bound — so the superseded response's code can still sign in and rebind
the student to it (login allows an already-email-bound code with room). Two live
credentials for one student, one of them "killed" on paper.
Impact: extra live credential for the account; kills the one-active-code invariant.
Fix: the INSERT is now INSERT ... SELECT ... WHERE EXISTS (student still active AND
access_code_id IS the observed value) and the pointer UPDATE carries the same guard,
in one DB.batch; a 0-change result returns 409 and a belt-and-braces compensating
DELETE removes the inserted row if the pointer update failed.
Status: FIXED — functions/_lib/routes/staffReissue.ts (handleResendCode new-code branch).

### R2-03 — Read-check-write races against revoke / rebind / deactivate
Attack: council revokes the student (or a login rebinds them to another code, or a
code is deactivated) between the handler's reads and its write. Old code issued a new
live code to a just-revoked student, or overwrote a concurrent deactivation with
active = 1, re-enabling the very code someone had just suspended.
Impact: revocation bypass window; confused issuance.
Fix: new-code path is guarded on status = 'active' AND the observed pointer (R2-02);
in-place swaps are guarded on the observed active flag and expiry (R2-01), so a
suspension landing first makes the reissue fail with 409 instead of resurrecting it.
Status: FIXED — functions/_lib/routes/staffReissue.ts.

### R2-04 — Resending/regenerating an expired code returns a code that is already dead
Attack: personal code expires. Staff resends; the handler preserved expires_at
verbatim while issuing a fresh lookup, so the response code can never log in. Staff
hands the student a dead code (or the UI shows success for a non-working credential).
Same flaw on regenerate without an explicit expires_at.
Impact: availability; false-success delivery to students.
Fix: effectivePreservedExpiry() keeps a still-future expiry verbatim, but an expiry
in the past (or unparsable) clears to null on reissue unless the caller passes an
explicit future expires_at, which parseExpiresAt already forces to be future.
Status: FIXED — functions/_lib/routes/staffReissue.ts (helpers + both branches).

### R2-05 — Council password reset could return a password that was never stored, and revoke sessions unconditionally
Attack: between the target lookup and the batch, the account is deleted, disabled or
role-changed. The old batch still ran UPDATE sessions ... WHERE user_id = ? with no
guard and the endpoint returned {email, password} even when the password UPDATE
matched 0 rows — a dead password handed to the owner, and sessions revoked for a user
who may no longer be council at all.
Impact: false-success credential delivery; stray session revocation.
Fix: password UPDATE is conditioned on role = 'council' AND not disabled; the session
revoke carries an EXISTS guard on the same condition; the batch change count is
inspected and a 0-change password update returns the same 404 as an unknown account.
Status: FIXED — functions/_lib/routes/staffReissue.ts (handleResetCouncilPassword).

### R2-06 — Orphan students row (no users row) was accepted for resend
Attack: an import-desynced students row with no matching users row (FKs off during a
bulk import) passed the old check, which only rejected when a user row existed with a
non-student role. A code could be issued against a nonexistent identity.
Impact: issuance against phantom accounts; later login paths fail inconsistently.
Fix: fail closed — the user row must exist and its role must normalize to 'student',
otherwise the same 404 "Student not found." as a missing student.
Status: FIXED — functions/_lib/routes/staffReissue.ts (handleResendCode).

### R2-07 — Regenerate could deactivate a live code on a representation mismatch
Attack: isActiveFlag normalization was missing; regenerate preserved active only when
the stored value was strictly the number 1. A layer returning true/'1' (test doubles,
future D1 typing changes) silently flipped a live code to inactive on regenerate.
Impact: honest-flow breakage / accidental lockout.
Fix: integerOrNull()/isActiveFlag() normalize 1/true/'1'/'true'; max_students is
compared the same way in resend and regenerate.
Status: FIXED — functions/_lib/routes/staffReissue.ts.

### R2-08 — Reset-password generator had a modulo-biased fallback
Attack: after 50 failed builds the old fallback took randomBytes(1)[0] % 23 and % 8,
which is biased (256 mod 23 = 3, 256 mod 8 = 0 classes get extra weight) for the
first two password characters. Reachability was negligible (~0.8% per build), but a
credential generator should never fall back to biased sampling.
Impact: negligible entropy skew in an almost-unreachable path.
Fix: fallback now uses randomIndexBelow() (rejection sampling against
floor(256/n)*n) to patch a letter and a digit; the main loop is unchanged.
Status: FIXED — functions/_lib/crypto.ts (helper) / staffReissue.ts (generateResetPassword).

### R2-09 — Bidi/format controls accepted in names and labels
Attack: cleanString rejected C0/C1 controls but allowed U+202A–U+202E (bidi
overrides), U+2066–U+2069 (isolates), U+200E/U+200F, U+180E and U+FEFF. A student name
or code label containing them renders reversed/spoofed in the council console and in
the stamped watermark, undermining the "every copy is traceable to your name" story
and enabling display spoofing of staff lists.
Impact: identity-display spoofing; watermark traceability confusion.
Fix: CONTROL_PATTERN in validate.ts now also rejects those ranges; the resend label
builder strips the same set from legacy DB values. Legitimate Arabic/French/Latin
names are unaffected (they do not use bidi overrides).
Status: FIXED — functions/_lib/validate.ts, functions/_lib/routes/staffReissue.ts.

### R2-10 — timingSafeEqual relied on NaN coercion for out-of-range positions
Attack: charCodeAt past the end returns NaN, and NaN | x silently becomes x. Correct
today only because the length XOR is folded in first — fragile under refactor.
Impact: latent comparison bug risk in the one primitive every secret check uses.
Fix: out-of-range positions now read as 0 explicitly; loop still runs to the longer
length with no early exit.
Status: FIXED — functions/_lib/crypto.ts (timingSafeEqual).

### R2-11 — Unbounded randomBytes length and oversized password material (defence in depth)
Attack: no current route exposes these lengths to input (generation uses 1–32 bytes;
PBKDF2 callers cap passwords), but the exported helpers accepted any length, so a
future caller wiring user input to n or to a password would get a memory/CPU DoS.
Impact: latent DoS surface in shared crypto helpers.
Fix: randomBytes caps at 1 MiB (internal uses need 32 bytes); hashPassword rejects
over 8192 chars, verifyPassword returns false over 8192 chars and on non-string
inputs; accessCodeLookup rejects non-string codes. Honest passwords (12–256 chars)
are unaffected.
Status: FIXED (hardening) — functions/_lib/crypto.ts.

## Reviewed, residual by design (not changed)

### R2-12 — Any council member can mint a working student credential (insider trust)
Attack: a council account calls resend/regenerate, receives the plain code once, and
can sign in as that student using the name/email from the Students list. This is the
v5.11 feature itself ("staff copies it or opens a prefilled WhatsApp/email link").
Impact: full student impersonation by a malicious insider.
Mitigations kept: council/owner only, CSRF rule, 30/hour per caller per endpoint,
staff_action audit rows with only action + target uuid (never the code), codes shown
once, old lookup killed in place. Removing the staff-visible code would break the
manual-delivery product requirement.
Status: RESIDUAL — accepted by contract design; audit trail is the control.

### R2-13 — Sequential replay / double-submit of a resend kills the previous code
Attack: staff double-clicks or a client retries after a timeout; the second call is a
new authorized issuance that invalidates the code shown in the first response.
Impact: student handed a dead code; staff confusion. CAS (R2-01) covers true
concurrency, not sequential retries — and an idempotency key is not in the API contract.
Status: RESIDUAL for the UI owner (disable the confirm button while in flight; treat
each response as replacing the last). Server side is behaving per contract.

### R2-14 — Validation failures are not rate-limited (flood of cheap 400s)
Attack: an authenticated council session spams invalid UUIDs/bodies; each request
still pays requireCaller DB reads before the rate-limit registration point.
Impact: low-grade authenticated DoS against D1; anonymous traffic is stopped at
requireCaller (401) with the same read cost shared by every route.
Status: RESIDUAL — expensive operations (code generation, PBKDF2) already sit behind
registerAttempt; flood control belongs at the edge/router layer (see E5).

### R2-15 — Status-code differences reveal account state to staff callers
Attack: resend distinguishes 404 (no student) from 409 (revoked) and regenerate
distinguishes 404 from 409 (group code); reset distinguishes 404 by target class.
Impact: enumeration among already-authorized staff — the same data is available from
the staff student/code lists. Anonymous and student callers only ever see 401/403
from requireCaller before any lookup, and council gets 403 on the owner-only reset.
Status: RESIDUAL — contract-specified codes; no leak beyond the staff audience.

### R2-16 — Weak custom codes and short peppers are deployment choices
Attack: staffPeople accepts caller-chosen codes of 10–72 printable chars (a council
member can pick a dictionary code), and crypto accepts any non-empty pepper while
staffReissue requires at least 16 trimmed chars before issuing. Generated codes are
12 chars from a 31-char alphabet with rejection sampling (~59 bits), and lookup is
HMAC-SHA256, so online guessing is rate-limited and offline guessing needs the pepper
plus a 2^59 search even then.
Impact: only if staff deliberately choose weak codes or deploy a weak pepper.
Status: RESIDUAL — see E2/E6. Generated-code path reviewed clean.

## Reviewed — no exploit found (no change)

- SQL injection: every query in staffReissue.ts, including the new INSERT ... SELECT
  guard and EXISTS clauses, uses bound parameters only; UUID/expiry/reactivate fields
  are type-checked before binding. LIKE escaping (validate.ts likeEscape) is correct
  for ESCAPE '\' callers.
- CSRF: POSTs require X-Requested-With: portal, a same-origin Origin when present,
  and a JSON content type (assertSameSiteWrite); a cross-site form cannot set the
  custom header without a preflight. Bodyless-read fallbacks ignore a spoofed
  Content-Length: 0 in a way that only drops optional fields (reactivate/expiry),
  failing toward preserved state.
- Secrets in logs/errors: reissue logs are fixed strings; activity detail carries
  only action + target uuid; responses go through json() (Cache-Control: no-store).
  Plain codes/passwords exist only in the single response body.
- Owner hiding (inside these endpoints): resend targets students-rows only and now
  fails closed for staff user ids; regenerate returns code-row fields only (no
  created_by); reset is owner-only and returns 404 for owner/student/disabled ids.
- Header/log injection: labels strip controls (now also bidi/format marks); codes are
  generated from a fixed alphabet; expires_at is normalized to ISO or rejected.
- Prototype pollution / shape attacks: JSON bodies are read as records, fields are
  picked explicitly, hasOwnProperty guards expires_at; nothing merges user objects.
- Code generation collisions: pre-check SELECT plus the UNIQUE(code_lookup) retry
  loop covers the check-then-write window; a lost race retries with a fresh code.
- Expiry parsing: strings over 64 chars, unparsable dates and past dates are 400;
  a far-future expiry is a staff prerogative (staff may also create non-expiring
  codes), so no privilege gain.

## For another owner

- E1 — functions/_lib/routes/auth.ts, handleSignin: staff-password verification runs
  PBKDF2 only when the email belongs to a staff account; unknown/student emails
  return measurably faster. The generic 401 masks the message but not the timing, so
  staff emails are enumerable by response time. Add a dummy verifyPassword against a
  fixed hash on the non-staff paths. (Also in auth.ts: a first student sign-in — no
  prior students row — accepts any submitted full_name for a code bound to that
  email; the bound code's label is never compared. If name-binding at first
  redemption is intended, enforce it there.)
- E2 — functions/_lib/routes/staffPeople.ts, handleCreateCode /
  handleCreateCodesBatch: hasActiveBoundCode is check-then-insert, so two concurrent
  creates bound to the same email can both succeed, leaving two live personal codes
  (same class as R2-02, across endpoints). Make the insert conditional or add a
  partial unique index (see E6). Same file: caller-chosen codes ("10–72 printable")
  can be dictionary-weak (R2-16), and council passwords up to 256 chars are accepted
  while sign-in caps secret at 128 chars (auth.ts) — a long-password council account
  could never log in.
- E3 — functions/_lib/routes/staffInsights.ts: confirm ownerHiddenSql / the
  portal_stats owner filter also hide staff_action activity rows whose actor
  (user_id) is the owner, not only rows whose subject is the owner; resend,
  regenerate and reset by the owner produce exactly such rows.
- E4 — functions/_lib/http.ts, handleError: non-HttpError logging includes the first
  200 chars of the exception message. Our handlers catch DB errors locally, but if a
  D1 error ever embeds bound values, they would land in server logs. Consider logging
  only the error name/code class.
- E5 — functions/api/[[route]].ts (integrator): confirm staffReissue is registered
  (order after staffPeople is fine — its shapes do not overlap), and consider edge
  rate-limiting for authenticated validation floods (R2-14).
- E6 — migrations/0001_init.sql (schema owner): after cleaning any existing
  duplicates, a partial unique index on (bound_email) WHERE bound_email IS NOT NULL
  AND max_students = 1 AND active = 1 would close E2 at the schema level.
- E7 — src/services/portalMock.ts (mock owner): mirror the new semantics so the mock
  e2e stays honest — resend/regenerate kill the old code in place, an expired code
  reissues with no expiry unless one is passed, double concurrent issuance keeps
  exactly one live code, and password reset 404s when the target is not an enabled
  council row.
- E8 — Council UI owners (IssuedCodeSheet / Students / AccessCodes / Council panels):
  disable confirm buttons while a reissue/reset request is in flight (R2-13), and
  keep the CSV export to name/email/code only.
- E9 — Deployment/docs owner (.dev.vars.example, DEPLOY runbook): ACCESS_CODE_PEPPER
  is documented as 32+ random bytes; verify production actually sets that length —
  staffReissue fails closed (500) below 16 trimmed chars while sign-in would still
  accept codes under a shorter pepper, an inconsistent half-broken state that should
  be caught at deploy-time validation instead.
