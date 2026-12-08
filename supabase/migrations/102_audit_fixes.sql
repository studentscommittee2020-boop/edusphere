-- EduSphere student exam portal -- audit fixes (a01: database security)
-- ============================================================================
-- Additive migration. Run after 100_student_portal.sql and
-- 101_login_events_stats.sql. This file does not edit either migration.
--
-- Covered here:
--   * staff/student dual-membership guard in BOTH directions, serialized
--     on the auth.users row so concurrent first writes cannot race past
--     the check;
--   * verify_access_code() tolerance for legacy malformed code_hash rows,
--     plus a bcrypt-format CHECK for all future rows;
--   * record_login() role validation and login_events integrity checks;
--   * the missing login_events sequence grant for service_role;
--   * removal of the dead service_role EXECUTE grant on portal_stats();
--   * preservation of documents.uploaded_by across UPDATEs;
--   * RLS policies recreated with (select ...) InitPlan-wrapped helper
--     calls (semantics unchanged) and access_codes INSERT pinned to
--     created_by = auth.uid();
--   * indexes for the FKs / query patterns that had none;
--   * NOT VALID integrity CHECKs (blank labels/names/titles, negative
--     counters/sizes, null audit FKs).
--
-- NOT VALID note: the new CHECKs are added NOT VALID so this migration
-- cannot fail on legacy rows written before it. They are enforced for
-- every new/updated row immediately. After cleaning any legacy rows
-- that violate them, validate each constraint explicitly (find them
-- with: select conrelid::regclass, conname from pg_constraint
-- where connamespace = 'public'::regnamespace and not convalidated;).
-- ============================================================================

revoke execute on function public.portal_stats() from service_role;

-- ============================================================================
-- 1. Staff/student overlap guard (both directions, race-safe)
-- ----------------------------------------------------------------------------
-- 100 only guarded students -> user_roles. A user_roles row could still
-- be created for an existing student, and two concurrent transactions
-- (one inserting students, one inserting user_roles for the same user)
-- could both pass an exists() check before either committed.
-- Both triggers now lock the same auth.users row BEFORE checking the
-- opposite table, and only fire on INSERT / UPDATE OF user_id (login
-- touches update other columns and must not lock auth.users on every
-- sign-in). Under READ COMMITTED the exists() after the lock wait sees
-- the competitor's committed row.
-- ============================================================================

drop trigger if exists trg_students_no_staff_user on public.students;

create or replace function public.prevent_staff_student_overlap()
returns trigger
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
begin
  if new.user_id is null then
    return new;
  end if;

  perform 1
  from auth.users au
  where au.id = new.user_id
  for update;

  if tg_table_name = 'students' then
    if exists (
      select 1 from public.user_roles ur where ur.user_id = new.user_id
    ) then
      raise exception 'students row cannot exist for a user that has a user_roles row'
        using errcode = '23514';
    end if;
  elsif tg_table_name = 'user_roles' then
    if exists (
      select 1 from public.students s where s.user_id = new.user_id
    ) then
      raise exception 'user_roles row cannot exist for a user that has a students row'
        using errcode = '23514';
    end if;
  end if;

  return new;
end;
$$;

drop function if exists public.prevent_student_for_staff_user();
revoke all on function public.prevent_staff_student_overlap() from public, anon, authenticated;
grant execute on function public.prevent_staff_student_overlap() to service_role;
comment on function public.prevent_staff_student_overlap() is 'Trigger function: a user may have a students row or a user_roles row, never both. Locks the auth.users row first so concurrent inserts serialize.';

drop trigger if exists trg_students_no_staff_user on public.students;
create trigger trg_students_no_staff_user
  before insert or update of user_id on public.students
  for each row execute function public.prevent_staff_student_overlap();

drop trigger if exists trg_user_roles_no_student_user on public.user_roles;
create trigger trg_user_roles_no_student_user
  before insert or update of user_id on public.user_roles
  for each row execute function public.prevent_staff_student_overlap();

-- ============================================================================
-- 2. verify_access_code(): one malformed hash must not break all logins
-- ----------------------------------------------------------------------------
-- The 100 version evaluated crypt(p_code, code_hash) for every active
-- code in a single query. A malformed code_hash (arbitrary text could
-- be written through the authenticated column grants, or a legacy row
-- predates the format CHECK below) makes crypt() error for the whole
-- statement, turning every student login into a 500. The loop keeps
-- the exact semantics (newest matching active code wins) but skips a
-- row whose hash cannot be replayed instead of aborting the login.
-- ============================================================================

create or replace function public.verify_access_code(p_code text)
returns uuid
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_row record;
begin
  if p_code is null or p_code = '' then
    return null;
  end if;

  for v_row in
    select ac.id, ac.code_hash
    from public.access_codes ac
    where ac.active = true
      and (ac.expires_at is null or ac.expires_at > now())
    order by ac.created_at desc
  loop
    begin
      if v_row.code_hash = extensions.crypt(p_code, v_row.code_hash) then
        return v_row.id;
      end if;
    exception when others then
      -- Malformed legacy hash (not a replayable bcrypt salt): skip this
      -- row. The format CHECK in this migration prevents new ones.
      null;
    end;
  end loop;

  return null;
end;
$$;
revoke all on function public.verify_access_code(text) from public, anon, authenticated;
grant execute on function public.verify_access_code(text) to service_role;
comment on function public.verify_access_code(text) is 'Service-role only: id of the active unexpired access code matching p_code, else null. Rows with malformed hashes are skipped.';

-- ============================================================================
-- 3. find_user_id_by_email(): deterministic when duplicates exist
-- ============================================================================

create or replace function public.find_user_id_by_email(p_email text)
returns uuid
language sql
stable
security definer
set search_path = public, extensions
as $$
  select au.id
  from auth.users au
  where au.email is not null
    and lower(au.email) = lower(p_email)
  order by au.created_at asc nulls last, au.id asc
  limit 1;
$$;
revoke all on function public.find_user_id_by_email(text) from public, anon, authenticated;
grant execute on function public.find_user_id_by_email(text) to service_role;
comment on function public.find_user_id_by_email(text) is 'Service-role only: earliest auth user id for a case-insensitive email lookup, else null.';

-- ============================================================================
-- 4. record_login(): validate the role instead of storing free text
-- ----------------------------------------------------------------------------
-- portal_stats() counts active students with role = 'student' and the
-- council overview displays le.role verbatim. 101 accepted NULL or any
-- string. Normalize (trim/lower) and require one of the three contract
-- roles; the table CHECK below enforces the same rule for direct
-- service-role inserts that bypass this function.
-- ============================================================================

create or replace function public.record_login(p_user_id uuid, p_role text)
returns void
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_role text;
begin
  if p_user_id is null then
    raise exception 'record_login: p_user_id is required' using errcode = '22004';
  end if;

  v_role := lower(btrim(p_role));
  if v_role is null or v_role not in ('owner', 'council', 'student') then
    raise exception 'record_login: p_role must be one of owner, council, student'
      using errcode = '22023';
  end if;

  insert into public.login_events (user_id, role)
  values (p_user_id, v_role);
end;
$$;
revoke all on function public.record_login(uuid, text) from public, anon, authenticated;
grant execute on function public.record_login(uuid, text) to service_role;
comment on function public.record_login(uuid, text) is 'Service-role only: appends one validated row to login_events for a successful sign-in.';

-- ============================================================================
-- 5. documents.uploaded_by is provenance: preserve it across UPDATEs
-- ----------------------------------------------------------------------------
-- INSERT is already pinned to uploaded_by = auth.uid() (100). Without
-- this, any council member could reassign uploaded_by (or null it) via
-- a direct documents UPDATE. The trigger silently restores the
-- original value; it reads no tables, so it runs as invoker. It is a
-- trigger function (not directly callable) and is granted to
-- authenticated so staff updates that fire it never depend on
-- trigger-function EXECUTE ACL behaviour.
-- ============================================================================

create or replace function public.preserve_document_uploaded_by()
returns trigger
language plpgsql
volatile
security invoker
set search_path = public, extensions
as $$
begin
  new.uploaded_by := old.uploaded_by;
  return new;
end;
$$;
revoke all on function public.preserve_document_uploaded_by() from public, anon;
grant execute on function public.preserve_document_uploaded_by() to authenticated, service_role;
comment on function public.preserve_document_uploaded_by() is 'Trigger function: keeps documents.uploaded_by unchanged across UPDATEs.';

drop trigger if exists trg_documents_preserve_uploaded_by on public.documents;
create trigger trg_documents_preserve_uploaded_by
  before update on public.documents
  for each row execute function public.preserve_document_uploaded_by();

-- ============================================================================
-- 6. Integrity CHECKs (NOT VALID; enforced for new/updated rows)
-- ============================================================================

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'access_codes_label_nonblank'
      and conrelid = 'public.access_codes'::regclass
  ) then
    alter table public.access_codes
      add constraint access_codes_label_nonblank
      check (btrim(label) <> '') not valid;
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'access_codes_code_hash_bcrypt'
      and conrelid = 'public.access_codes'::regclass
  ) then
    alter table public.access_codes
      add constraint access_codes_code_hash_bcrypt
      check (code_hash ~ '^\$2[aby]\$[0-9]{2}\$[./0-9A-Za-z]{53}$') not valid;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'students_full_name_nonblank'
      and conrelid = 'public.students'::regclass
  ) then
    alter table public.students
      add constraint students_full_name_nonblank
      check (btrim(full_name) <> '') not valid;
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'students_login_count_nonnegative'
      and conrelid = 'public.students'::regclass
  ) then
    alter table public.students
      add constraint students_login_count_nonnegative
      check (login_count >= 0) not valid;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'documents_title_nonblank'
      and conrelid = 'public.documents'::regclass
  ) then
    alter table public.documents
      add constraint documents_title_nonblank
      check (btrim(title) <> '') not valid;
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'documents_course_nonblank'
      and conrelid = 'public.documents'::regclass
  ) then
    alter table public.documents
      add constraint documents_course_nonblank
      check (btrim(course) <> '') not valid;
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'documents_file_size_nonnegative'
      and conrelid = 'public.documents'::regclass
  ) then
    alter table public.documents
      add constraint documents_file_size_nonnegative
      check (file_size >= 0) not valid;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'document_views_document_required'
      and conrelid = 'public.document_views'::regclass
  ) then
    alter table public.document_views
      add constraint document_views_document_required
      check (document_id is not null) not valid;
  end if;
end
$$;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'login_events_user_required'
      and conrelid = 'public.login_events'::regclass
  ) then
    alter table public.login_events
      add constraint login_events_user_required
      check (user_id is not null) not valid;
  end if;

  if not exists (
    select 1 from pg_constraint
    where conname = 'login_events_role_valid'
      and conrelid = 'public.login_events'::regclass
  ) then
    alter table public.login_events
      add constraint login_events_role_valid
      check (role is not null and role in ('owner', 'council', 'student')) not valid;
  end if;
end
$$;

-- ============================================================================
-- 7. Indexes for FKs and global-window queries that had none
-- ============================================================================

create index if not exists idx_access_codes_created_by
  on public.access_codes (created_by);

create index if not exists idx_login_events_user_id_logged_at
  on public.login_events (user_id, logged_at desc);

create index if not exists idx_document_views_viewed_at
  on public.document_views (viewed_at desc);

create index if not exists idx_login_attempts_attempted_at
  on public.login_attempts (attempted_at);

-- ============================================================================
-- 8. login_events sequence: explicit service_role grant
-- ----------------------------------------------------------------------------
-- 100 granted sequence privileges explicitly for its two bigserial
-- tables; 101 omitted login_events_id_seq. record_login() runs as its
-- owner, but a direct service-role INSERT needs USAGE on the sequence
-- unless project default privileges happen to provide it. Make it
-- explicit, like the other tables.
-- ============================================================================

grant usage, select on sequence public.login_events_id_seq to service_role;

-- ============================================================================
-- 9. RLS policies: InitPlan-wrapped helpers, created_by pinned on insert
-- ----------------------------------------------------------------------------
-- Semantics are unchanged except access_codes_staff_insert, which now
-- also requires created_by = (select auth.uid()) so a staff INSERT via
-- PostgREST cannot forge authorship. service_role bypasses RLS, so the
-- staff-admin edge function (which sets created_by itself) is
-- unaffected. Wrapping each helper as (select public.is_staff()) lets
-- Postgres evaluate it once per statement (InitPlan) instead of once
-- per candidate row -- the same pattern 101 already used for
-- login_events and 100 used for auth.uid(). This matters most on the
-- documents SELECT policy evaluated for every library row.
-- ============================================================================

drop policy if exists "user_roles_owner_select_all" on public.user_roles;
create policy "user_roles_owner_select_all"
  on public.user_roles
  for select
  to authenticated
  using ((select public.is_owner()));

drop policy if exists "access_codes_staff_select" on public.access_codes;
create policy "access_codes_staff_select"
  on public.access_codes
  for select
  to authenticated
  using ((select public.is_staff()));

drop policy if exists "access_codes_staff_insert" on public.access_codes;
create policy "access_codes_staff_insert"
  on public.access_codes
  for insert
  to authenticated
  with check (
    (select public.is_staff())
    and created_by = (select auth.uid())
  );

drop policy if exists "access_codes_staff_update" on public.access_codes;
create policy "access_codes_staff_update"
  on public.access_codes
  for update
  to authenticated
  using ((select public.is_staff()))
  with check ((select public.is_staff()));

drop policy if exists "students_staff_select" on public.students;
create policy "students_staff_select"
  on public.students
  for select
  to authenticated
  using ((select public.is_staff()));

drop policy if exists "documents_select_student_or_staff" on public.documents;
create policy "documents_select_student_or_staff"
  on public.documents
  for select
  to authenticated
  using ((select public.is_active_student()) or (select public.is_staff()));

drop policy if exists "documents_staff_insert" on public.documents;
create policy "documents_staff_insert"
  on public.documents
  for insert
  to authenticated
  with check ((select public.is_staff()) and uploaded_by = (select auth.uid()));

drop policy if exists "documents_staff_update" on public.documents;
create policy "documents_staff_update"
  on public.documents
  for update
  to authenticated
  using ((select public.is_staff()))
  with check ((select public.is_staff()));

drop policy if exists "documents_staff_delete" on public.documents;
create policy "documents_staff_delete"
  on public.documents
  for delete
  to authenticated
  using ((select public.is_staff()));

drop policy if exists "document_views_staff_select" on public.document_views;
create policy "document_views_staff_select"
  on public.document_views
  for select
  to authenticated
  using ((select public.is_staff()));

drop policy if exists "library_staff_select" on storage.objects;
create policy "library_staff_select"
  on storage.objects
  for select
  to authenticated
  using (bucket_id = 'library' and (select public.is_staff()));

drop policy if exists "library_staff_insert" on storage.objects;
create policy "library_staff_insert"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'library' and (select public.is_staff()));

drop policy if exists "library_staff_delete" on storage.objects;
create policy "library_staff_delete"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'library' and (select public.is_staff()));

-- ============================================================================
-- 10. Comment drift: v2 get-document stamps server-side; no signed URL
-- ============================================================================

comment on table public.document_views is 'Audit trail of document access, inserted only by the service-role get-document function after it stamps a private library object server-side. No signed URL is returned to the browser.';
