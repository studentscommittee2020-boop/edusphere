-- EduSphere student exam portal -- v4 abuse controls (migration 107)
-- ============================================================================
-- Additive migration. Run after 100_student_portal.sql through
-- 106_library_scale.sql on a fresh database, and safe to re-run on a
-- database that already has this migration: columns/indexes/tables use
-- IF NOT EXISTS, the one new CHECK is added only when absent, functions
-- and the access_codes_public view use CREATE OR REPLACE, policies are
-- dropped before recreation, and every GRANT/REVOKE is repeated so a
-- re-run converges on exactly the privileges below.
--
-- What v4 adds at the database layer:
--   * Personal (per-student) access codes alongside the legacy shared
--     bcrypt codes. access_codes gains max_students / bound_email /
--     code_lookup; code_hash becomes nullable and a CHECK requires a
--     hash xor lookup (at least one). The edge function stores personal
--     codes ONLY as code_lookup = hex(HMAC_SHA256(pepper, upper(trim(code))))
--     so login never bcrypt-scans ~2,000 codes: the new
--     verify_access_code_lookup() is an indexed equality, and the legacy
--     verify_access_code() now scans ONLY rows with code_lookup IS NULL.
--     code_lookup is never granted to authenticated (see section 1).
--   * access_codes_public (migration 100 definition, security_invoker)
--     extended in place: original five columns first (CREATE OR REPLACE
--     VIEW can only append), then max_students, bound_email and the
--     computed students_used. The view keeps its migration-100 grant
--     (SELECT to authenticated) and stays readable only by staff because
--     the underlying access_codes RLS staff policy still applies through
--     the security-invoker view; code_hash/code_lookup stay invisible.
--   * code_allows_student() -- bound-email / capacity gate for a code_id.
--   * Soft device allowance: device_policy() (distinct devices in the
--     last 30 days; a known device is never warned/blocked) and
--     reset_user_devices() for council resets.
--   * Per-view serials: document_views.view_code (unique when present)
--     and new_view_code() (unbiased 8-char code, alphabet below).
--   * Terms acceptance: terms_acceptances + current_terms_version()
--     ('v1', immutable) + terms_status() / accept_terms() for the signed-in
--     student + student_terms_accepted() for the edge functions.
--   * Delivery grants: single-use, user+document(+device)-bound,
--     expiring rows consumed by ONE atomic UPDATE in
--     consume_delivery_grant(), plus recent_distinct_docs() for the
--     velocity throttle and purge_delivery_grants().
--   * abuse_flags() is replaced with the migration-104 definition,
--     extended only so v4 violation events (event='violation' with
--     detail->>'kind' in ('device_limit','velocity')) count towards the
--     existing 'violations' flag -- no new flag kind is created.
--     portal_stats() is deliberately NOT replaced (contract v4.2): its
--     alerts_open already derives from abuse_flags(24), so it picks up
--     the extension at runtime with its migration-104 shape unchanged.
--
-- Every function below is SECURITY DEFINER with
-- set search_path = public, extensions, revokes EXECUTE from PUBLIC,
-- anon and authenticated, then grants deliberately: service_role only
-- for the edge-function helpers, authenticated (+ service_role) for the
-- signed-in-student RPCs. No policy uses a true-only predicate.
-- ============================================================================

-- ============================================================================
-- 1. access_codes: per-student codes (max_students / bound_email / lookup)
-- ----------------------------------------------------------------------------
-- max_students NULL means the legacy unbounded shared/group code; a
-- positive value caps how many distinct student rows may bind to the
-- code. bound_email optionally pre-binds the code to one student's
-- email (compared case-insensitively in code_allows_student()).
-- code_lookup holds the keyed HMAC hex of a personal code; it is a
-- lookup key, not a credential an authenticated client may ever read.
-- ============================================================================

alter table public.access_codes
  add column if not exists max_students integer check (max_students is null or max_students >= 1),
  add column if not exists bound_email  text,
  add column if not exists code_lookup  text;

alter table public.access_codes
  alter column code_hash drop not null;

create unique index if not exists uq_access_codes_lookup
  on public.access_codes (code_lookup)
  where code_lookup is not null;

-- Every row must be verifiable one way or the other: a legacy bcrypt
-- hash, or a personal-code lookup. Existing rows all carry a hash, so
-- the validated CHECK passes on a fresh database; on re-run the DO
-- block sees the constraint and skips.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'access_codes_code_hash_or_lookup'
      and conrelid = 'public.access_codes'::regclass
  ) then
    alter table public.access_codes
      add constraint access_codes_code_hash_or_lookup
      check (code_hash is not null or code_lookup is not null);
  end if;
end
$$;

comment on column public.access_codes.max_students is 'Null = shared/group code with unlimited students; otherwise the maximum number of student rows that may bind to this code.';
comment on column public.access_codes.bound_email is 'Optional pre-bound student email (compared case-insensitively); null = any email may use the code subject to max_students.';
comment on column public.access_codes.code_lookup is 'HMAC-SHA256 lookup key for personal codes (hex, peppered, computed by the edge function). Never granted to authenticated.';
comment on column public.access_codes.code_hash is 'Legacy/shared-code bcrypt hash. Null for personal codes, which are stored only as code_lookup.';

-- Column privileges: authenticated staff may read the two client-safe
-- new columns through the security-invoker view below (the staff RLS
-- policies still decide which rows are visible). code_lookup gets no
-- grant to clients at any level -- the service role, which holds a
-- table-level grant from migration 100, is the only writer/reader.
revoke select (code_lookup) on public.access_codes from public, anon, authenticated;
revoke insert (code_lookup) on public.access_codes from public, anon, authenticated;
revoke update (code_lookup) on public.access_codes from public, anon, authenticated;
grant select (max_students, bound_email) on public.access_codes to authenticated;

-- access_codes_public: CREATE OR REPLACE of the migration-100 view.
-- Column order keeps the original five columns first and appends the
-- v4 columns, which is the only in-place replacement Postgres allows.
-- students_used counts the student rows bound to each code; with
-- security_invoker = true a staff caller sees the true count through
-- the students staff-select policy, and a student caller sees no rows
-- at all through the access_codes staff-select policy.
create or replace view public.access_codes_public
with (security_invoker = true) as
select
  ac.id,
  ac.label,
  ac.active,
  ac.expires_at,
  ac.created_at,
  ac.max_students,
  ac.bound_email,
  (select count(*)::bigint
     from public.students s
     where s.access_code_id = ac.id) as students_used
from public.access_codes ac;

revoke all on public.access_codes_public from public, anon, authenticated;
grant select on public.access_codes_public to authenticated;
grant select, insert, update, delete on public.access_codes_public to service_role;
comment on view public.access_codes_public is 'Client-safe access-code listing: no code_hash, no code_lookup, no created_by; plus max_students, bound_email and students_used. Staff-readable via the underlying RLS.';

-- ============================================================================
-- 2. Code verification: fast personal lookup + legacy bcrypt scan
-- ----------------------------------------------------------------------------
-- The edge function computes hex(HMAC_SHA256(ACCESS_CODE_PEPPER,
-- upper(trim(code)))) and calls verify_access_code_lookup(). A hit
-- there ends the search; only a miss falls back to the legacy bcrypt
-- scan, which is now restricted to rows that actually have a hash
-- (code_lookup IS NULL) so personal codes are never bcrypt-compared
-- one by one at login.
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
      and ac.code_lookup is null
      and ac.code_hash is not null
    order by ac.created_at desc
  loop
    begin
      if v_row.code_hash = extensions.crypt(p_code, v_row.code_hash) then
        return v_row.id;
      end if;
    exception when others then
      -- Malformed legacy hash (not a replayable bcrypt salt): skip this
      -- row. The format CHECK in migration 102 prevents new ones.
      null;
    end;
  end loop;

  return null;
end;
$$;
revoke all on function public.verify_access_code(text) from public, anon, authenticated;
grant execute on function public.verify_access_code(text) to service_role;
comment on function public.verify_access_code(text) is 'Service-role only: id of the active unexpired legacy (bcrypt, code_lookup IS NULL) access code matching p_code, else null. Rows with malformed hashes are skipped.';

create or replace function public.verify_access_code_lookup(p_lookup text)
returns uuid
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
begin
  if p_lookup is null or btrim(p_lookup) = '' then
    return null;
  end if;

  select ac.id
  into v_id
  from public.access_codes ac
  where ac.active = true
    and (ac.expires_at is null or ac.expires_at > now())
    and ac.code_lookup is not null
    and lower(btrim(ac.code_lookup)) = lower(btrim(p_lookup))
  limit 1;

  return v_id;
end;
$$;
revoke all on function public.verify_access_code_lookup(text) from public, anon, authenticated;
grant execute on function public.verify_access_code_lookup(text) to service_role;
comment on function public.verify_access_code_lookup(text) is 'Service-role only: id of the active unexpired personal code with this HMAC lookup key (case-insensitive), else null.';

-- Capacity / binding gate applied by student-login after a code_id has
-- been verified, before any user is created or a session minted:
--   * unknown code id                       -> false
--   * bound_email set and != p_email        -> false (case-insensitive,
--     trimmed; a missing p_email can never satisfy a bound code)
--   * max_students IS NULL (group code)     -> true
--   * p_user_id already bound to this code  -> true (returning student)
--   * otherwise                             -> count(bound) < max_students
-- The count check is a point-in-time read (the checking RPC and the
-- subsequent students upsert are separate transactions in the edge
-- function), so two brand-new students racing the same personal code
-- in the same instant could both pass; see docs/audit/n01_sql.md.
create or replace function public.code_allows_student(p_code_id uuid, p_user_id uuid, p_email text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_bound_email  text;
  v_max_students integer;
  v_count        bigint;
begin
  if p_code_id is null then
    return false;
  end if;

  select ac.bound_email, ac.max_students
  into v_bound_email, v_max_students
  from public.access_codes ac
  where ac.id = p_code_id;

  if not found then
    return false;
  end if;

  if v_bound_email is not null and btrim(v_bound_email) <> '' then
    if p_email is null
       or btrim(p_email) = ''
       or lower(btrim(p_email)) <> lower(btrim(v_bound_email)) then
      return false;
    end if;
  end if;

  if v_max_students is null then
    return true;
  end if;

  if p_user_id is not null and exists (
    select 1
    from public.students s
    where s.user_id = p_user_id
      and s.access_code_id = p_code_id
  ) then
    return true;
  end if;

  select count(*)
  into v_count
  from public.students s
  where s.access_code_id = p_code_id;

  return v_count < v_max_students;
end;
$$;
revoke all on function public.code_allows_student(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.code_allows_student(uuid, uuid, text) to service_role;
comment on function public.code_allows_student(uuid, uuid, text) is 'Service-role only: false when bound_email mismatches, true for group codes (max_students null) and already-bound students, else true while bound students < max_students.';

-- ============================================================================
-- 3. Soft device allowance: device_policy() + reset_user_devices()
-- ----------------------------------------------------------------------------
-- devices   = distinct device_ids in user_devices for the user with
--             last_seen inside the rolling 30-day window.
-- is_new    = the presented device is not among that recent set (a
--             device last seen over 30 days ago counts as new again).
-- projected = devices + (is_new ? 1 : 0).
-- level     = 'block' when is_new and projected >= 6,
--             'warn'  when is_new and projected in (4, 5),
--             'ok'    otherwise -- in particular a KNOWN device is
--             never warned or blocked, and a null/empty device id is
--             always 'ok' (projected then equals the recent count,
--             is_new is false).
-- ============================================================================

create or replace function public.device_policy(p_user_id uuid, p_device_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_device_id text := nullif(btrim(coalesce(p_device_id, '')), '');
  v_devices   integer := 0;
  v_is_new    boolean := false;
  v_projected integer := 0;
  v_level     text := 'ok';
begin
  select count(distinct ud.device_id)::integer
  into v_devices
  from public.user_devices ud
  where ud.user_id = p_user_id
    and ud.device_id is not null
    and btrim(ud.device_id) <> ''
    and ud.last_seen > now() - interval '30 days';

  if v_device_id is not null then
    v_is_new := not exists (
      select 1
      from public.user_devices ud
      where ud.user_id = p_user_id
        and ud.device_id = v_device_id
        and ud.last_seen > now() - interval '30 days'
    );
    v_projected := v_devices + (case when v_is_new then 1 else 0 end);
    v_level := case
      when v_is_new and v_projected >= 6 then 'block'
      when v_is_new and v_projected in (4, 5) then 'warn'
      else 'ok'
    end;
  else
    v_projected := v_devices;
    v_level := 'ok';
  end if;

  return jsonb_build_object(
    'level', v_level,
    'devices', v_projected,
    'is_new', v_is_new
  );
end;
$$;
revoke all on function public.device_policy(uuid, text) from public, anon, authenticated;
grant execute on function public.device_policy(uuid, text) to service_role;
comment on function public.device_policy(uuid, text) is 'Service-role only: {"level","devices","is_new"} for the rolling 30-day device allowance (ok <=3, warn 4-5 new device, block 6+ new device; known/null device is always ok).';

create or replace function public.reset_user_devices(p_user_id uuid)
returns integer
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_deleted integer := 0;
begin
  if p_user_id is null then
    return 0;
  end if;

  delete from public.user_devices ud
  where ud.user_id = p_user_id;

  get diagnostics v_deleted = ROW_COUNT;
  return v_deleted;
end;
$$;
revoke all on function public.reset_user_devices(uuid) from public, anon, authenticated;
grant execute on function public.reset_user_devices(uuid) to service_role;
comment on function public.reset_user_devices(uuid) is 'Service-role only: deletes all user_devices rows for the user and returns how many were deleted.';

-- ============================================================================
-- 4. Per-view serials: document_views.view_code + new_view_code()
-- ----------------------------------------------------------------------------
-- Alphabet (31 symbols, no confusables): ABCDEFGHJKMNPQRSTUVWXYZ23456789
-- new_view_code() draws bytes from pgcrypto and rejects bytes >= 248
-- (31*8, the largest multiple of 31 below 256) so every symbol is
-- equiprobable. Uniqueness is enforced by the partial unique index;
-- the caller (get-document) retries on collision.
-- ============================================================================

alter table public.document_views
  add column if not exists view_code text;

create unique index if not exists uq_document_views_view_code
  on public.document_views (view_code)
  where view_code is not null;

comment on column public.document_views.view_code is 'Per-view serial stamped into the delivered PDF (footer, Keywords, PortalViewCode) and returned as X-View-Code; unique when present.';

create or replace function public.new_view_code()
returns text
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_alphabet constant text := 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  v_bytes bytea;
  v_code  text := '';
  v_byte  integer;
begin
  while length(v_code) < 8 loop
    v_bytes := extensions.gen_random_bytes(8);
    for i in 1..8 loop
      exit when length(v_code) >= 8;
      v_byte := get_byte(v_bytes, i - 1);
      if v_byte < 248 then
        v_code := v_code || substr(v_alphabet, (v_byte % length(v_alphabet)) + 1, 1);
      end if;
    end loop;
  end loop;

  return v_code;
end;
$$;
revoke all on function public.new_view_code() from public, anon, authenticated;
grant execute on function public.new_view_code() to service_role;
comment on function public.new_view_code() is 'Service-role only: random unbiased 8-character view code from ABCDEFGHJKMNPQRSTUVWXYZ23456789. Caller retries on unique-index collision.';

-- ============================================================================
-- 5. Terms acceptance
-- ----------------------------------------------------------------------------
-- One row per (user, version). Students accept via accept_terms()
-- (authenticated RPC, active-student gated, IP taken from the
-- cf-connecting-ip request header when PostgREST supplies it);
-- get-document checks student_terms_accepted() server-side. Staff
-- select is owner-hidden exactly like the migration-104 tables: the
-- is_owner_id() SECURITY DEFINER helper avoids filtering the
-- user_roles lookup through the caller's own RLS policies. No client
-- write grant or write policy exists.
-- ============================================================================

create table if not exists public.terms_acceptances (
  user_id     uuid not null references auth.users (id) on delete cascade,
  version     text not null,
  accepted_at timestamptz not null default now(),
  ip          text,
  device_id   text,
  primary key (user_id, version)
);

comment on table public.terms_acceptances is 'Terms-version acceptances per user, written only by accept_terms(); staff read with owner rows hidden from council.';

alter table public.terms_acceptances enable row level security;

revoke all on table public.terms_acceptances from public, anon, authenticated;
grant select on table public.terms_acceptances to authenticated;
grant all on table public.terms_acceptances to service_role;

drop policy if exists "terms_acceptances_staff_select" on public.terms_acceptances;
create policy "terms_acceptances_staff_select" on public.terms_acceptances
  for select to authenticated
  using (
    (select public.is_staff())
    and (
      (select public.is_owner())
      or not (select public.is_owner_id(public.terms_acceptances.user_id))
    )
  );

create or replace function public.current_terms_version()
returns text
language sql
immutable
security definer
set search_path = public, extensions
as $$
  select 'v1'::text;
$$;
revoke all on function public.current_terms_version() from public, anon, authenticated;
grant execute on function public.current_terms_version() to authenticated, service_role;
comment on function public.current_terms_version() is 'The current terms version string (''v1''). Bump the returned value to force re-acceptance.';

create or replace function public.terms_status()
returns jsonb
language sql
stable
security definer
set search_path = public, extensions
as $$
  select jsonb_build_object(
    'version', public.current_terms_version(),
    'accepted', auth.uid() is not null and exists (
      select 1
      from public.terms_acceptances ta
      where ta.user_id = auth.uid()
        and ta.version = public.current_terms_version()
    )
  );
$$;
revoke all on function public.terms_status() from public, anon, authenticated;
grant execute on function public.terms_status() to authenticated, service_role;
comment on function public.terms_status() is 'For the signed-in caller: {"version": current, "accepted": bool} for auth.uid().';

create or replace function public.accept_terms(p_version text, p_device text default null)
returns void
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_ip     text;
  v_device text;
begin
  if p_version is distinct from public.current_terms_version() then
    raise exception 'accept_terms: invalid terms version' using errcode = '22023';
  end if;

  if not public.is_active_student() then
    raise exception 'accept_terms: active student required' using errcode = '42501';
  end if;

  -- The connecting IP is best-effort telemetry: a missing or malformed
  -- request.headers setting must never fail the acceptance itself.
  begin
    v_ip := current_setting('request.headers', true)::jsonb ->> 'cf-connecting-ip';
  exception when others then
    v_ip := null;
  end;

  v_ip := left(nullif(btrim(coalesce(v_ip, '')), ''), 500);
  v_device := left(nullif(btrim(coalesce(p_device, '')), ''), 500);

  insert into public.terms_acceptances (user_id, version, ip, device_id)
  values (auth.uid(), public.current_terms_version(), v_ip, v_device)
  on conflict (user_id, version) do nothing;
end;
$$;
revoke all on function public.accept_terms(text, text) from public, anon, authenticated;
grant execute on function public.accept_terms(text, text) to authenticated, service_role;
comment on function public.accept_terms(text, text) is 'Signed-in active student only: records acceptance of the current terms version (idempotent), storing cf-connecting-ip when available.';

create or replace function public.student_terms_accepted(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, extensions
as $$
  select exists (
    select 1
    from public.terms_acceptances ta
    where ta.user_id = p_user_id
      and ta.version = public.current_terms_version()
  );
$$;
revoke all on function public.student_terms_accepted(uuid) from public, anon, authenticated;
grant execute on function public.student_terms_accepted(uuid) to service_role;
comment on function public.student_terms_accepted(uuid) is 'Service-role only: true when the user has accepted the current terms version. Used by get-document.';

-- ============================================================================
-- 6. Delivery grants: issue, consume exactly once, velocity, purge
-- ----------------------------------------------------------------------------
-- Two-call document open: get-document issues a short-lived grant
-- after every check, then consumes it. Consumption is ONE atomic
-- UPDATE ... WHERE used_at IS NULL AND expires_at > now() AND
-- user/document/device all match, so under READ COMMITTED a second
-- concurrent consumer re-evaluates the predicate after the first
-- commit, sees used_at set, and updates zero rows -- a grant can
-- never be consumed twice. RLS is enabled with no client policy and
-- no client grant (service role only, like login_attempts in 100).
-- ============================================================================

create table if not exists public.delivery_grants (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references auth.users (id) on delete cascade,
  document_id uuid not null references public.documents (id) on delete cascade,
  device_id   text,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);

comment on table public.delivery_grants is 'Single-use, expiring document-delivery grants minted and consumed only by the service-role get-document function.';

alter table public.delivery_grants enable row level security;

revoke all on table public.delivery_grants from public, anon, authenticated;
grant all on table public.delivery_grants to service_role;

create index if not exists idx_delivery_grants_user_created
  on public.delivery_grants (user_id, created_at desc);

create index if not exists idx_delivery_grants_created_at
  on public.delivery_grants (created_at);

create or replace function public.issue_delivery_grant(p_user uuid, p_doc uuid, p_device text, p_ttl_seconds integer default 60)
returns uuid
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_id     uuid;
  v_device text := left(nullif(btrim(coalesce(p_device, '')), ''), 500);
  v_ttl    integer := coalesce(p_ttl_seconds, 60);
begin
  if p_user is null or p_doc is null then
    raise exception 'issue_delivery_grant: p_user and p_doc are required' using errcode = '22004';
  end if;

  if v_ttl <= 0 then
    v_ttl := 60;
  end if;

  insert into public.delivery_grants (user_id, document_id, device_id, expires_at)
  values (p_user, p_doc, v_device, now() + make_interval(secs => v_ttl))
  returning id into v_id;

  return v_id;
end;
$$;
revoke all on function public.issue_delivery_grant(uuid, uuid, text, integer) from public, anon, authenticated;
grant execute on function public.issue_delivery_grant(uuid, uuid, text, integer) to service_role;
comment on function public.issue_delivery_grant(uuid, uuid, text, integer) is 'Service-role only: mints a delivery grant for (user, document, device) expiring after p_ttl_seconds (default 60); returns the grant id.';

create or replace function public.consume_delivery_grant(p_grant uuid, p_user uuid, p_doc uuid, p_device text)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_id uuid;
begin
  if p_grant is null or p_user is null or p_doc is null then
    return false;
  end if;

  update public.delivery_grants
  set used_at = now()
  where id = p_grant
    and user_id = p_user
    and document_id = p_doc
    and used_at is null
    and expires_at > now()
    and (device_id is null or p_device is null or device_id = p_device)
  returning id into v_id;

  return v_id is not null;
end;
$$;
revoke all on function public.consume_delivery_grant(uuid, uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.consume_delivery_grant(uuid, uuid, uuid, text) to service_role;
comment on function public.consume_delivery_grant(uuid, uuid, uuid, text) is 'Service-role only: atomically consumes a grant exactly once (single UPDATE guarded by used_at IS NULL, expiry, user, document and device); true only for the winning caller.';

create or replace function public.recent_distinct_docs(p_user uuid, p_minutes integer default 10)
returns integer
language plpgsql
stable
security definer
set search_path = public, extensions
as $$
declare
  v_minutes integer := coalesce(p_minutes, 10);
  v_count   integer := 0;
begin
  if p_user is null then
    return 0;
  end if;

  if v_minutes < 0 then
    v_minutes := 0;
  end if;

  select count(distinct dg.document_id)::integer
  into v_count
  from public.delivery_grants dg
  where dg.user_id = p_user
    and dg.created_at > now() - make_interval(mins => v_minutes);

  return v_count;
end;
$$;
revoke all on function public.recent_distinct_docs(uuid, integer) from public, anon, authenticated;
grant execute on function public.recent_distinct_docs(uuid, integer) to service_role;
comment on function public.recent_distinct_docs(uuid, integer) is 'Service-role only: distinct documents granted to the user in the last p_minutes (default 10); feeds the velocity throttle.';

create or replace function public.purge_delivery_grants()
returns integer
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_deleted integer := 0;
begin
  delete from public.delivery_grants dg
  where dg.created_at < now() - interval '1 day';

  get diagnostics v_deleted = ROW_COUNT;
  return v_deleted;
end;
$$;
revoke all on function public.purge_delivery_grants() from public, anon, authenticated;
grant execute on function public.purge_delivery_grants() to service_role;
comment on function public.purge_delivery_grants() is 'Service-role only: deletes delivery grants older than 1 day and returns the deleted count. Schedule with pg_cron if available.';

-- ============================================================================
-- 7. abuse_flags(): migration-104 definition, v4 violations extension
-- ----------------------------------------------------------------------------
-- Copied from migration 104 unchanged except:
--   * base now also carries ae.detail, and
--   * the violations rule explicitly covers the v4 kinds: rows with
--     event = 'violation' and detail->>'kind' in
--     ('device_limit', 'velocity') are logged as ordinary violation
--     events, so keying that rule on the event (not on detail.kind)
--     counts them together with print/copy/screenshot violations under
--     the existing 'violations' kind -- no new flag kind is created.
-- portal_stats() (migration 104) is intentionally not replaced here;
-- its alerts_open is computed from abuse_flags(24) at call time.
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
      ae.event, ae.doc_id, ae.device_id, ae.ip, ae.country, ae.detail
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

    -- violations: violation events per user. This includes the v4
    -- device_limit and velocity violations, which are logged as
    -- event='violation' with detail->>'kind' in ('device_limit',
    -- 'velocity'): because the rule keys on the event and not on
    -- detail.kind, those rows count here exactly like the print /
    -- copy / screenshot violations from the viewer guards, under the
    -- existing 'violations' kind and thresholds -- no new flag kind.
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
comment on function public.abuse_flags(integer) is 'Staff only (raises 42501 otherwise): JSONB array of abuse flags from activity_events in the window (clamped 1..720h), owner subjects hidden from non-owner staff, ordered severity desc then last_at desc. V4 device_limit/velocity violation events count toward the existing violations flag.';
