-- EduSphere student exam portal — v2 login events + council overview stats
-- ============================================================================
-- Additive migration on top of 100_student_portal.sql (which defines
-- public.is_staff(), public.students, public.documents and
-- public.document_views). Run after 100; safe to re-run: the table and
-- index use IF NOT EXISTS, the policy is dropped before recreation, and
-- the functions use CREATE OR REPLACE.
--
-- Adds:
--   * public.login_events — one row per successful sign-in (any role),
--     written only by the service-role record_login() helper that the
--     unified sign-in edge function calls. No client write path exists:
--     authenticated/anon have no INSERT/UPDATE/DELETE grant or policy,
--     so login history cannot be forged or erased from the browser.
--   * public.record_login(uuid, text) — service-role only insert helper.
--   * public.portal_stats() — staff-only aggregate for the council
--     overview tab. SECURITY DEFINER with an explicit is_staff() gate
--     that raises an exception for students/unauthenticated callers.
-- ============================================================================

-- ============================================================================
-- Table: login_events
-- ============================================================================

create table if not exists public.login_events (
  id        bigserial primary key,
  user_id   uuid references auth.users (id) on delete cascade,
  role      text,
  logged_at timestamptz not null default now()
);

-- Recent-logins lookup and the 7-day / today windows all filter or order
-- by logged_at.
create index if not exists idx_login_events_logged_at
  on public.login_events (logged_at desc);

comment on table public.login_events is 'Audit trail of successful sign-ins (all roles), written only via record_login() by the service-role sign-in function.';

-- ============================================================================
-- Privileges + RLS: staff may read, nobody may write from a client role.
-- service_role bypasses RLS but still gets an explicit all-privileges
-- grant so the record_login() insert is deliberate, not incidental.
-- ============================================================================

alter table public.login_events enable row level security;

revoke all on table public.login_events from public, anon, authenticated;
grant select on table public.login_events to authenticated;
grant select, insert, update, delete on table public.login_events to service_role;

drop policy if exists login_events_staff_select on public.login_events;
create policy "login_events_staff_select" on public.login_events
  for select to authenticated
  using ((select public.is_staff()));

-- ============================================================================
-- record_login(p_user_id, p_role) — service role only.
-- Called by the unified sign-in edge function after a successful
-- sign-in (student access-code flow or staff password flow). A null
-- user id is meaningless as a login event, so it is rejected outright
-- instead of silently inserting an orphan row.
-- ============================================================================

create or replace function public.record_login(p_user_id uuid, p_role text)
returns void
language plpgsql
security definer
set search_path = public, extensions
as $$
begin
  if p_user_id is null then
    raise exception 'record_login: p_user_id is required' using errcode = '22004';
  end if;

  insert into public.login_events (user_id, role)
  values (p_user_id, p_role);
end;
$$;
revoke all on function public.record_login(uuid, text) from public, anon, authenticated;
grant execute on function public.record_login(uuid, text) to service_role;
comment on function public.record_login(uuid, text) is 'Service-role only: appends one row to login_events for a successful sign-in.';

-- ============================================================================
-- portal_stats() — council overview aggregates.
-- Staff only: raises 42501 when the caller is not owner/council.
-- Security-definer so the aggregate can read students/documents/views
-- and auth.users (for staff display names/emails) in one pinned
-- search_path; the explicit is_staff() check is what gates access.
-- All counts are plain aggregates over the source tables; the
-- recent_logins list resolves full_name/email from the students row
-- when one exists, else from the auth user (staff have no students
-- row), and always yields a JSON array (empty when there are no
-- login events yet).
-- ============================================================================

create or replace function public.portal_stats()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_result jsonb;
begin
  if not public.is_staff() then
    raise exception 'portal_stats: staff access required' using errcode = '42501';
  end if;

  select jsonb_build_object(
    'students_total', (
      select count(*) from public.students
    ),
    'students_active', (
      select count(*) from public.students s where s.status = 'active'
    ),
    'students_revoked', (
      select count(*) from public.students s where s.status = 'revoked'
    ),
    'logins_today', (
      select count(*)
      from public.login_events le
      where le.logged_at >= date_trunc('day', now())
    ),
    'logins_7d', (
      select count(*)
      from public.login_events le
      where le.logged_at >= now() - interval '7 days'
    ),
    'active_students_7d', (
      select count(distinct le.user_id)
      from public.login_events le
      where le.role = 'student'
        and le.user_id is not null
        and le.logged_at >= now() - interval '7 days'
    ),
    'documents_total', (
      select count(*) from public.documents
    ),
    'documents_by_kind', (
      select jsonb_build_object(
        'past_exam', count(*) filter (where d.kind = 'past_exam'),
        'mock_exam', count(*) filter (where d.kind = 'mock_exam'),
        'guide',     count(*) filter (where d.kind = 'guide'),
        'notes',     count(*) filter (where d.kind = 'notes'),
        'other',     count(*) filter (where d.kind = 'other')
      )
      from public.documents d
    ),
    'views_7d', (
      select count(*)
      from public.document_views dv
      where dv.viewed_at >= now() - interval '7 days'
    ),
    'recent_logins', coalesce((
      select jsonb_agg(
        recent.entry
        order by recent.entry_logged_at desc, recent.entry_id desc
      )
      from (
        select
          jsonb_build_object(
            'full_name', coalesce(
              s.full_name,
              au.raw_user_meta_data ->> 'full_name',
              au.raw_user_meta_data ->> 'name',
              au.email,
              ''
            ),
            'email', coalesce(s.email, au.email, ''),
            'role', coalesce(
              le.role,
              ur.role,
              case when s.user_id is not null then 'student' end
            ),
            'logged_at', to_char(
              le.logged_at at time zone 'utc',
              'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
            )
          ) as entry,
          le.logged_at as entry_logged_at,
          le.id as entry_id
        from public.login_events le
        left join public.students s
          on s.user_id = le.user_id
        left join public.user_roles ur
          on ur.user_id = le.user_id
        left join auth.users au
          on au.id = le.user_id
        order by le.logged_at desc, le.id desc
        limit 10
      ) as recent
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;
revoke all on function public.portal_stats() from public, anon, authenticated;
grant execute on function public.portal_stats() to authenticated, service_role;
comment on function public.portal_stats() is 'Staff only (raises 42501 otherwise): JSON aggregates for the council overview plus the 10 most recent logins.';
