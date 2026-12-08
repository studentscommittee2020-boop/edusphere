-- EduSphere student exam portal — initial schema
-- ============================================================================
-- Fresh Supabase project. Supersedes all legacy migrations (moved aside).
--
-- Security model in one paragraph:
--   * Two staff roles (owner, council) live in `user_roles`; students live
--     in `students`. Membership in neither means no access.
--   * Students never browse storage directly: the `library` bucket is
--     private and only staff have storage-object policies. Students receive
--     short-lived (60 s) signed URLs from the service-role `get-document`
--     edge function, which also stamps the watermark and the view audit row.
--   * Access-code plaintext is never stored. Only the bcrypt hash
--     `extensions.crypt(code, extensions.gen_salt('bf'))` is kept, and the hash column is never
--     granted for SELECT to `authenticated` (see `access_codes_public`).
--   * Anything written by the edge functions (student rows, view audit
--     rows, login attempts, role rows) is service-role-only: no INSERT /
--     UPDATE / DELETE grant or policy exists for `authenticated`, so the
--     only way in is through the audited edge functions.
--   * Every RLS policy is restrictive by construction; no policy uses a
--     permissive true-only predicate.
--
-- Idempotency: tables/indexes/extensions/bucket use IF NOT EXISTS or
-- ON CONFLICT, functions and the view use CREATE OR REPLACE, the students
-- guard trigger is dropped before recreation, and every policy is dropped
-- (IF EXISTS) before recreation, so re-running this file on an
-- already-migrated fresh project is safe.
-- ============================================================================

-- pgcrypto provides extensions.crypt() and extensions.gen_salt() for the
-- bcrypt access-code hashes. Pinning it to the `extensions` schema keeps
-- it off the default search path of application roles.
create extension if not exists pgcrypto with schema extensions;

-- ============================================================================
-- Tables
-- ============================================================================

-- Staff membership. One row per owner/council auth user. The presence of a
-- row here (as opposed to `students`) is what grants staff privileges, and
-- the edge functions refuse student-login for anyone with a row here.
create table if not exists public.user_roles (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  role       text not null check (role in ('owner', 'council')),
  created_at timestamptz not null default now()
);

-- Shared student access codes. `code_hash = extensions.crypt(code, extensions.gen_salt('bf'))`;
-- the plaintext exists only transiently in the `staff-admin` edge function
-- that mints or generates it and is returned to the council exactly once.
-- Deactivation is by `active = false` / `expires_at`, never by deletion,
-- so historical `students.access_code_id` references stay meaningful.
create table if not exists public.access_codes (
  id         uuid primary key default gen_random_uuid(),
  label      text not null,
  code_hash  text not null,
  active     boolean not null default true,
  expires_at timestamptz,
  created_by uuid references auth.users (id),
  created_at timestamptz not null default now()
);

-- Student accounts, one per auth user created by `student-login`.
-- `email` is stored lowercase (enforced by the check constraint) because
-- login looks users up by lower(email) and email uniqueness is
-- case-insensitive. `status = 'revoked'` is a hard stop: revoked students
-- fail login with 403 and `is_active_student()` returns false, so their
-- library/documents access and storage-signed-URL access both end.
-- Access also ends when the linked access code is deactivated or expires,
-- because `is_active_student()` joins `access_codes` and requires the
-- code to be active and unexpired at request time.
create table if not exists public.students (
  user_id        uuid primary key references auth.users (id) on delete cascade,
  full_name      text not null,
  email          text not null unique check (email = lower(email)),
  access_code_id uuid references public.access_codes (id),
  status         text not null default 'active' check (status in ('active', 'revoked')),
  created_at     timestamptz not null default now(),
  last_login_at  timestamptz,
  login_count    integer not null default 0
);

-- Library documents. `storage_path` is the object key inside the private
-- `library` bucket (`<semester>/<track>/<uuid>.pdf`) and is unique so a
-- path can never silently point at two documents. `file_size` is recorded
-- at upload time for display; the bucket enforces the 50 MB ceiling.
create table if not exists public.documents (
  id           uuid primary key default gen_random_uuid(),
  title        text not null,
  semester     text not null check (semester ~ '^LS[1-9]$'),
  track        text not null check (track in ('french', 'english', 'arabic')),
  course       text not null,
  kind         text not null check (kind in ('past_exam', 'mock_exam', 'guide', 'notes', 'other')),
  exam_type    text check (exam_type in ('midterm', 'final', 'resit', 'other')),
  year         integer check (year between 2000 and 2100),
  storage_path text not null unique,
  file_size    bigint not null default 0,
  uploaded_by  uuid references auth.users (id),
  created_at   timestamptz not null default now()
);

-- Audit trail of who viewed what. Rows are inserted only by the
-- service-role `get-document` function at the moment it mints a signed
-- URL. `user_id` is set-null on user deletion so the audit history of
-- *what was viewed* survives account removal.
create table if not exists public.document_views (
  id          bigserial primary key,
  document_id uuid references public.documents (id) on delete cascade,
  user_id     uuid references auth.users (id) on delete set null,
  viewed_at   timestamptz not null default now()
);

-- Rate-limit ledger for `student-login` (per ip|email and per ip windows).
-- Deliberately service-role only: it holds no RLS policies at all, so the
-- anon/authenticated roles can neither read nor forge attempt history.
create table if not exists public.login_attempts (
  id           bigserial primary key,
  key          text not null,
  attempted_at timestamptz not null default now()
);

-- ============================================================================
-- Indexes (from the portal's query patterns: library filtering by
-- semester/track/course/kind/year, FK joins, rate-limit window scans)
-- ============================================================================

create index if not exists idx_user_roles_role
  on public.user_roles (role);

create index if not exists idx_access_codes_active_expires
  on public.access_codes (active, expires_at);

create index if not exists idx_students_access_code_id
  on public.students (access_code_id);

create index if not exists idx_students_status_created_at
  on public.students (status, created_at desc);

create index if not exists idx_documents_semester_track_course
  on public.documents (semester, track, course);

create index if not exists idx_documents_kind_year
  on public.documents (kind, year);

create index if not exists idx_documents_uploaded_by
  on public.documents (uploaded_by);

create index if not exists idx_documents_created_at
  on public.documents (created_at desc);

create index if not exists idx_document_views_document_id
  on public.document_views (document_id, viewed_at desc);

create index if not exists idx_document_views_user_id
  on public.document_views (user_id);

-- Supports the `student-login` sliding-window count:
-- WHERE key = $1 AND attempted_at > now() - interval '1 hour'.
create index if not exists idx_login_attempts_key_attempted_at
  on public.login_attempts (key, attempted_at);

-- ============================================================================
-- Helper functions
-- ----------------------------------------------------------------------------
-- All are SECURITY DEFINER with a pinned search_path so they cannot be
-- hijacked by a caller-controlled schema, and all revoke EXECUTE from
-- PUBLIC/anon before granting it deliberately. Service-role-only helpers
-- additionally revoke EXECUTE from `authenticated`: revoking from PUBLIC
-- alone does not remove a direct grant to `authenticated` (Supabase
-- default privileges grant EXECUTE on `public` functions to
-- `authenticated`/`anon`), so every service-role-only function below
-- revokes from public, anon, authenticated and grants to service_role
-- only. The is_* helpers read `user_roles`/`students` on behalf of the
-- caller; that is safe because the migration role owns these tables and
-- they are intentionally NOT FORCE ROW LEVEL SECURITY, so helper lookups
-- do not recursively trip the very policies that call them. Each helper
-- only ever answers "is the *calling* user ...", so no information leaks
-- across users.
-- ============================================================================

create or replace function public.is_owner()
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select exists (
    select 1
    from public.user_roles ur
    where ur.user_id = auth.uid()
      and ur.role = 'owner'
  );
$$;
revoke all on function public.is_owner() from public, anon;
grant execute on function public.is_owner() to authenticated, service_role;
comment on function public.is_owner() is 'True when the calling user has an owner row in user_roles.';

create or replace function public.is_staff()
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select exists (
    select 1
    from public.user_roles ur
    where ur.user_id = auth.uid()
      and ur.role in ('owner', 'council')
  );
$$;
revoke all on function public.is_staff() from public, anon;
grant execute on function public.is_staff() to authenticated, service_role;
comment on function public.is_staff() is 'True when the calling user is owner or council.';

create or replace function public.is_active_student()
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select exists (
    select 1
    from public.students s
    join public.access_codes ac
      on ac.id = s.access_code_id
    where s.user_id = auth.uid()
      and s.status = 'active'
      and ac.active = true
      and (ac.expires_at is null or ac.expires_at > now())
  );
$$;
revoke all on function public.is_active_student() from public, anon;
grant execute on function public.is_active_student() to authenticated, service_role;
comment on function public.is_active_student() is 'True only when the calling user has an active students row whose linked access code is still active and unexpired.';

-- Service-role helper used by the edge functions (which bypass RLS): same rule
-- as is_active_student() but for an explicit user id.
create or replace function public.student_access_active(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select exists (
    select 1
    from public.students s
    join public.access_codes ac on ac.id = s.access_code_id
    where s.user_id = p_user_id
      and s.status = 'active'
      and ac.active = true
      and (ac.expires_at is null or ac.expires_at > now())
  );
$$;
revoke all on function public.student_access_active(uuid) from public, anon, authenticated;
grant execute on function public.student_access_active(uuid) to service_role;
comment on function public.student_access_active(uuid) is 'Service role only: true when the student row is active and its access code is active and unexpired.';

-- Returns the id of an active, unexpired access code whose bcrypt hash
-- matches the presented code, else null. Service role only: authenticated
-- (i.e. students) must never be able to probe code validity directly —
-- all probing goes through the rate-limited `student-login` function.
-- extensions.crypt($1, code_hash) replays the salt embedded in the stored hash.
create or replace function public.verify_access_code(p_code text)
returns uuid
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
begin
  if p_code is null or p_code = '' then
    return null;
  end if;

  select ac.id
  into v_id
  from public.access_codes ac
  where ac.active = true
    and (ac.expires_at is null or ac.expires_at > now())
    and ac.code_hash = extensions.crypt(p_code, ac.code_hash)
  order by ac.created_at desc
  limit 1;

  return v_id;
end;
$$;
revoke all on function public.verify_access_code(text) from public, anon, authenticated;
grant execute on function public.verify_access_code(text) to service_role;
comment on function public.verify_access_code(text) is 'Service-role only: id of the active unexpired access code matching p_code, else null.';

-- Looks up an auth user id by case-insensitive email. Service role only:
-- exposing this to clients would turn login into an account-enumeration
-- oracle. Used by `student-login` to reuse (never multiply) student
-- auth users and to refuse staff accounts entering via the student form.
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
  limit 1;
$$;
revoke all on function public.find_user_id_by_email(text) from public, anon, authenticated;
grant execute on function public.find_user_id_by_email(text) to service_role;
comment on function public.find_user_id_by_email(text) is 'Service-role only: auth user id for a case-insensitive email lookup, else null.';

-- Stamps a successful student login. Service role only: students must
-- not be able to inflate their own login_count or forge last_login_at.
create or replace function public.touch_student_login(p_user_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
begin
  update public.students
  set last_login_at = now(),
      login_count   = login_count + 1
  where user_id = p_user_id;
end;
$$;
revoke all on function public.touch_student_login(uuid) from public, anon, authenticated;
grant execute on function public.touch_student_login(uuid) to service_role;
comment on function public.touch_student_login(uuid) is 'Service-role only: updates last_login_at and increments login_count for a student.';

-- Atomically records one login attempt for p_key if the number of
-- attempts already recorded in the window is below p_limit, returning
-- true; otherwise records nothing and returns false. The transaction-
-- scoped advisory lock on hashtext(p_key) serializes concurrent callers
-- for the same key so the count-then-insert sequence cannot race past
-- the limit. Service role only, used by `student-login` for rate limiting.
create or replace function public.register_login_attempt(p_key text, p_limit int, p_window interval)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_count bigint;
begin
  if p_key is null or btrim(p_key) = ''
     or p_limit is null or p_limit <= 0
     or p_window is null or p_window <= interval '0' then
    return false;
  end if;

  perform pg_advisory_xact_lock(hashtext(p_key));

  select count(*)
  into v_count
  from public.login_attempts la
  where la.key = p_key
    and la.attempted_at > now() - p_window;

  if v_count < p_limit then
    insert into public.login_attempts (key)
    values (p_key);
    return true;
  end if;

  return false;
end;
$$;
revoke all on function public.register_login_attempt(text, integer, interval) from public, anon, authenticated;
grant execute on function public.register_login_attempt(text, integer, interval) to service_role;
comment on function public.register_login_attempt(text, integer, interval) is 'Service-role only: atomically records one login attempt for p_key when below p_limit within p_window; returns whether the attempt was recorded.';

-- Deletes rate-limit ledger rows older than 1 day so `login_attempts`
-- stays small. Service role only.
--
-- Operational note: if the pg_cron extension is available on this
-- project, the owner should schedule this function to run periodically
-- (for example hourly), e.g.:
--   select cron.schedule(
--     'purge-login-attempts',
--     '0 * * * *',
--     $$select public.purge_login_attempts();$$
--   );
-- It is intentionally left unscheduled here because pg_cron may not be
-- installed; when it is not, call this function from cron/an external
-- scheduler with the service role (or postgres) instead.
create or replace function public.purge_login_attempts()
returns void
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
begin
  delete from public.login_attempts
  where attempted_at < now() - interval '1 day';
end;
$$;
revoke all on function public.purge_login_attempts() from public, anon, authenticated;
grant execute on function public.purge_login_attempts() to service_role;
comment on function public.purge_login_attempts() is 'Service-role only: deletes login_attempts rows older than 1 day. Schedule with pg_cron if available.';

-- Guard: a `students` row must never exist for a user who has a
-- `user_roles` row. Staff/state confusion (claiming a pending council
-- account as a student, or a staff user ending up with both rows) is
-- impossible through this path because the trigger raises before the
-- row is written. This complements, and does not replace, the
-- edge-function checks in `student-login` / `staff-admin`.
create or replace function public.prevent_student_for_staff_user()
returns trigger
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
begin
  if exists (
    select 1
    from public.user_roles ur
    where ur.user_id = new.user_id
  ) then
    raise exception 'students row cannot be created for a staff user: a user_roles row already exists for this user'
      using errcode = '23514';
  end if;

  return new;
end;
$$;
revoke all on function public.prevent_student_for_staff_user() from public, anon, authenticated;
grant execute on function public.prevent_student_for_staff_user() to service_role;
comment on function public.prevent_student_for_staff_user() is 'Service-role only: trigger function rejecting students rows for users that have a user_roles row.';

drop trigger if exists trg_students_no_staff_user on public.students;
create trigger trg_students_no_staff_user
  before insert or update on public.students
  for each row execute function public.prevent_student_for_staff_user();

-- ============================================================================
-- access_codes_public view
-- ----------------------------------------------------------------------------
-- The only client-visible window onto access codes. It deliberately
-- omits `code_hash` (and `created_by`). `security_invoker = true` keeps
-- the table's staff-only SELECT policy in force through the view, while
-- the column-level grants below give `authenticated` the safe columns
-- needed by the invoker-checked view — table-level SELECT on the base
-- table is revoked, so `code_hash` can never be read by a client, not
-- even by staff through PostgREST.
-- ============================================================================

create or replace view public.access_codes_public
with (security_invoker = true) as
select id, label, active, expires_at, created_at
from public.access_codes;

revoke all on public.access_codes_public from public, anon;
grant select on public.access_codes_public to authenticated;
grant select, insert, update, delete on public.access_codes_public to service_role;
comment on view public.access_codes_public is 'Client-safe access-code listing: no code_hash, no created_by.';

-- ============================================================================
-- Grants and Row Level Security
-- ----------------------------------------------------------------------------
-- RLS is enabled on every table. Tables are intentionally not FORCE ROW
-- LEVEL SECURITY: the SECURITY DEFINER is_* helpers above are owned by
-- the migration role and must be able to read user_roles/students when
-- evaluating the policies that call them. Writes that must happen only
-- through the audited edge functions have no authenticated grant and no
-- write policy at all; the service role (used by those functions)
-- bypasses RLS and is granted the writes explicitly.
-- ============================================================================

alter table public.user_roles enable row level security;
alter table public.access_codes enable row level security;
alter table public.students enable row level security;
alter table public.documents enable row level security;
alter table public.document_views enable row level security;
alter table public.login_attempts enable row level security;

-- user_roles: clients may read (RLS-scoped below); writes are service-role only.
revoke all on public.user_roles from public, anon, authenticated;
grant select on public.user_roles to authenticated;
grant select, insert, update, delete on public.user_roles to service_role;

-- access_codes: no table-level SELECT for authenticated, so code_hash is
-- never readable by a client. Column grants expose only the safe columns
-- (needed by the security-invoker view and the staff SELECT policy) and
-- let staff insert/update rows (RLS-scoped to is_staff() below); code
-- creation in practice goes through the service-role staff-admin edge
-- function, which stores only the hash.
revoke all on public.access_codes from public, anon, authenticated;
grant select (id, label, active, expires_at, created_at)
  on public.access_codes to authenticated;
grant insert (label, code_hash, active, expires_at, created_by)
  on public.access_codes to authenticated;
grant update (label, code_hash, active, expires_at)
  on public.access_codes to authenticated;
grant select, insert, update, delete on public.access_codes to service_role;

-- students: clients may read their own row (RLS-scoped below); writes are
-- service-role only (student-login upserts, staff-admin updates status).
revoke all on public.students from public, anon, authenticated;
grant select on public.students to authenticated;
grant select, insert, update, delete on public.students to service_role;

-- documents: reads for active students and staff; writes for staff only
-- (all enforced by the policies below).
revoke all on public.documents from public, anon;
grant select, insert, update, delete on public.documents to authenticated;
grant select, insert, update, delete on public.documents to service_role;

-- document_views: staff may read the audit trail; rows are inserted only
-- by the service-role get-document function.
revoke all on public.document_views from public, anon, authenticated;
grant select on public.document_views to authenticated;
grant select, insert, update, delete on public.document_views to service_role;
grant usage, select on sequence public.document_views_id_seq to service_role;

-- login_attempts: service role only, deliberately without any RLS policy,
-- so anon/authenticated can neither read nor forge attempt history.
revoke all on public.login_attempts from public, anon, authenticated;
grant select, insert, update, delete on public.login_attempts to service_role;
grant usage, select on sequence public.login_attempts_id_seq to service_role;

-- user_roles policies: own row, plus owner sees all. No write policies:
-- role rows are created/removed only by the service-role staff-admin
-- edge function.
drop policy if exists "user_roles_own_select" on public.user_roles;
create policy "user_roles_own_select"
  on public.user_roles
  for select
  to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "user_roles_owner_select_all" on public.user_roles;
create policy "user_roles_owner_select_all"
  on public.user_roles
  for select
  to authenticated
  using (public.is_owner());

-- access_codes policies: staff only. There is deliberately no DELETE
-- policy: codes are deactivated/expired, never deleted, so historical
-- students.access_code_id references stay meaningful and is_active_student()
-- can still resolve the linked code.
drop policy if exists "access_codes_staff_select" on public.access_codes;
create policy "access_codes_staff_select"
  on public.access_codes
  for select
  to authenticated
  using (public.is_staff());

drop policy if exists "access_codes_staff_insert" on public.access_codes;
create policy "access_codes_staff_insert"
  on public.access_codes
  for insert
  to authenticated
  with check (public.is_staff());

drop policy if exists "access_codes_staff_update" on public.access_codes;
create policy "access_codes_staff_update"
  on public.access_codes
  for update
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

-- students policies: own row, plus staff see all. No write policies:
-- student rows are created/updated only by the service-role edge
-- functions (and the trg_students_no_staff_user trigger above rejects
-- any students row for a staff user).
drop policy if exists "students_own_select" on public.students;
create policy "students_own_select"
  on public.students
  for select
  to authenticated
  using (user_id = (select auth.uid()));

drop policy if exists "students_staff_select" on public.students;
create policy "students_staff_select"
  on public.students
  for select
  to authenticated
  using (public.is_staff());

-- documents policies: active students (whose linked access code is still
-- active and unexpired) and staff may read; only staff may write, and
-- inserts are pinned to the uploading staff user.
drop policy if exists "documents_select_student_or_staff" on public.documents;
create policy "documents_select_student_or_staff"
  on public.documents
  for select
  to authenticated
  using (public.is_active_student() or public.is_staff());

drop policy if exists "documents_staff_insert" on public.documents;
create policy "documents_staff_insert"
  on public.documents
  for insert
  to authenticated
  with check (public.is_staff() and uploaded_by = (select auth.uid()));

drop policy if exists "documents_staff_update" on public.documents;
create policy "documents_staff_update"
  on public.documents
  for update
  to authenticated
  using (public.is_staff())
  with check (public.is_staff());

drop policy if exists "documents_staff_delete" on public.documents;
create policy "documents_staff_delete"
  on public.documents
  for delete
  to authenticated
  using (public.is_staff());

-- document_views policies: staff read-only. Inserts happen only through
-- the service-role get-document function, so there is no insert policy.
drop policy if exists "document_views_staff_select" on public.document_views;
create policy "document_views_staff_select"
  on public.document_views
  for select
  to authenticated
  using (public.is_staff());

-- ============================================================================
-- Storage: private `library` bucket (PDF only, 50 MB)
-- ----------------------------------------------------------------------------
-- Students have no direct storage access at all. Staff may select,
-- insert and delete objects in this bucket; students receive 60-second
-- signed URLs minted by the service-role get-document edge function.
-- ============================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('library', 'library', false, 52428800, array['application/pdf'])
on conflict (id) do update
  set name = excluded.name,
      public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

grant select, insert, delete on storage.objects to authenticated;
grant select, insert, update, delete on storage.objects to service_role;

drop policy if exists "library_staff_select" on storage.objects;
create policy "library_staff_select"
  on storage.objects
  for select
  to authenticated
  using (bucket_id = 'library' and public.is_staff());

drop policy if exists "library_staff_insert" on storage.objects;
create policy "library_staff_insert"
  on storage.objects
  for insert
  to authenticated
  with check (bucket_id = 'library' and public.is_staff());

drop policy if exists "library_staff_delete" on storage.objects;
create policy "library_staff_delete"
  on storage.objects
  for delete
  to authenticated
  using (bucket_id = 'library' and public.is_staff());

-- ============================================================================
-- Post-migration verification: service-role-only function privileges
-- ----------------------------------------------------------------------------
-- Run this query (as the postgres/migration role) after applying this
-- migration to verify that no service-role-only SECURITY DEFINER
-- function is callable by anon/authenticated clients:
--
--   select routine_name, grantee, privilege_type
--   from information_schema.routine_privileges
--   where routine_schema = 'public'
--     and routine_name in (
--       'verify_access_code',
--       'find_user_id_by_email',
--       'touch_student_login',
--       'register_login_attempt',
--       'purge_login_attempts',
--       'prevent_student_for_staff_user'
--     )
--   order by routine_name, grantee;
--
-- Expected result: EXECUTE grants only to service_role (plus the owning
-- postgres role, if displayed) for every routine listed above. There
-- must be NO rows with grantee PUBLIC, anon, or authenticated for those
-- routines. The is_owner / is_staff / is_active_student helpers are
-- intentionally granted to authenticated because the RLS policies above
-- call them, and are therefore not part of this check.
-- ============================================================================
