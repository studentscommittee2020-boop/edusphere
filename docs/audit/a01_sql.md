# Audit a01 — Database security (RLS, grants, SECURITY DEFINER, storage, indexes, constraints, stats)

Scope reviewed: `supabase/migrations/100_student_portal.sql` and `supabase/migrations/101_login_events_stats.sql` against the portal contract. All fixes are in the new additive migration `supabase/migrations/102_audit_fixes.sql`; neither 100 nor 101 was edited. Contract-required behaviour (staff-only access-code management, service-role-only writes, staff-selectable audit trails, staff-only `portal_stats()`, private PDF-only `library` bucket) is preserved in every fix.

Severity scale: High = exploitable data leak or full access bypass for a non-staff user. Medium = availability/security failure reachable through a supported path, or role confusion. Low = hardening, provenance, integrity, or performance defect behind a trusted role. Info = documentation drift or a reviewed area deliberately left unchanged.

## Findings

1. **One malformed access-code hash could break every student login**
   - Severity: Medium
   - File: `supabase/migrations/100_student_portal.sql` (`verify_access_code`, authenticated column grants on `access_codes`)
   - What: `verify_access_code` ran `crypt(p_code, code_hash)` for all active codes in one query. Nothing constrained `code_hash` to bcrypt format, yet 100 grants INSERT/UPDATE of that column to authenticated staff callers. A single malformed hash makes `crypt()` error for the whole statement, so every login attempt fails with a server error instead of the generic invalid-code response — a shared-code portal-wide outage from one bad row.
   - Fix: Applied in 102. Added `access_codes_code_hash_bcrypt` CHECK (`$2[aby]$` + rounds + 53 bcrypt chars, NOT VALID so legacy rows cannot fail the migration) and rewrote `verify_access_code` to skip a row whose hash cannot be replayed, keeping newest-match-wins semantics and the service-role-only grant.

2. **Staff/student dual membership was only half-guarded, and racy**
   - Severity: Medium
   - File: `supabase/migrations/100_student_portal.sql` (`prevent_student_for_staff_user`, `trg_students_no_staff_user`)
   - What: The trigger stopped a `students` row for a staff user, but no equivalent stopped a `user_roles` row for an existing student — the exact confusion the trigger exists to prevent (a student account silently becoming staff, and `is_active_student()` plus `is_staff()` both true). Concurrent first writes for the same user could also both pass the `exists()` check under READ COMMITTED before either committed.
   - Fix: Applied in 102. New `prevent_staff_student_overlap()` trigger function guards both tables, locks the `auth.users` row (`FOR UPDATE`) before checking the opposite table so concurrent inserts serialize, and fires only on INSERT / UPDATE OF `user_id` (no per-login locking, since `touch_student_login` does not touch `user_id`). The old trigger/function are dropped and replaced.

3. **RLS helper calls evaluated per row on hot paths**
   - Severity: Medium (performance; directly affects library load on a phone)
   - File: `supabase/migrations/100_student_portal.sql` (documents, access_codes, students, user_roles, document_views and storage policies)
   - What: Policies called `public.is_staff()`, `public.is_owner()` and `public.is_active_student()` unwrapped, so Postgres re-evaluated the role lookups for every candidate row — notably the documents SELECT policy (with its `access_codes` join) for every library row. 101 already used the correct `(select public.is_staff())` InitPlan pattern for `login_events`; 100 was inconsistent with it.
   - Fix: Applied in 102. All listed policies were dropped and recreated with `(select ...)`-wrapped helpers; semantics are unchanged. The `auth.uid()` comparisons were already wrapped and remain so.

4. **Document uploader provenance could be reassigned on UPDATE**
   - Severity: Low
   - File: `supabase/migrations/100_student_portal.sql` (`documents_staff_update`)
   - What: INSERT pins `uploaded_by = auth.uid()`, but UPDATE only required `is_staff()`, so any council member could rewrite (or null) `uploaded_by` on any document via a direct UPDATE, destroying upload provenance.
   - Fix: Applied in 102. New `preserve_document_uploaded_by()` BEFORE UPDATE trigger restores `old.uploaded_by`. It reads no tables so it runs as invoker; grant is limited to authenticated/service_role and, being a trigger function, is not directly callable.

5. **Access-code authorship could be forged on direct INSERT**
   - Severity: Low
   - File: `supabase/migrations/100_student_portal.sql` (`access_codes_staff_insert`)
   - What: The insert policy checked only `is_staff()`, although the column grant includes `created_by`. A staff PostgREST INSERT could attribute a code to another user (or null) instead of the caller.
   - Fix: Applied in 102. The recreated insert policy additionally requires `created_by = (select auth.uid())`. The service-role `staff-admin` path bypasses RLS and sets `created_by` itself, so contract behaviour is unchanged.

6. **Login-event roles were unconstrained free text**
   - Severity: Low
   - File: `supabase/migrations/101_login_events_stats.sql` (`login_events.role`, `record_login`, `portal_stats` role handling)
   - What: `record_login(uuid, text)` accepted NULL or any string. `portal_stats()` depends on `role = 'student'` for `active_students_7d` and passes `le.role` through to the council UI, so a mis-recorded role silently corrupts stats and can display a fabricated role. Only `user_id` was validated.
   - Fix: Applied in 102. `record_login` now trims/lowers and requires one of `owner`/`council`/`student` (error 22023 otherwise, keeping the existing 22004 for null user), and table CHECKs (NOT VALID) require non-null `user_id` and a valid non-null `role` for future rows. Contract callers pass exactly those three values.

7. **Dead service_role grant on `portal_stats()`**
   - Severity: Low
   - File: `supabase/migrations/101_login_events_stats.sql` (`portal_stats` grants)
   - What: EXECUTE was granted to `service_role`, but the function gates on `is_staff()`, which reads `auth.uid()` — always null for the service-role key, so a service-role call can only ever raise 42501. The grant advertised a capability that cannot work and blurred the staff-only boundary.
   - Fix: Applied in 102 (`revoke execute ... from service_role`). Authenticated staff execution — the contract path used by the council overview — is unchanged.

8. **Missing sequence grant for `login_events`**
   - Severity: Low
   - File: `supabase/migrations/101_login_events_stats.sql`
   - What: 100 explicitly granted `usage, select` on both of its bigserial sequences to `service_role`; 101 granted table privileges on `login_events` but never on `login_events_id_seq`. `record_login()` works because it is SECURITY DEFINER, but a direct service-role INSERT depends on incidental project default privileges instead of an explicit grant.
   - Fix: Applied in 102 (`grant usage, select on sequence public.login_events_id_seq to service_role`), matching the 100 pattern.

9. **Unindexed foreign keys and global-window queries**
   - Severity: Low
   - File: `supabase/migrations/100_student_portal.sql`, `supabase/migrations/101_login_events_stats.sql`
   - What: Every FK in 100 has an index except `access_codes.created_by`; 101 added no `login_events.user_id` index (auth-user deletion cascades and per-user lookups seq-scan). `portal_stats()` filters `document_views.viewed_at >= now() - 7 days` globally, but the only index is `(document_id, viewed_at)`, which cannot serve a `viewed_at`-only range. `purge_login_attempts()` deletes by `attempted_at` alone against a `(key, attempted_at)` index.
   - Fix: Applied in 102: `idx_access_codes_created_by`, `idx_login_events_user_id_logged_at (user_id, logged_at desc)`, `idx_document_views_viewed_at (viewed_at desc)`, `idx_login_attempts_attempted_at`. No documents composite was added: the existing `(semester, track, course)` and `(kind, year)` indexes already serve the section tabs and `listCourses()` at this portal's scale, and a third overlapping index would be write bloat without a measured need.

10. **Missing integrity CHECKs allowed silently useless rows**
    - Severity: Low
    - File: `supabase/migrations/100_student_portal.sql`, `supabase/migrations/101_login_events_stats.sql`
    - What: `label`, `students.full_name`, `documents.title` and `documents.course` accepted whitespace-only values (blank library cards and blank council rows on a phone); `login_count` and `documents.file_size` accepted negatives; `document_views.document_id` accepted NULL, producing audit rows that record no document. Writes are service-role/staff-only, so this is defence-in-depth rather than an unauthenticated hole — but a trusted-path bug would be stored silently instead of rejected.
    - Fix: Applied in 102 as NOT VALID CHECKs (`btrim(...) <> ''`, `>= 0`, `document_id is not null`), enforced for all new/updated rows. NOT VALID was chosen deliberately so applying 102 cannot fail on pre-existing rows; operators should validate the constraints after cleaning any legacy violations (query given in the 102 header comment). Stricter rules were intentionally not added where the contract allows the value (nullable `exam_type`/`year` for guides, loose email shape already enforced by Auth + edge validation).

11. **Account lookup was nondeterministic if duplicate emails existed**
    - Severity: Low
    - File: `supabase/migrations/100_student_portal.sql` (`find_user_id_by_email`)
    - What: `limit 1` with no ORDER BY over a case-insensitive email match. Auth should prevent duplicates, but if case-variant duplicates ever exist, student-login could reuse different accounts between calls.
    - Fix: Applied in 102. The replacement orders by `created_at asc nulls last, id asc` before `limit 1`. Unique-email behaviour is identical; the service-role-only grant is preserved.

12. **Access-code verification cost grows linearly with the number of codes (residual, no SQL-only fix)**
    - Severity: Low
    - File: `supabase/migrations/100_student_portal.sql` (`verify_access_code`)
    - What: Each login replays bcrypt against every active code (necessarily — the per-code salt prevents an indexed lookup), so latency and per-attempt CPU grow with code count, and invalid-code probes always pay full cost. The edge rate limits bound probing, but dozens of cohort codes would make logins noticeably slow on a phone.
    - Fix: Not applied — no migration-only fix exists that stays compatible with hashes written by the current edge function (a trigger cannot derive a fast lookup fingerprint from a one-way bcrypt hash). Recommended owner follow-up if code count grows: add a lookup-fingerprint column plus a creation-path change in `staff-admin` (owned outside this audit), then verify that single row with bcrypt. Recorded here so the accepted risk is explicit.

13. **`logins_today` depends on the session timezone**
    - Severity: Info
    - File: `supabase/migrations/101_login_events_stats.sql` (`portal_stats`)
    - What: `logged_at >= date_trunc('day', now())` truncates in the session `TimeZone` GUC. Supabase defaults to UTC, but the contract never defines which timezone "today" means for the council, and a non-UTC session would shift the boundary silently.
    - Fix: Not applied. Changing the expression requires the product's canonical timezone, which the contract does not state; guessing one could move the metric the wrong way. Once the owner picks a zone, make it explicit (for example UTC day boundaries via `date_trunc('day', now() at time zone 'utc') at time zone 'utc'`).

14. **Reviewed, no change**
    - Severity: Info
    - File: `supabase/migrations/100_student_portal.sql`, `supabase/migrations/101_login_events_stats.sql`
    - What: (a) Header/table comments in 100 still describe 60-second signed URLs for students, contradicting the v2 contract (server-side stamping, no signed URL ever reaches the browser). (b) Storage: the authenticated table grant on `storage.objects` is safe because the private bucket plus staff-only policies are the authority — anon has no policy and students get no direct access; no storage UPDATE policy is needed because the contract grants staff only select/insert/delete and uploads create fresh UUID objects (no upsert). Touching Supabase-managed storage grants was judged riskier than the residual exposure. (c) All SECURITY DEFINER functions pin `search_path = public, extensions` with fully-qualified table references (pg_catalog remains implicitly first), and service-role-only functions revoke EXECUTE from PUBLIC/anon/authenticated — verified, no change. (d) Existing CHECKs (semester/track/kind/status/role, lowercase email), the private 50 MB PDF-only bucket, and `login_attempts` having RLS with no client policies are correct as-is.
    - Fix: Only (a) was actionable from SQL: 102 updates the `document_views` comment to the v2 model. The stale 100 header text itself cannot be edited under the task rules; this entry is the record of it.
