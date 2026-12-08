-- EduSphere student exam portal — v3 activity tracking, devices and abuse flags
-- ============================================================================
-- Additive migration on top of 100_student_portal.sql,
-- 101_login_events_stats.sql and 103_hide_owner_from_overview.sql.
-- Run after those migrations; safe to re-run: columns, tables and indexes
-- use IF NOT EXISTS, functions use CREATE OR REPLACE, policies and triggers
-- are dropped before recreation, and every object below carries an explicit
-- GRANT/REVOKE so re-running converges on the same privileges.
--
-- Adds:
--   * Device columns on public.login_events (written at sign-in time).
--   * public.user_devices  — one row per (user, device), upserted per login.
--   * public.activity_events — append-only audit stream (logins, page and
--     document views, violations, client errors, staff actions, consent).
--     Clients can never write it directly; only the service-role functions
--     record_login_device() / log_activity() / the documents audit trigger
--     insert rows, and portalApi reads it back through staff RLS.
--   * record_login_device(uuid, text, jsonb) — service role only.
--   * log_activity(jsonb) — service role only, batch insert with sanitisation.
--   * log_document_change() trigger — staff_action audit rows on
--     documents INSERT/DELETE; never raises.
--   * abuse_flags(integer) / error_summary(integer) — staff-only JSONB
--     aggregates for the council Alerts tab (set-based, no loops).
--   * purge_old_activity(integer) — service role only retention sweep
--     (events kept 180 days by product policy; schedule with pg_cron if
--     available, otherwise call it from an external scheduler).
--   * portal_stats() — CREATE OR REPLACE with the migration-103 output
--     plus alerts_open, client_errors_24h, devices_total, a 20-row
--     recent_logins list carrying user_id and a device object (or null
--     for pre-v3 rows).
--
-- Owner hiding (product rule, applied on every read path below):
--   * RLS select policies on login_events / user_devices / activity_events
--     require is_staff() and (is_owner() OR subject is not an owner).
--     The subject check goes through the SECURITY DEFINER helpers
--     is_owner_id(uuid) (subject user) and is_owner_email(text) (subject
--     email — login_failed rows carry the submitted email with a null
--     user_id, so a user-id check alone would leak the owner's email to
--     council) instead of an inline EXISTS on user_roles: a direct
--     subquery against user_roles inside an RLS policy is itself filtered
--     by the user_roles policies (a council caller can only see their own
--     user_roles row), which would both leak owner rows and risk policy
--     recursion. The helpers run as the migration role (table owner, RLS
--     not forced) so they see every row, and they query user_roles —
--     whose policies call only is_owner() — so there is no recursion cycle.
--   * SECURITY DEFINER aggregates (abuse_flags, error_summary,
--     portal_stats) filter out rows whose subject is an owner unless the
--     caller is_owner(). Inside a definer function owned by the migration
--     role the user_roles lookup is not RLS-filtered, so a direct EXISTS
--     there is correct.
-- ============================================================================

-- ============================================================================
-- login_events: device columns (additive, nullable: pre-v3 rows stay null
-- and portal_stats() renders their device as JSON null)
-- ============================================================================

alter table public.login_events
  add column if not exists device_id   text,
  add column if not exists ip          text,
  add column if not exists country     text,
  add column if not exists city        text,
  add column if not exists browser     text,
  add column if not exists os          text,
  add column if not exists device_type text,
  add column if not exists user_agent  text,
  add column if not exists screen      text,
  add column if not exists language    text,
  add column if not exists timezone    text;

comment on table public.login_events is 'Audit trail of successful sign-ins (all roles) with device facts from v3; written only by record_login()/record_login_device() via the service role.';

-- ============================================================================
-- user_devices: one row per (user, device). Upserted by
-- record_login_device() on every sign-in: first_seen is the first login
-- from that device, last_seen/login_count/last_ip/last_country and the
-- parsed browser facts refresh on each later login.
-- ============================================================================

create table if not exists public.user_devices (
  user_id     uuid references auth.users (id) on delete cascade,
  device_id   text,
  first_seen  timestamptz default now(),
  last_seen   timestamptz default now(),
  login_count integer default 0,
  last_ip     text,
  last_country text,
  browser     text,
  os          text,
  device_type text,
  screen      text,
  language    text,
  timezone    text,
  user_agent  text,
  primary key (user_id, device_id)
);

comment on table public.user_devices is 'Devices seen per user, upserted at sign-in by record_login_device(); staff read for the council Students/Activity views.';

-- ============================================================================
-- activity_events: the v3 audit stream. `at` defaults to now() and ids are
-- bigserial so the client can paginate with a before-id cursor.
-- `severity` is 0 (ordinary), 1 (notable/watch) or 2 (act now).
-- `detail` is a small JSONB object (sanitised by log_activity()).
-- ============================================================================

create table if not exists public.activity_events (
  id          bigserial primary key,
  at          timestamptz default now(),
  user_id     uuid references auth.users (id) on delete set null,
  email       text,
  full_name   text,
  role        text,
  event       text check (event in (
                'login', 'login_failed', 'logout', 'page', 'doc_view',
                'doc_open', 'doc_close', 'violation', 'client_error',
                'staff_action', 'consent'
              )),
  doc_id      uuid references public.documents (id) on delete set null,
  doc_title   text,
  path        text,
  session_id  text,
  device_id   text,
  ip          text,
  country     text,
  city        text,
  user_agent  text,
  browser     text,
  os          text,
  device_type text,
  screen      text,
  language    text,
  timezone    text,
  severity    smallint default 0 check (severity between 0 and 2),
  detail      jsonb default '{}'::jsonb
);

comment on table public.activity_events is 'Append-only audit stream for abuse detection and bug hunting; written only by service-role helpers, read by staff through RLS.';

-- ============================================================================
-- Indexes, from the v3 query patterns: per-user timelines and the student
-- drawer (user_id, at desc), global feeds and retention sweeps (at desc),
-- per-event feeds (event, at desc), shared-device / shared-IP abuse checks
-- (device_id, ip), before-id pagination (id desc), plus device listings.
-- (The per-user login history index already exists from migration 102 as
-- idx_login_events_user_id_logged_at on (user_id, logged_at desc); this
-- file deliberately does not recreate it under a second name.)
-- ============================================================================

create index if not exists idx_activity_events_user_at
  on public.activity_events (user_id, at desc);

create index if not exists idx_activity_events_at
  on public.activity_events (at desc);

create index if not exists idx_activity_events_event_at
  on public.activity_events (event, at desc);

create index if not exists idx_activity_events_device_id
  on public.activity_events (device_id);

create index if not exists idx_activity_events_ip
  on public.activity_events (ip);

create index if not exists idx_activity_events_id_desc
  on public.activity_events (id desc);

create index if not exists idx_user_devices_user_last_seen
  on public.user_devices (user_id, last_seen desc);

create index if not exists idx_user_devices_device_id
  on public.user_devices (device_id);

-- ============================================================================
-- Helpers: is_owner_id(p_user_id) and is_owner_email(p_email) — subject-side
-- owner checks for RLS. SECURITY DEFINER with pinned search_path, owned by
-- the migration role, so the user_roles lookup inside is not filtered by
-- the user_roles RLS policies of the calling (possibly council) user. Each
-- only ever answers about one explicitly supplied subject; granted to
-- authenticated because the select policies below call them, and to
-- service_role like the other is_* helpers.
-- ============================================================================

create or replace function public.is_owner_id(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select p_user_id is not null and exists (
    select 1
    from public.user_roles ur
    where ur.user_id = p_user_id
      and ur.role = 'owner'
  );
$$;
revoke all on function public.is_owner_id(uuid) from public, anon, authenticated;
grant execute on function public.is_owner_id(uuid) to authenticated, service_role;
comment on function public.is_owner_id(uuid) is 'True when the given user id has an owner row in user_roles. Used by RLS select policies to hide owner rows from council callers without RLS recursion.';

create or replace function public.is_owner_email(p_email text)
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select p_email is not null and btrim(p_email) <> '' and exists (
    select 1
    from auth.users au
    join public.user_roles ur
      on ur.user_id = au.id
      and ur.role = 'owner'
    where lower(au.email) = lower(btrim(p_email))
  );
$$;
revoke all on function public.is_owner_email(text) from public, anon, authenticated;
grant execute on function public.is_owner_email(text) to authenticated, service_role;
comment on function public.is_owner_email(text) is 'True when the given email belongs to a user with an owner row. Used by the activity_events RLS policy so login_failed rows about the owner (null user_id) stay hidden from council.';

-- ============================================================================
-- Privileges + RLS for login_events / user_devices / activity_events.
-- Clients get SELECT only (policies below scope it to staff, with owner
-- rows hidden from non-owner staff). There are deliberately no
-- insert/update/delete policies and no write grants for authenticated:
-- every write path goes through the service-role functions below (or the
-- documents audit trigger). service_role gets ALL on each table plus the
-- bigserial sequence usage needed for its inserts.
-- ============================================================================

alter table public.login_events enable row level security;
alter table public.user_devices enable row level security;
alter table public.activity_events enable row level security;

revoke all on table public.login_events from public, anon, authenticated;
grant select on table public.login_events to authenticated;
grant all on table public.login_events to service_role;
revoke all on sequence public.login_events_id_seq from public, anon, authenticated;
grant usage, select on sequence public.login_events_id_seq to service_role;

revoke all on table public.user_devices from public, anon, authenticated;
grant select on table public.user_devices to authenticated;
grant all on table public.user_devices to service_role;

revoke all on table public.activity_events from public, anon, authenticated;
grant select on table public.activity_events to authenticated;
grant all on table public.activity_events to service_role;
revoke all on sequence public.activity_events_id_seq from public, anon, authenticated;
grant usage, select on sequence public.activity_events_id_seq to service_role;

-- login_events select: staff only, owner sign-ins hidden from council.
drop policy if exists login_events_staff_select on public.login_events;
create policy "login_events_staff_select" on public.login_events
  for select to authenticated
  using (
    (select public.is_staff())
    and (
      (select public.is_owner())
      or (
        coalesce(role, '') <> 'owner'
        and not (select public.is_owner_id(public.login_events.user_id))
      )
    )
  );

-- user_devices select: staff only, owner devices hidden from council.
drop policy if exists user_devices_staff_select on public.user_devices;
create policy "user_devices_staff_select" on public.user_devices
  for select to authenticated
  using (
    (select public.is_staff())
    and (
      (select public.is_owner())
      or not (select public.is_owner_id(public.user_devices.user_id))
    )
  );

-- activity_events select: staff only; owner subjects hidden from council
-- via the role column, the subject's user_roles row (rows written before
-- role resolution existed may have a null role), and the subject email
-- (login_failed rows have a null user_id but carry the submitted email,
-- which for the owner must never reach council).
drop policy if exists activity_events_staff_select on public.activity_events;
create policy "activity_events_staff_select" on public.activity_events
  for select to authenticated
  using (
    (select public.is_staff())
    and (
      (select public.is_owner())
      or (
        coalesce(role, '') <> 'owner'
        and not (select public.is_owner_id(public.activity_events.user_id))
        and not (select public.is_owner_email(public.activity_events.email))
      )
    )
  );

-- ============================================================================
-- record_login_device(p_user_id, p_role, p_device) — service role only.
-- The v3 replacement for record_login(): one call per successful sign-in.
--   * inserts a login_events row carrying the device facts from p_device
--     (keys device_id, ip, country, city, browser, os, device_type,
--     user_agent, screen, language, timezone; any may be missing; a
--     non-object p_device is treated as empty instead of erroring),
--   * upserts user_devices when a device_id is present (first login from
--     the device starts login_count at 1; later logins increment it and
--     refresh last_seen / last_ip / last_country / browser facts,
--     preserving previously known values when the new payload omits one),
--   * inserts an activity_events 'login' row with email/full_name/role
--     resolved from students, then auth.users / user_roles, with
--     severity 1 when this device_id is new for a user who already has
--     at least one OTHER device (a possible account share), else 0.
-- The severity decision is made from user_devices BEFORE the upsert, and
-- a transaction-scoped advisory lock per user serializes concurrent
-- first logins from two new devices so the decision cannot race to 0
-- for both. The stored role is resolved authoritatively from the
-- database (user_roles, then students); p_role is accepted only as a
-- validated fallback, never as an override that could mislabel a row
-- (for example as 'owner') and corrupt the owner-hiding filters.
-- ============================================================================

create or replace function public.record_login_device(p_user_id uuid, p_role text, p_device jsonb)
returns void
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_device      jsonb;
  v_device_id   text;
  v_ip          text;
  v_country     text;
  v_city        text;
  v_browser     text;
  v_os          text;
  v_device_type text;
  v_user_agent  text;
  v_screen      text;
  v_language    text;
  v_timezone    text;
  v_email       text;
  v_full_name   text;
  v_role        text;
  v_severity    smallint := 0;
begin
  if p_user_id is null then
    raise exception 'record_login_device: p_user_id is required' using errcode = '22004';
  end if;

  -- Serialize concurrent logins for the same user so the new-device
  -- severity check below and the user_devices upsert stay consistent.
  perform pg_advisory_xact_lock(hashtext('record_login_device:' || p_user_id::text));

  v_device := case
    when jsonb_typeof(p_device) = 'object' then p_device
    else '{}'::jsonb
  end;
  v_device_id   := left(nullif(btrim(coalesce(v_device->>'device_id', '')), ''), 500);
  v_ip          := left(nullif(btrim(coalesce(v_device->>'ip', '')), ''), 500);
  v_country     := left(nullif(btrim(coalesce(v_device->>'country', '')), ''), 500);
  v_city        := left(nullif(btrim(coalesce(v_device->>'city', '')), ''), 500);
  v_browser     := left(nullif(btrim(coalesce(v_device->>'browser', '')), ''), 500);
  v_os          := left(nullif(btrim(coalesce(v_device->>'os', '')), ''), 500);
  v_device_type := left(nullif(btrim(coalesce(v_device->>'device_type', '')), ''), 500);
  v_user_agent  := left(nullif(btrim(coalesce(v_device->>'user_agent', '')), ''), 500);
  v_screen      := left(nullif(btrim(coalesce(v_device->>'screen', '')), ''), 500);
  v_language    := left(nullif(btrim(coalesce(v_device->>'language', '')), ''), 500);
  v_timezone    := left(nullif(btrim(coalesce(v_device->>'timezone', '')), ''), 500);

  -- Severity: a brand-new device_id for a user who already has another
  -- device. Evaluated before the upsert below changes user_devices.
  if v_device_id is not null
     and not exists (
       select 1 from public.user_devices ud
       where ud.user_id = p_user_id
         and ud.device_id = v_device_id
     )
     and exists (
       select 1 from public.user_devices ud
       where ud.user_id = p_user_id
         and ud.device_id <> v_device_id
     ) then
    v_severity := 1;
  end if;

  -- Resolve display identity: students row first, then the auth user
  -- (raw_user_meta_data full_name/name), then user_roles for the role.
  -- Role precedence is authoritative DB role first; the caller-supplied
  -- p_role is only a validated fallback for a user with neither row.
  select
    coalesce(s.email, au.email),
    coalesce(
      s.full_name,
      au.raw_user_meta_data ->> 'full_name',
      au.raw_user_meta_data ->> 'name',
      au.email,
      ''
    ),
    coalesce(
      ur.role,
      case when s.user_id is not null then 'student' end,
      case
        when lower(btrim(coalesce(p_role, ''))) in ('owner', 'council', 'student')
          then lower(btrim(p_role))
      end
    )
  into v_email, v_full_name, v_role
  from (select 1 as marker) seed
  left join public.students s on s.user_id = p_user_id
  left join public.user_roles ur on ur.user_id = p_user_id
  left join auth.users au on au.id = p_user_id;

  insert into public.login_events (
    user_id, role, device_id, ip, country, city, browser, os,
    device_type, user_agent, screen, language, timezone
  )
  values (
    p_user_id, v_role, v_device_id, v_ip, v_country, v_city, v_browser,
    v_os, v_device_type, v_user_agent, v_screen, v_language, v_timezone
  );

  if v_device_id is not null then
    insert into public.user_devices (
      user_id, device_id, login_count, last_ip, last_country, browser,
      os, device_type, screen, language, timezone, user_agent
    )
    values (
      p_user_id, v_device_id, 1, v_ip, v_country, v_browser, v_os,
      v_device_type, v_screen, v_language, v_timezone, v_user_agent
    )
    on conflict (user_id, device_id) do update set
      last_seen   = now(),
      login_count = public.user_devices.login_count + 1,
      last_ip     = coalesce(excluded.last_ip, public.user_devices.last_ip),
      last_country = coalesce(excluded.last_country, public.user_devices.last_country),
      browser     = coalesce(excluded.browser, public.user_devices.browser),
      os          = coalesce(excluded.os, public.user_devices.os),
      device_type = coalesce(excluded.device_type, public.user_devices.device_type),
      screen      = coalesce(excluded.screen, public.user_devices.screen),
      language    = coalesce(excluded.language, public.user_devices.language),
      timezone    = coalesce(excluded.timezone, public.user_devices.timezone),
      user_agent  = coalesce(excluded.user_agent, public.user_devices.user_agent);
  end if;

  insert into public.activity_events (
    user_id, email, full_name, role, event, device_id, ip, country,
    city, user_agent, browser, os, device_type, screen, language,
    timezone, severity, detail
  )
  values (
    p_user_id, v_email, v_full_name, v_role, 'login', v_device_id, v_ip,
    v_country, v_city, v_user_agent, v_browser, v_os, v_device_type,
    v_screen, v_language, v_timezone, v_severity, '{}'::jsonb
  );
end;
$$;
revoke all on function public.record_login_device(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.record_login_device(uuid, text, jsonb) to service_role;
comment on function public.record_login_device(uuid, text, jsonb) is 'Service-role only: records one successful sign-in in login_events (with device facts), upserts user_devices, and appends a login activity event (severity 1 for a new device when another device exists). Role is resolved authoritatively from user_roles/students.';

-- ============================================================================
-- log_activity(p_rows) — service role only. Batch writer behind the
-- track edge function and the other edge functions' audit calls.
-- p_rows is a JSON array (at most the first 50 objects are processed) of
-- activity_events columns, excluding id/at (at defaults to now()).
-- Sanitisation, all set-based in one INSERT ... SELECT:
--   * non-object elements and rows whose event is outside the check list
--     are skipped (never abort the batch),
--   * every text column is trimmed and truncated to 500 chars,
--   * detail is kept only when it is a JSON object of at most 2000 chars
--     of text, otherwise '{}',
--   * severity is parsed defensively (at most six digits, so the cast
--     can never overflow and abort the batch) and clamped to 0..2 (the
--     track function already decides severity server-side; the client
--     value never reaches here unchecked),
--   * role is normalised to owner/council/student or treated as missing
--     (resolved from user_id below), so a supplied role label can never
--     spoof the owner-hiding filters,
--   * user_id / doc_id are accepted only as well-formed UUIDs that still
--     reference an auth user / a document, else null (so a stale id can
--     never fail the whole batch on a foreign key),
--   * email / full_name / role are resolved from user_id (students, then
--     auth.users / user_roles) when the payload omits them.
-- Returns the number of rows inserted.
-- ============================================================================

create or replace function public.log_activity(p_rows jsonb)
returns integer
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_inserted integer := 0;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    return 0;
  end if;

  with raw as (
    select
      e.obj as obj,
      case
        when e.obj->>'user_id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          then (e.obj->>'user_id')::uuid
      end as user_id_raw,
      case
        when e.obj->>'doc_id' ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          then (e.obj->>'doc_id')::uuid
      end as doc_id_raw,
      left(nullif(btrim(coalesce(e.obj->>'email', '')), ''), 500) as email_raw,
      left(nullif(btrim(coalesce(e.obj->>'full_name', '')), ''), 500) as full_name_raw,
      case
        when lower(btrim(coalesce(e.obj->>'role', ''))) in ('owner', 'council', 'student')
          then lower(btrim(e.obj->>'role'))
      end as role_raw,
      left(nullif(btrim(coalesce(e.obj->>'event', '')), ''), 500) as event_raw,
      left(nullif(btrim(coalesce(e.obj->>'doc_title', '')), ''), 500) as doc_title_raw,
      left(nullif(btrim(coalesce(e.obj->>'path', '')), ''), 500) as path_raw,
      left(nullif(btrim(coalesce(e.obj->>'session_id', '')), ''), 500) as session_id_raw,
      left(nullif(btrim(coalesce(e.obj->>'device_id', '')), ''), 500) as device_id_raw,
      left(nullif(btrim(coalesce(e.obj->>'ip', '')), ''), 500) as ip_raw,
      left(nullif(btrim(coalesce(e.obj->>'country', '')), ''), 500) as country_raw,
      left(nullif(btrim(coalesce(e.obj->>'city', '')), ''), 500) as city_raw,
      left(nullif(btrim(coalesce(e.obj->>'user_agent', '')), ''), 500) as user_agent_raw,
      left(nullif(btrim(coalesce(e.obj->>'browser', '')), ''), 500) as browser_raw,
      left(nullif(btrim(coalesce(e.obj->>'os', '')), ''), 500) as os_raw,
      left(nullif(btrim(coalesce(e.obj->>'device_type', '')), ''), 500) as device_type_raw,
      left(nullif(btrim(coalesce(e.obj->>'screen', '')), ''), 500) as screen_raw,
      left(nullif(btrim(coalesce(e.obj->>'language', '')), ''), 500) as language_raw,
      left(nullif(btrim(coalesce(e.obj->>'timezone', '')), ''), 500) as timezone_raw,
      case
        when e.obj->>'severity' ~ '^-?[0-9]{1,6}$'
          then least(2, greatest(0, (e.obj->>'severity')::integer))
        else 0
      end as severity_raw,
      case
        when jsonb_typeof(e.obj->'detail') = 'object'
         and length((e.obj->'detail')::text) <= 2000
          then e.obj->'detail'
        else '{}'::jsonb
      end as detail_raw
    from jsonb_array_elements(p_rows) with ordinality as e(obj, ord)
    where jsonb_typeof(e.obj) = 'object'
      and e.ord <= 50
  ),
  validated as (
    select
      r.*,
      case
        when r.user_id_raw is not null and exists (
          select 1 from auth.users au_check where au_check.id = r.user_id_raw
        ) then r.user_id_raw
      end as user_id,
      case
        when r.doc_id_raw is not null and exists (
          select 1 from public.documents d_check where d_check.id = r.doc_id_raw
        ) then r.doc_id_raw
      end as doc_id
    from raw r
    where r.event_raw in (
      'login', 'login_failed', 'logout', 'page', 'doc_view', 'doc_open',
      'doc_close', 'violation', 'client_error', 'staff_action', 'consent'
    )
  )
  insert into public.activity_events (
    user_id, email, full_name, role, event, doc_id, doc_title, path,
    session_id, device_id, ip, country, city, user_agent, browser, os,
    device_type, screen, language, timezone, severity, detail
  )
  select
    v.user_id,
    coalesce(v.email_raw, s.email, au.email),
    coalesce(
      v.full_name_raw,
      s.full_name,
      au.raw_user_meta_data ->> 'full_name',
      au.raw_user_meta_data ->> 'name',
      au.email
    ),
    coalesce(
      v.role_raw,
      ur.role,
      case when s.user_id is not null then 'student' end
    ),
    v.event_raw,
    v.doc_id,
    v.doc_title_raw,
    v.path_raw,
    v.session_id_raw,
    v.device_id_raw,
    v.ip_raw,
    v.country_raw,
    v.city_raw,
    v.user_agent_raw,
    v.browser_raw,
    v.os_raw,
    v.device_type_raw,
    v.screen_raw,
    v.language_raw,
    v.timezone_raw,
    v.severity_raw::smallint,
    v.detail_raw
  from validated v
  left join public.students s on s.user_id = v.user_id
  left join public.user_roles ur on ur.user_id = v.user_id
  left join auth.users au on au.id = v.user_id;

  get diagnostics v_inserted = ROW_COUNT;
  return v_inserted;
end;
$$;
revoke all on function public.log_activity(jsonb) from public, anon, authenticated;
grant execute on function public.log_activity(jsonb) to service_role;
comment on function public.log_activity(jsonb) is 'Service-role only: sanitises and inserts up to 50 activity_events rows from a JSON array, resolving email/full_name/role from user_id when missing; returns the inserted count.';

-- ============================================================================
-- Documents audit trigger. Every documents INSERT writes a staff_action
-- 'upload' activity row and every DELETE a 'delete' row (doc_id is null
-- after a delete: the column is ON DELETE SET NULL and the document row
-- no longer exists for the FK to reference). The actor is
-- coalesce(auth.uid(), uploaded_by) — identical whenever the staff client
-- inserts directly, and still attributed when a service-role path inserts
-- on the staff member's behalf. The whole body is wrapped in an exception
-- block: auditing must never break an upload or a delete.
-- ============================================================================

create or replace function public.log_document_change()
returns trigger
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_user_id   uuid;
  v_email     text;
  v_full_name text;
  v_role      text;
  v_detail    jsonb;
begin
  begin
    if TG_OP = 'INSERT' then
      v_user_id := coalesce(auth.uid(), NEW.uploaded_by);
      v_detail := jsonb_build_object(
        'action', 'upload',
        'kind', NEW.kind,
        'semester', NEW.semester,
        'track', NEW.track,
        'course', NEW.course,
        'exam_type', NEW.exam_type,
        'year', NEW.year
      );
    elsif TG_OP = 'DELETE' then
      v_user_id := coalesce(auth.uid(), OLD.uploaded_by);
      v_detail := jsonb_build_object(
        'action', 'delete',
        'kind', OLD.kind,
        'semester', OLD.semester,
        'track', OLD.track,
        'course', OLD.course,
        'exam_type', OLD.exam_type,
        'year', OLD.year
      );
    else
      return coalesce(NEW, OLD);
    end if;

    select
      au.email,
      coalesce(
        au.raw_user_meta_data ->> 'full_name',
        au.raw_user_meta_data ->> 'name',
        au.email
      ),
      ur.role
    into v_email, v_full_name, v_role
    from (select 1 as marker) seed
    left join auth.users au on au.id = v_user_id
    left join public.user_roles ur on ur.user_id = v_user_id;

    insert into public.activity_events (
      user_id, email, full_name, role, event, doc_id, doc_title, detail
    )
    values (
      v_user_id,
      v_email,
      v_full_name,
      v_role,
      'staff_action',
      case when TG_OP = 'INSERT' then NEW.id else null end,
      case when TG_OP = 'INSERT' then NEW.title else OLD.title end,
      v_detail
    );
  exception when others then
    -- Auditing must never raise into the documents write that triggered it.
    perform 1;
  end;

  if TG_OP = 'DELETE' then
    return OLD;
  end if;
  return NEW;
end;
$$;
-- Trigger functions fire in the context of the user whose statement
-- triggered them, so authenticated (the council client inserting or
-- deleting documents via PostgREST) needs EXECUTE, or its write is denied
-- before this body — and its exception guard — can run. This is the same
-- reason migration 102 grants preserve_document_uploaded_by() to
-- authenticated. A trigger function cannot be called directly (e.g. via
-- RPC Postgres errors), so this grant opens no client write path.
revoke all on function public.log_document_change() from public, anon;
grant execute on function public.log_document_change() to authenticated, service_role;
comment on function public.log_document_change() is 'Trigger function appending a staff_action activity row (upload/delete) for every documents change; never raises. Granted to authenticated because staff documents writes fire it.';

drop trigger if exists documents_audit_ins on public.documents;
create trigger documents_audit_ins
  after insert on public.documents
  for each row execute function public.log_document_change();
comment on trigger documents_audit_ins on public.documents is 'Writes a staff_action upload activity row after each documents INSERT.';

drop trigger if exists documents_audit_del on public.documents;
create trigger documents_audit_del
  after delete on public.documents
  for each row execute function public.log_document_change();
comment on trigger documents_audit_del on public.documents is 'Writes a staff_action delete activity row after each documents DELETE (doc_id null).';

-- ============================================================================
-- abuse_flags(p_hours) — staff only (raises 42501 otherwise), granted to
-- authenticated. Set-based: one shared materialised filtered CTE over
-- activity_events in the window (base, scanned once for all eight rules;
-- p_hours clamped to 1..720), then per-rule GROUP BY aggregates UNIONed
-- into a JSONB array ordered severity desc, last_at desc. Owner subjects
-- are excluded unless the caller is_owner() (role column, user_roles
-- membership, and owner-email login failures with a null user_id are all
-- treated as owner subjects).
--
-- Rules (metric -> severity):
--   many_devices    distinct device_id per user >= 3 -> 1, >= 5 -> 2
--   many_ips        distinct ip per user        >= 4 -> 1, >= 8 -> 2
--   many_countries  distinct country per user    >= 2 -> 2
--   heavy_viewing   doc_view count per user     >= 60 -> 1, >= 100 -> 2
--   many_documents  distinct doc_id viewed      >= 25 -> 1, >= 40 -> 2
--   violations      violation events per user    >= 3 -> 1, >= 10 -> 2
--   failed_logins   login_failed per email       >= 5 -> 1, >= 15 -> 2
--   shared_device   device used by >= 3 students -> 2 (subject is the
--                   device: user_id null, device_id set, detail carries
--                   the distinct-student count)
-- Each entry: kind, severity, user_id, email, full_name, role, device_id,
-- count, detail (the triggering numbers) and last_at (ISO-8601 UTC).
-- ============================================================================

create or replace function public.abuse_flags(p_hours integer default 24)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_hours    integer;
  v_since    timestamptz;
  v_is_owner boolean;
  v_result   jsonb;
begin
  if not public.is_staff() then
    raise exception 'abuse_flags: staff access required' using errcode = '42501';
  end if;

  v_hours := least(greatest(coalesce(p_hours, 24), 1), 720);
  v_since := now() - make_interval(hours => v_hours);
  v_is_owner := public.is_owner();

  with base as materialized (
    select
      ae.id, ae.at, ae.user_id, ae.email, ae.full_name, ae.role,
      ae.event, ae.doc_id, ae.device_id, ae.ip, ae.country
    from public.activity_events ae
    where ae.at >= v_since
      and (v_is_owner or coalesce(ae.role, '') <> 'owner')
      and (v_is_owner or not exists (
        select 1 from public.user_roles ur
        where ur.user_id = ae.user_id and ur.role = 'owner'
      ))
      and (v_is_owner or ae.email is null or not exists (
        select 1
        from auth.users au
        join public.user_roles ur2
          on ur2.user_id = au.id and ur2.role = 'owner'
        where lower(au.email) = lower(ae.email)
      ))
  )
  select coalesce(
    jsonb_agg(flag.entry order by flag.severity desc, flag.last_at_sort desc, flag.kind asc),
    '[]'::jsonb
  )
  into v_result
  from (
    -- many_devices: distinct device_id per user.
    select
      jsonb_build_object(
        'kind', 'many_devices',
        'severity', case when agg.metric >= 5 then 2 else 1 end,
        'user_id', agg.user_id,
        'email', coalesce(agg.email_agg, s.email, au.email, ''),
        'full_name', coalesce(agg.name_agg, s.full_name, au.raw_user_meta_data ->> 'full_name', au.raw_user_meta_data ->> 'name', au.email, ''),
        'role', coalesce(agg.role_agg, ur.role, case when s.user_id is not null then 'student' end),
        'device_id', cast(null as text),
        'count', agg.metric,
        'detail', jsonb_build_object('devices', agg.metric, 'count', agg.metric),
        'last_at', to_char(agg.last_at_sort at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ) as entry,
      case when agg.metric >= 5 then 2 else 1 end as severity,
      agg.last_at_sort as last_at_sort,
      'many_devices' as kind
    from (
      select
        b.user_id as user_id,
        count(distinct b.device_id) as metric,
        max(b.email) as email_agg,
        max(b.full_name) as name_agg,
        max(b.role) as role_agg,
        max(b.at) as last_at_sort
      from base b
      where b.user_id is not null
        and b.device_id is not null and btrim(b.device_id) <> ''
      group by b.user_id
      having count(distinct b.device_id) >= 3
    ) agg
    left join public.students s on s.user_id = agg.user_id
    left join public.user_roles ur on ur.user_id = agg.user_id
    left join auth.users au on au.id = agg.user_id

    union all

    -- many_ips: distinct ip per user.
    select
      jsonb_build_object(
        'kind', 'many_ips',
        'severity', case when agg.metric >= 8 then 2 else 1 end,
        'user_id', agg.user_id,
        'email', coalesce(agg.email_agg, s.email, au.email, ''),
        'full_name', coalesce(agg.name_agg, s.full_name, au.raw_user_meta_data ->> 'full_name', au.raw_user_meta_data ->> 'name', au.email, ''),
        'role', coalesce(agg.role_agg, ur.role, case when s.user_id is not null then 'student' end),
        'device_id', cast(null as text),
        'count', agg.metric,
        'detail', jsonb_build_object('ips', agg.metric, 'count', agg.metric),
        'last_at', to_char(agg.last_at_sort at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ) as entry,
      case when agg.metric >= 8 then 2 else 1 end as severity,
      agg.last_at_sort as last_at_sort,
      'many_ips' as kind
    from (
      select
        b.user_id as user_id,
        count(distinct b.ip) as metric,
        max(b.email) as email_agg,
        max(b.full_name) as name_agg,
        max(b.role) as role_agg,
        max(b.at) as last_at_sort
      from base b
      where b.user_id is not null
        and b.ip is not null and btrim(b.ip) <> ''
      group by b.user_id
      having count(distinct b.ip) >= 4
    ) agg
    left join public.students s on s.user_id = agg.user_id
    left join public.user_roles ur on ur.user_id = agg.user_id
    left join auth.users au on au.id = agg.user_id

    union all

    -- many_countries: distinct country per user (always severity 2).
    select
      jsonb_build_object(
        'kind', 'many_countries',
        'severity', 2,
        'user_id', agg.user_id,
        'email', coalesce(agg.email_agg, s.email, au.email, ''),
        'full_name', coalesce(agg.name_agg, s.full_name, au.raw_user_meta_data ->> 'full_name', au.raw_user_meta_data ->> 'name', au.email, ''),
        'role', coalesce(agg.role_agg, ur.role, case when s.user_id is not null then 'student' end),
        'device_id', cast(null as text),
        'count', agg.metric,
        'detail', jsonb_build_object('countries', agg.metric, 'count', agg.metric),
        'last_at', to_char(agg.last_at_sort at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ) as entry,
      2 as severity,
      agg.last_at_sort as last_at_sort,
      'many_countries' as kind
    from (
      select
        b.user_id as user_id,
        count(distinct b.country) as metric,
        max(b.email) as email_agg,
        max(b.full_name) as name_agg,
        max(b.role) as role_agg,
        max(b.at) as last_at_sort
      from base b
      where b.user_id is not null
        and b.country is not null and btrim(b.country) <> ''
      group by b.user_id
      having count(distinct b.country) >= 2
    ) agg
    left join public.students s on s.user_id = agg.user_id
    left join public.user_roles ur on ur.user_id = agg.user_id
    left join auth.users au on au.id = agg.user_id

    union all

    -- heavy_viewing: doc_view count per user.
    select
      jsonb_build_object(
        'kind', 'heavy_viewing',
        'severity', case when agg.metric >= 100 then 2 else 1 end,
        'user_id', agg.user_id,
        'email', coalesce(agg.email_agg, s.email, au.email, ''),
        'full_name', coalesce(agg.name_agg, s.full_name, au.raw_user_meta_data ->> 'full_name', au.raw_user_meta_data ->> 'name', au.email, ''),
        'role', coalesce(agg.role_agg, ur.role, case when s.user_id is not null then 'student' end),
        'device_id', cast(null as text),
        'count', agg.metric,
        'detail', jsonb_build_object('views', agg.metric, 'count', agg.metric),
        'last_at', to_char(agg.last_at_sort at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ) as entry,
      case when agg.metric >= 100 then 2 else 1 end as severity,
      agg.last_at_sort as last_at_sort,
      'heavy_viewing' as kind
    from (
      select
        b.user_id as user_id,
        count(*) as metric,
        max(b.email) as email_agg,
        max(b.full_name) as name_agg,
        max(b.role) as role_agg,
        max(b.at) as last_at_sort
      from base b
      where b.user_id is not null
        and b.event = 'doc_view'
      group by b.user_id
      having count(*) >= 60
    ) agg
    left join public.students s on s.user_id = agg.user_id
    left join public.user_roles ur on ur.user_id = agg.user_id
    left join auth.users au on au.id = agg.user_id

    union all

    -- many_documents: distinct documents viewed per user.
    select
      jsonb_build_object(
        'kind', 'many_documents',
        'severity', case when agg.metric >= 40 then 2 else 1 end,
        'user_id', agg.user_id,
        'email', coalesce(agg.email_agg, s.email, au.email, ''),
        'full_name', coalesce(agg.name_agg, s.full_name, au.raw_user_meta_data ->> 'full_name', au.raw_user_meta_data ->> 'name', au.email, ''),
        'role', coalesce(agg.role_agg, ur.role, case when s.user_id is not null then 'student' end),
        'device_id', cast(null as text),
        'count', agg.metric,
        'detail', jsonb_build_object('documents', agg.metric, 'count', agg.metric),
        'last_at', to_char(agg.last_at_sort at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ) as entry,
      case when agg.metric >= 40 then 2 else 1 end as severity,
      agg.last_at_sort as last_at_sort,
      'many_documents' as kind
    from (
      select
        b.user_id as user_id,
        count(distinct b.doc_id) as metric,
        max(b.email) as email_agg,
        max(b.full_name) as name_agg,
        max(b.role) as role_agg,
        max(b.at) as last_at_sort
      from base b
      where b.user_id is not null
        and b.event = 'doc_view'
        and b.doc_id is not null
      group by b.user_id
      having count(distinct b.doc_id) >= 25
    ) agg
    left join public.students s on s.user_id = agg.user_id
    left join public.user_roles ur on ur.user_id = agg.user_id
    left join auth.users au on au.id = agg.user_id

    union all

    -- violations: violation events per user.
    select
      jsonb_build_object(
        'kind', 'violations',
        'severity', case when agg.metric >= 10 then 2 else 1 end,
        'user_id', agg.user_id,
        'email', coalesce(agg.email_agg, s.email, au.email, ''),
        'full_name', coalesce(agg.name_agg, s.full_name, au.raw_user_meta_data ->> 'full_name', au.raw_user_meta_data ->> 'name', au.email, ''),
        'role', coalesce(agg.role_agg, ur.role, case when s.user_id is not null then 'student' end),
        'device_id', cast(null as text),
        'count', agg.metric,
        'detail', jsonb_build_object('violations', agg.metric, 'count', agg.metric),
        'last_at', to_char(agg.last_at_sort at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ) as entry,
      case when agg.metric >= 10 then 2 else 1 end as severity,
      agg.last_at_sort as last_at_sort,
      'violations' as kind
    from (
      select
        b.user_id as user_id,
        count(*) as metric,
        max(b.email) as email_agg,
        max(b.full_name) as name_agg,
        max(b.role) as role_agg,
        max(b.at) as last_at_sort
      from base b
      where b.user_id is not null
        and b.event = 'violation'
      group by b.user_id
      having count(*) >= 3
    ) agg
    left join public.students s on s.user_id = agg.user_id
    left join public.user_roles ur on ur.user_id = agg.user_id
    left join auth.users au on au.id = agg.user_id

    union all

    -- failed_logins: per email (user_id may be null on those rows); the
    -- representative user_id is the max seen in the group, if any.
    select
      jsonb_build_object(
        'kind', 'failed_logins',
        'severity', case when agg.metric >= 15 then 2 else 1 end,
        'user_id', agg.user_id,
        'email', coalesce(agg.email_agg, s.email, au.email, ''),
        'full_name', coalesce(agg.name_agg, s.full_name, au.raw_user_meta_data ->> 'full_name', au.raw_user_meta_data ->> 'name', au.email, ''),
        'role', coalesce(agg.role_agg, ur.role, case when s.user_id is not null then 'student' end),
        'device_id', cast(null as text),
        'count', agg.metric,
        'detail', jsonb_build_object('failed_logins', agg.metric, 'count', agg.metric),
        'last_at', to_char(agg.last_at_sort at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ) as entry,
      case when agg.metric >= 15 then 2 else 1 end as severity,
      agg.last_at_sort as last_at_sort,
      'failed_logins' as kind
    from (
      select
        (array_agg(b.user_id order by b.at desc))[1] as user_id,
        count(*) as metric,
        max(b.email) as email_agg,
        max(b.full_name) as name_agg,
        max(b.role) as role_agg,
        max(b.at) as last_at_sort
      from base b
      where b.event = 'login_failed'
        and b.email is not null and btrim(b.email) <> ''
      group by lower(b.email)
      having count(*) >= 5
    ) agg
    left join public.students s on s.user_id = agg.user_id
    left join public.user_roles ur on ur.user_id = agg.user_id
    left join auth.users au on au.id = agg.user_id

    union all

    -- shared_device: one device_id used by >= 3 different students.
    select
      jsonb_build_object(
        'kind', 'shared_device',
        'severity', 2,
        'user_id', cast(null as uuid),
        'email', '',
        'full_name', '',
        'role', 'student',
        'device_id', agg.device_id,
        'count', agg.metric,
        'detail', jsonb_build_object('users', agg.metric, 'students', agg.metric, 'count', agg.metric),
        'last_at', to_char(agg.last_at_sort at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
      ) as entry,
      2 as severity,
      agg.last_at_sort as last_at_sort,
      'shared_device' as kind
    from (
      select
        b.device_id as device_id,
        count(distinct b.user_id) as metric,
        max(b.at) as last_at_sort
      from base b
      where b.user_id is not null
        and b.device_id is not null and btrim(b.device_id) <> ''
        and (
          b.role = 'student'
          or exists (
            select 1 from public.students s_shared
            where s_shared.user_id = b.user_id
          )
        )
      group by b.device_id
      having count(distinct b.user_id) >= 3
    ) agg
  ) flag;

  return v_result;
end;
$$;
revoke all on function public.abuse_flags(integer) from public, anon, authenticated;
grant execute on function public.abuse_flags(integer) to authenticated;
comment on function public.abuse_flags(integer) is 'Staff only (raises 42501 otherwise): JSONB array of abuse flags from activity_events in the window (clamped 1..720h), owner subjects hidden from non-owner staff, ordered severity desc then last_at desc.';

-- ============================================================================
-- error_summary(p_hours) — staff only (raises 42501 otherwise), granted
-- to authenticated. Groups client_error events by detail->>'message'
-- truncated to 200 chars; per group: count, distinct users, last_at, and
-- the path/browser/os of the latest row in the group (LATERAL pick,
-- at desc, id desc against the materialised base). Top 50 by count.
-- Owner subjects hidden from non-owner staff exactly as in abuse_flags().
-- ============================================================================

create or replace function public.error_summary(p_hours integer default 168)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_hours    integer;
  v_since    timestamptz;
  v_is_owner boolean;
  v_result   jsonb;
begin
  if not public.is_staff() then
    raise exception 'error_summary: staff access required' using errcode = '42501';
  end if;

  v_hours := least(greatest(coalesce(p_hours, 168), 1), 720);
  v_since := now() - make_interval(hours => v_hours);
  v_is_owner := public.is_owner();

  with base as materialized (
    select
      ae.id, ae.at, ae.user_id, ae.email, ae.role, ae.detail,
      ae.path, ae.browser, ae.os
    from public.activity_events ae
    where ae.event = 'client_error'
      and ae.at >= v_since
      and (v_is_owner or coalesce(ae.role, '') <> 'owner')
      and (v_is_owner or not exists (
        select 1 from public.user_roles ur
        where ur.user_id = ae.user_id and ur.role = 'owner'
      ))
      and (v_is_owner or ae.email is null or not exists (
        select 1
        from auth.users au
        join public.user_roles ur2
          on ur2.user_id = au.id and ur2.role = 'owner'
        where lower(au.email) = lower(ae.email)
      ))
  ),
  grouped as (
    select
      coalesce(left(b.detail->>'message', 200), '') as message,
      count(*) as error_count,
      count(distinct b.user_id) as users_count,
      max(b.at) as last_at_sort
    from base b
    group by coalesce(left(b.detail->>'message', 200), '')
  )
  select coalesce(
    jsonb_agg(
      summary.entry
      order by summary.entry_count desc, summary.last_at_sort desc, summary.message asc
    ),
    '[]'::jsonb
  )
  into v_result
  from (
    select
      jsonb_build_object(
        'message', g.message,
        'count', g.error_count,
        'users', g.users_count,
        'last_at', to_char(g.last_at_sort at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
        'path', latest.path,
        'browser', latest.browser,
        'os', latest.os
      ) as entry,
      g.error_count as entry_count,
      g.last_at_sort as last_at_sort,
      g.message as message
    from grouped g
    cross join lateral (
      select b.path, b.browser, b.os
      from base b
      where coalesce(left(b.detail->>'message', 200), '') = g.message
      order by b.at desc, b.id desc
      limit 1
    ) latest
    order by g.error_count desc, g.last_at_sort desc, g.message asc
    limit 50
  ) summary;

  return v_result;
end;
$$;
revoke all on function public.error_summary(integer) from public, anon, authenticated;
grant execute on function public.error_summary(integer) to authenticated;
comment on function public.error_summary(integer) is 'Staff only (raises 42501 otherwise): top 50 client_error groups (message truncated to 200 chars) with count, distinct users, last_at and latest path/browser/os; owner subjects hidden from non-owner staff.';

-- ============================================================================
-- purge_old_activity(p_days) — service role only. Retention sweep for
-- the 180-day product policy: deletes activity_events and login_events
-- older than p_days (null -> 180, negative -> 0) and returns the number
-- of activity_events deleted. Schedule with pg_cron if available, e.g.
--   select cron.schedule('purge-old-activity', '0 4 * * *',
--     $$select public.purge_old_activity(180);$$);
-- otherwise call it from an external scheduler with the service role.
-- ============================================================================

create or replace function public.purge_old_activity(p_days integer default 180)
returns integer
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_days    integer := greatest(coalesce(p_days, 180), 0);
  v_deleted integer := 0;
begin
  delete from public.activity_events
  where at < now() - make_interval(days => v_days);

  get diagnostics v_deleted = ROW_COUNT;

  delete from public.login_events
  where logged_at < now() - make_interval(days => v_days);

  return v_deleted;
end;
$$;
revoke all on function public.purge_old_activity(integer) from public, anon, authenticated;
grant execute on function public.purge_old_activity(integer) to service_role;
comment on function public.purge_old_activity(integer) is 'Service-role only: deletes activity_events and login_events older than p_days (default 180); returns the deleted activity row count. Schedule with pg_cron if available.';

-- ============================================================================
-- portal_stats() — CREATE OR REPLACE of the migration-103 function.
-- Staff only: raises 42501 when the caller is not owner/council.
-- Output is the migration-103 object with three additions and a longer
-- recent-logins list:
--   * alerts_open: number of severity-2 entries from abuse_flags(24)
--     (same logic as the Alerts tab, so the badge and the tab agree;
--     owner subjects are already excluded for a council caller),
--   * client_errors_24h: count of client_error events in the last 24 h
--     (owner subjects excluded for a non-owner caller, by role column,
--     user_roles membership, or subject email),
--   * devices_total: count(distinct device_id) in user_devices,
--     excluding owner devices (and blank device ids) for a non-owner
--     caller,
--   * recent_logins: limit raised 10 -> 20, same owner-hiding rule as
--     103 (plus an explicit owner-membership check so a mis-recorded
--     role cannot leak an owner sign-in to council), and each entry
--     gains user_id and device — an object with the DeviceInfo keys
--     (device_id, ip, country, city, browser, os, device_type,
--     user_agent, screen, language, timezone) built from the
--     login_events device columns, or JSON null when every device
--     column is null (pre-v3 rows).
-- All other counts keep their exact migration-103 semantics.
-- ============================================================================

create or replace function public.portal_stats()
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_result      jsonb;
  v_alerts_open bigint := 0;
begin
  if not public.is_staff() then
    raise exception 'portal_stats: staff access required' using errcode = '42501';
  end if;

  select count(*)
  into v_alerts_open
  from jsonb_array_elements(public.abuse_flags(24)) as flagged
  where coalesce((flagged->>'severity')::integer, 0) = 2;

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
    'alerts_open', v_alerts_open,
    'client_errors_24h', (
      select count(*)
      from public.activity_events ae
      where ae.event = 'client_error'
        and ae.at >= now() - interval '24 hours'
        and (
          public.is_owner()
          or (
            coalesce(ae.role, '') <> 'owner'
            and not exists (
              select 1 from public.user_roles ur
              where ur.user_id = ae.user_id and ur.role = 'owner'
            )
            and (
              ae.email is null
              or not exists (
                select 1
                from auth.users au_owner
                join public.user_roles ur_owner
                  on ur_owner.user_id = au_owner.id and ur_owner.role = 'owner'
                where lower(au_owner.email) = lower(ae.email)
              )
            )
          )
        )
    ),
    'devices_total', (
      select count(distinct ud.device_id)
      from public.user_devices ud
      where ud.device_id is not null
        and btrim(ud.device_id) <> ''
        and (
          public.is_owner()
          or not exists (
            select 1 from public.user_roles ur
            where ur.user_id = ud.user_id and ur.role = 'owner'
          )
        )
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
            'user_id', le.user_id,
            'device', case
              when le.device_id is null
               and le.ip is null
               and le.country is null
               and le.city is null
               and le.browser is null
               and le.os is null
               and le.device_type is null
               and le.user_agent is null
               and le.screen is null
               and le.language is null
               and le.timezone is null
                then cast(null as jsonb)
              else jsonb_build_object(
                'device_id', le.device_id,
                'ip', le.ip,
                'country', le.country,
                'city', le.city,
                'browser', le.browser,
                'os', le.os,
                'device_type', le.device_type,
                'user_agent', le.user_agent,
                'screen', le.screen,
                'language', le.language,
                'timezone', le.timezone
              )
            end,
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
        -- The owner is hidden: only the owner sees owner sign-ins in
        -- the list (migration-103 rule, plus the ownership check).
        where public.is_owner()
           or (
             coalesce(le.role, ur.role, '') <> 'owner'
             and not exists (
               select 1 from public.user_roles ur2
               where ur2.user_id = le.user_id and ur2.role = 'owner'
             )
           )
        order by le.logged_at desc, le.id desc
        limit 20
      ) as recent
    ), '[]'::jsonb)
  ) into v_result;

  return v_result;
end;
$$;
revoke all on function public.portal_stats() from public, anon, authenticated;
grant execute on function public.portal_stats() to authenticated;
comment on function public.portal_stats() is 'Staff only (raises 42501 otherwise): council overview JSON aggregates (migration 103 shape plus alerts_open, client_errors_24h, devices_total) and the 20 most recent logins with user_id and device; owner sign-ins hidden from council callers.';
