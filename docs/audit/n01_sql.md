# n01 audit -- supabase/migrations/107_abuse_controls.sql (contract v4.2)

Owner: n01 (database). Files owned: `supabase/migrations/107_abuse_controls.sql`, this note.
Runs after migrations 100-106 and is re-runnable on a database that already has it.

## What I implemented

### access_codes: personal codes without breaking legacy codes

- `max_students integer` with `check (max_students is null or max_students >= 1)`, `bound_email text`, `code_lookup text`, all `add column if not exists`.
- `code_hash` `drop not null`, plus a validated CHECK `access_codes_code_hash_or_lookup` (`code_hash is not null or code_lookup is not null`) added through a `pg_constraint` guard so a re-run skips it.
- Partial unique index `uq_access_codes_lookup` on `code_lookup` where not null.
- Interaction with migration 102 checked: its `access_codes_code_hash_bcrypt` CHECK is `NOT VALID` but still enforced for new/updated rows; a NULL `code_hash` makes that predicate NULL, and CHECKs pass on NULL, so personal-code rows (hash NULL) insert and update cleanly.
- Column privileges: `authenticated` gets `select (max_students, bound_email)` only (needed by the security-invoker view below; the staff RLS policies still decide row visibility). `code_lookup` is explicitly revoked (select/insert/update) from `public, anon, authenticated`; only `service_role` (table-level grant from migration 100) can read or write it. No insert/update grant on the new columns was given to clients -- creation goes through the service-role `staff-admin` function by design.

### access_codes_public view (migration 100 replacement)

- Read the migration-100 definition first: `security_invoker = true`, original columns `id, label, active, expires_at, created_at`, granted `select` to `authenticated`, with staff-only visibility coming from the base table's RLS, and column grants on the base table making only the safe columns readable.
- Replaced in place keeping that privilege model exactly, only appending columns (the only change `CREATE OR REPLACE VIEW` allows): `max_students`, `bound_email`, then computed `students_used` = `(select count(*)::bigint from students s where s.access_code_id = ac.id)`. Re-applied `revoke all ... from public, anon, authenticated`, `grant select ... to authenticated`, all to `service_role`. A council caller gets true counts through the students staff-select policy; a student caller still sees zero rows through the access_codes staff-select policy, so the view stays readable only by staff.

### Code verification

- `verify_access_code_lookup(p_lookup text) returns uuid` -- service role only. Returns the active, unexpired code whose `code_lookup` matches (trimmed, case-insensitive on both sides so a lookup produced with different hex casing still hits the row the edge function wrote), else NULL; NULL/blank input returns NULL without scanning.
- `verify_access_code(p_code text)` replaced with the migration-102 loop version (per-row exception guard so one malformed legacy hash cannot abort every login; newest matching active code wins) plus `and ac.code_lookup is null and ac.code_hash is not null` in the scan predicate. Legacy shared/group codes keep working; personal codes are never bcrypt-scanned.
- `code_allows_student(p_code_id uuid, p_user_id uuid, p_email text) returns boolean` -- service role only, in contract order: unknown code -> false; `bound_email` set and (missing or case-insensitively different) `p_email` -> false; `max_students is null` -> true; `p_user_id` already bound to this code -> true; else `count(students bound) < max_students`.

### Device allowance

- `device_policy(p_user_id uuid, p_device_id text) returns jsonb` -- service role only, returning `{"level","devices","is_new"}`. `devices` = distinct `user_devices.device_id` with `last_seen > now() - 30 days`; `is_new` = presented device not in that recent set; `projected = devices + (is_new ? 1 : 0)`; level is `block` only when `is_new and projected >= 6`, `warn` only when `is_new and projected in (4,5)`, otherwise `ok`. Decision recorded here because the contract text leaves one corner implicit: a known device is never warned or blocked (even if the recent count is already 4-6), and a null/blank device id always returns `ok` with `is_new=false` and `devices` = the current recent count. A device last seen over 30 days ago counts as new again, matching "not among them" over the rolling set.
- `reset_user_devices(p_user_id uuid) returns integer` -- service role only; deletes the user's `user_devices` rows and returns the deleted count (0 for NULL user).

### Per-view serials

- `document_views.view_code text` (`add column if not exists`) plus partial unique index `uq_document_views_view_code` where not null. `authenticated` keeps only its migration-100 table-level SELECT, so staff can read issued view codes through the existing staff-select RLS policy; inserts remain service-role only.
- `new_view_code() returns text` -- service role only. 8 chars from `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (31 symbols) drawn from `extensions.gen_random_bytes(8)` with rejection sampling (bytes >= 248 rejected, 248 = 31x8) so symbols are equiprobable. It deliberately does not loop on collision: the contract assigns retry to the caller, and the unique index is the arbiter.

### Terms acceptance

- `terms_acceptances(user_id -> auth.users on delete cascade, version, accepted_at default now(), ip, device_id, primary key (user_id, version))`, RLS on, `grant select` to `authenticated`, all to `service_role`, one staff-select policy using the migration-104 pattern `(select is_staff()) and ((select is_owner()) or not (select is_owner_id(user_id)))` -- owner rows hidden from council, no client write policy or grant.
- `current_terms_version() returns text` -- immutable, `'v1'`, granted to `authenticated` and `service_role`.
- `terms_status() returns jsonb` -- security definer, granted to `authenticated`/`service_role`; `{"version": <current>, "accepted": <bool for auth.uid()>}` (false when signed out).
- `accept_terms(p_version text, p_device text default null) returns void` -- security definer, granted to `authenticated`/`service_role`. Raises `22023` when `p_version is distinct from` the current version (covers NULL), `42501` when the caller is not an active student (`is_active_student()`), then inserts `on conflict (user_id, version) do nothing`, storing `ip` from `current_setting('request.headers', true)::jsonb ->> 'cf-connecting-ip'` inside an exception block so a missing/malformed header stores NULL and can never fail the acceptance; device is trimmed/blank-to-NULL and truncated like the other text fields.
- `student_terms_accepted(p_user_id uuid) returns boolean` -- service role only; acceptance of the *current* version only (the caller in `get-document` separately checks role/student-active).

### Delivery grants

- `delivery_grants(id uuid pk default gen_random_uuid(), user_id/doument FKs on delete cascade, device_id, created_at default now(), expires_at not null, used_at)`, RLS on, `revoke all from public, anon, authenticated`, `grant all` to `service_role`, and deliberately no client policy (same service-role-only shape as `login_attempts` in migration 100). Indexes on `(user_id, created_at desc)` for the velocity query and `(created_at)` for the purge.
- `issue_delivery_grant(p_user uuid, p_doc uuid, p_device text, p_ttl_seconds integer default 60) returns uuid` -- service role only. NULL user/doc raises `22004`; NULL or non-positive TTL falls back to 60; blank device normalized to NULL; expiry is `now() + ttl`.
- `consume_delivery_grant(p_grant uuid, p_user uuid, p_doc uuid, p_device text) returns boolean` -- service role only, exactly the contract's single atomic UPDATE (`used_at = now()` where id/user/document match, `used_at is null`, `expires_at > now()`, and `(device_id is null or p_device is null or device_id = p_device)`), returning whether a row was updated. Under READ COMMITTED a concurrent second consumer re-checks the predicate after the first commits and updates zero rows, so a grant cannot be spent twice. NULL grant/user/doc returns false without touching rows. Note for n03: an empty-string device argument is *not* normalized here (the contract predicate compares it literally); normalize header absence to NULL before calling, as `factor` issue-side already does.
- `recent_distinct_docs(p_user uuid, p_minutes integer default 10) returns integer` -- service role only; NULL user -> 0, NULL minutes -> 10, negative -> 0-minute window.
- `purge_delivery_grants() returns integer` -- service role only; deletes rows with `created_at` older than 1 day and returns the count. The contract does not name a return type; integer (like `purge_old_activity`) was chosen over void -- callers may ignore it.

### abuse_flags / portal_stats

- `abuse_flags(p_hours integer default 24)` replaced with a faithful copy of the migration-104 definition (same eight rules, thresholds, owner-subject filtering via role column + `user_roles` membership + owner email, representative-user choice for `failed_logins`, ordering severity desc / last_at desc / kind asc, staff-only `42501`), extended in exactly two places: `ae.detail` added to the materialized `base` CTE, and the `violations` aggregate documented and kept keyed on `event = 'violation'`. Because v4 logs `device_limit` and `velocity` as ordinary `event='violation'` rows with `detail->>'kind'` set, they count toward the existing `violations` flag (>=3 sev1, >=10 sev2) together with print/copy violations -- no new flag kind, no threshold change.
- `portal_stats()` intentionally not replaced (contract v4.2: "NOT required"). Its migration-104 `alerts_open` already counts severity-2 entries from `abuse_flags(24)` at call time, so the extension flows through with the overview shape unchanged.

### Privilege discipline (all new functions)

Every function is `security definer` with `set search_path = public, extensions`, revokes EXECUTE from `public, anon, authenticated`, then grants explicitly: `service_role` only for `verify_access_code` (re-granted), `verify_access_code_lookup`, `code_allows_student`, `device_policy`, `reset_user_devices`, `new_view_code`, `student_terms_accepted`, `issue_delivery_grant`, `consume_delivery_grant`, `recent_distinct_docs`, `purge_delivery_grants`; `authenticated` (+ `service_role`, matching the migration-100 helper pattern) for `current_terms_version`, `terms_status`, `accept_terms`; `authenticated` for `abuse_flags` as in migration 104. `anon` can execute none of them.

## Idempotency (fresh apply, then re-apply)

- Columns/indexes/tables: `if not exists`; `drop not null` is a no-op when already nullable; the code-presence CHECK is behind a `pg_constraint` existence guard.
- View: `create or replace` with an identical column list/order on every run.
- Functions: `create or replace` with unchanged signatures/return types (including the replaced `verify_access_code` and `abuse_flags`), followed by the same revoke/grant pairs.
- Policies: `drop policy if exists` before `create policy`; RLS enable, grants, and comments are repeatable.
- Re-running therefore neither duplicates constraints, nor widens grants, nor fails on the appended view columns.

## Edge cases handled / residual risks

- Personal code with `code_hash` NULL: lookup-only verification; the migration-102 bcrypt format CHECK passes on NULL; the new presence CHECK still guarantees a row is verifiable somehow.
- `code_allows_student` residuals (flagging for n02/integrator, not silently "fixed" beyond the contract): (1) check-then-upsert spans separate RPC transactions in the edge function, so two simultaneous first logins against a `max_students = 1` code can both pass the count check before either student row lands -- a SERIALIZABLE/advisory-lock design would need a contract change; (2) a bound email that staff-admin stores with surrounding whitespace/casing is tolerated by the trim+lower comparisons here, but staff-admin should still store it trimmed/lowercase.
- `device_policy`: devices with NULL `last_seen` (only possible via direct inserts; `record_login_device` always defaults it) count as not-recent, so they do not inflate the allowance.
- `new_view_code`: no modulo bias; collision handling is the caller's retry against `uq_document_views_view_code` (SQLSTATE 23505).
- `accept_terms`: double-submit/replay is absorbed by `on conflict do nothing`; a version bump later is a one-line change to `current_terms_version()` (old-version rows remain, PK is per version).
- `consume_delivery_grant`: expired, already-used, wrong user/document/device, and NULL-argument calls all return false and consume nothing; a grant minted with NULL device is consumable with any device argument, per the contract predicate.
- `abuse_flags`: `detail` is selected unused beyond the documented kind coverage; this costs a wider materialized CTE over the (clamped 1..720h) window but keeps the copied definition otherwise byte-faithful.

## What another owner must do

- n02 (student-login): compute `code_lookup` as lowercase hex of HMAC-SHA256(`ACCESS_CODE_PEPPER`, `upper(trim(code))`) and call `verify_access_code_lookup` before the legacy `verify_access_code`; then `code_allows_student(code_id, user_id_or_null, email)`; then `device_policy(user_id, device_id)` -- treat `level='warn'` as the `device_limit` warning (log the severity-1/2 violation row as specified) and `level='block'` as the 403; known devices return `ok` from the database, do not re-derive the allowance client-side.
- n03 (get-document): issue with named args `p_user, p_doc, p_device, p_ttl_seconds`; consume with `p_grant, p_user, p_doc, p_device`; pass NULL (not `''`) for an absent device header when the grant was minted with a device id; mint `document_views.view_code` via `new_view_code()` and retry the insert up to 5 times on unique violation; call `student_terms_accepted(user_id)` for students (staff exempt in your code, not in SQL); optionally schedule `purge_delivery_grants()`.
- n04 (staff-admin): personal codes insert `code_lookup` only (leave `code_hash` NULL, set `max_students`/`bound_email`); shared codes keep the bcrypt path with `code_lookup` NULL; `reset_user_devices(user_id)` returns the deleted count for the `{deleted}` response; never read `code_lookup` back into logs/responses.
- n05/n06 (portalApi/mock): `terms_status` RPC takes no args; `accept_terms` RPC args are named `p_version` and `p_device`; `AccessCodeRow.students_used` arrives as a JSON number (bigint); mirror `device_policy`'s known-device-is-ok rule in the mock.
- Integrator: set `ACCESS_CODE_PEPPER` before enabling personal codes; consider scheduling `purge_delivery_grants()` alongside the existing purge functions.

## Verification

UNVERIFIED: this migration was not executed in the headless batch (no database/command access in this session), so no apply/typecheck/test output is claimed here. Integrator should run, on a fresh database: `supabase db reset` (or apply 100-107 in order), then apply 107 again, and confirm both succeed; then check (a) `information_schema.routine_privileges` shows no `anon`/`authenticated` EXECUTE on the service-role-only functions listed above, (b) `access_codes_public` returns the two new columns plus `students_used` for staff and zero rows plus no `code_hash`/`code_lookup` for a student JWT, (c) function probes: lookup hit/miss/expired/inactive, `code_allows_student` bound/capacity/already-bound matrix, `device_policy` at 3/4/5/6 projected with new vs known devices, double and concurrent `consume_delivery_grant`, `terms_status`/`accept_terms` (bad version, non-student, missing header), `new_view_code` length/alphabet/uniqueness under collision retry, and `abuse_flags` returning a `violations` entry after 3 `device_limit` and 10 `velocity` violation rows.
