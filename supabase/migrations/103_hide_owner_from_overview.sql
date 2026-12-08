-- 103: hide the owner's sign-ins from council callers in portal_stats().recent_logins
-- (the owner account is hidden by product design; only the owner sees owner rows).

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
        -- The owner is hidden: only the owner sees owner sign-ins in the list.
        where public.is_owner()
           or coalesce(le.role, ur.role, '') <> 'owner'
        order by le.logged_at desc, le.id desc
        limit 10
      ) as recent
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;

revoke all on function public.portal_stats() from public, anon, authenticated;
grant execute on function public.portal_stats() to authenticated;
