# Audit F6 — scripts/e2e-cloudflare.mjs (v5.11 checks, abuse-flag field, error snippets)

## Scope

Only two files are owned here: `scripts/e2e-cloudflare.mjs` and this note.
No backend, client, or docs file was edited. The known backend failures
reported in the status block (council revoke/restore/reset-devices returning
403 from `staffPeople.ts`) are out of scope for this file and are not masked
by these changes; with the new snippets they will now print the server
error text, which should make that bug faster to confirm.

## What changed and why

### 1. Abuse-flags check now reads the `flag` field

The harness read `f.kind`, but the API follows `AbuseFlag` in
`src/types/portal.ts`, whose discriminator is `flag`. Both the polling
predicate and the final assertion now use a `flagKindOf` helper:

- `flagKindOf(row) = row?.flag ?? row?.kind ?? null`

`kind` is kept only as a fallback so older fixtures still work. The failure
detail also lists the discriminators actually returned
(`flags=2:violations,missing`), so a future field rename is visible from the
test output instead of a bare count.

### 2. Every failing check prints the response error snippet

- `errSnippet(body)` returns only the JSON `error` string, control
  whitespace collapsed, truncated with `.slice(0, 120)`. It never reads the
  `Cookie` header, `Set-Cookie`, `code`, `password`, tokens, or any other
  field, and it never returns a raw body.
- `readJson` captures that snippet whenever an error body is parsed.
- `discard` was upgraded in the same safe way: it still consumes the body,
  but only attempts a JSON parse for `application/json` responses of at
  most 64 KB, and only to extract the same truncated `error` field. PDF
  and other binary bodies are consumed untouched.
- `check` appends `error="..."` to a failing line if a snippet was captured
  since the previous check, then clears it, so a stale error from an earlier
  passing step cannot be attached to an unrelated later failure.
- `detailWithErr(detail, body)` is used explicitly in all new checks for
  the same purpose without duplicating the snippet when `check` would add
  it again.

This makes previously opaque failures (for example a bare `status=403`)
read as `status=403 error="..."` with the first 120 characters of the
server's generic message. Success lines, pass/fail counts, exit code, and
all existing assertions are unchanged.

### 3. Contract v5.11 checks added (23 new checks)

Inserted after the velocity-throttle section and before the
shared-code deactivation section, so the existing run order is preserved:

- **Resend to a personal-code student** (`personalEmail`): CSRF probe first
  (403 without `X-Requested-With`), then a successful council resend
  returns a new plain code different from the old one; the **old personal
  code then fails sign-in with the generic 401** and the **new code signs
  the student in** as `student` with a session cookie.
- **Resend to a shared group-code student**: the velocity student is used
  deliberately (see "Sequencing" below). The resend returns a fresh code;
  a brand-new student can still sign in with the **shared group code**
  (group code untouched for others); the resent student can no longer sign
  in with the group code (generic 401) and **can sign in with the new
  personal code**.
- **Revoked student**: the max-first student is revoked, resend returns
  **409 with exactly `Restore this student first.`**, then the student is
  restored to active so later cleanup behaviour is unchanged.
- **Regenerate**: a CSRF probe (403 without the header), then regenerate on
  the **unredeemed batch-two personal code** returns a new code; the old
  code fails with the generic 401 and the new code signs that student in.
  Regenerate on the **shared group code returns 409** with exactly
  `Group codes cannot be regenerated. Create a personal code instead.`
- **Owner council password reset**: a dedicated throwaway council member is
  created by the owner and signs in first, so the main council actor used
  by the checks after this block is never disturbed. Then:
  - CSRF probe on reset-password: **403 without the header**;
  - council caller: **403**;
  - reset on the **owner id: 404** (owner is never listed/modifiable here);
  - owner reset succeeds and returns `{ email, password }` once (asserted
    by presence/length/non-equality only — the password itself is never
    printed in any check detail);
  - the member's pre-reset session is revoked (`GET /api/me` → 401);
  - the **old password fails** with the generic 401;
  - the **new password signs in** as `council` with a session cookie.
  - The throwaway member is deleted again by the owner at the end of the
    block.

New codes created or rotated by these checks are registered in the existing
cleanup sets (`createdCodeIds`, `knownStudentIds`) so cleanup still
deactivates/revokes them.

### Sequencing decisions (why these students/accounts)

- The **velocity student** carries the shared-code resend test because the
  main `studentActor` must stay on the shared code: the deactivation section
  immediately after asserts that deactivating the shared code revokes that
  student's live session. Moving the main student to a personal code before
  that section would (correctly per contract) break that assertion.
- **Batch-two** is the unredeemed personal code: it was created by the batch
  call earlier in the run and never successfully redeemed.
- **Max-first** carries the revoked-resend test because no later check
  depends on its code/session, and cleanup revokes it anyway.
- A **dedicated reset member** avoids resetting the main council account,
  whose session the deactivation/revocation/deletion checks below rely on.
- CSRF probes run immediately before each successful call. If a server bug
  let a probe through, the following successful call re-rotates/re-resets
  and returns a known value, so one bug produces one clear failure instead
  of a cascade of misleading ones.
- Fresh `Actor` instances with unused IP suffixes (40–45) are used for the
  added sign-ins so the per-IP/per-email rate-limit sections later in the
  run are not perturbed.

## What was verified by reading

- Traced every identifier used in the new block to an earlier declaration
  in the same `try` scope: `personalUserId`, `personalCode`,
  `personalCodeId`, `velocityUserId`, `velocityEmail`, `maxFirstId`,
  `batchCreated`, `batchTwoEmail`, `code`, `codeId`, `ownerUserId`,
  `councilActor`, `ownerActor`, `createdCodeIds`, `knownStudentIds`, and
  the reused `r` / `body` variables (assigned, never redeclared). All new
  names are `v511`-prefixed to avoid collisions in that single large block.
- Confirmed the existing `Actor.req(..., { csrf: false })` option omits
  exactly the `X-Requested-With: portal` header, matching the probe pattern
  already used for `/api/staff/codes` and document grants.
- Confirmed the generic sign-in failure constant
  (`We could not sign you in. Check your details and try again.`) is the
  same one the existing sign-in matrix asserts against.
- Confirmed no new check detail interpolates a plain code, a password, a
  cookie, or a response body: details carry only statuses, booleans,
  lengths, roles, and the truncated `error` snippet. The reset-password
  success check reports `hasPassword=true/false`, never the value.
- Confirmed `flagKindOf` precedence (`flag` before `kind`) matches the
  client type while staying tolerant of older shapes, consistent with the
  file's existing tolerant row readers (`asArray`, `detailOf`, etc.).
- Did **not** run anything: this batch is headless by instruction (no
  commands, no other files). Therefore `node --check`, a live
  `wrangler pages dev` run, and the resulting pass/fail counts are
  **UNVERIFIED** from this change. The syntax was checked by careful
  reading only.

## What another owner must do

1. **Backend (`staffReissue` / router integrator):** ensure the three routes
   exist with exactly these shapes before this script can pass:
   - `POST /api/staff/students/:userId/resend-code` — council or owner;
     404 unknown student; 409 `Restore this student first.` for revoked;
     in-place `code_lookup` replacement for a bound personal code
     (the check tolerates a returned id but expects the same row per
     contract), otherwise a new personal code (`max_students` 1,
     `bound_email` = student) with the student's `access_code_id` repointed
     in the same `DB.batch`; old code must stop working immediately.
   - `POST /api/staff/codes/:codeId/regenerate` — council or owner;
     personal codes only (including unredeemed ones; replaces
     `code_lookup`; `reactivate` only when passed — this script sends `{}`
     against an active code); group codes → 409 with the exact message
     asserted above.
   - `POST /api/owner/council/:userId/reset-password` — owner only
     (council → 403, never 404); response body exactly
     `{ email, password }` with the password shown once; revokes **all**
     sessions of that member; unknown id **and the owner's own id** → 404.
   - All three must run the v5.2 CSRF rule (`X-Requested-With: portal` +
     same-site Origin) **before** any mutation, returning 403 without the
     header; the probes above assert this per endpoint.
   - Return the plain code / new password only in the response body with
     `Cache-Control: no-store`, and never log them (the script cannot
     verify logs; keep the `staff_action` details code-free as contracted).
2. **Whoever runs the suite:** execute the runbook in the file header
   against a fresh local stack (build, D1 migrations, owner bootstrap,
   `wrangler pages dev` on port 8788 without `TURNSTILE_SECRET`), then
   `node scripts/e2e-cloudflare.mjs`. Expect +23 checks from this block
   relative to the previous run, plus the previously failing abuse-flags
   check now reading `flag`. Any remaining failures are backend-owned
   (notably the status-block `staffPeople.ts` 403s); the new error
   snippets should show their server messages directly.
3. **If a response shape changes**, update only the tolerant readers in
   this file: plain codes are read as `body.code ?? extractCodeFields(body).code`
   and the reset password as `body.password`. Renaming those fields would
   require a script update, which is intentional — the contract fixes them.
