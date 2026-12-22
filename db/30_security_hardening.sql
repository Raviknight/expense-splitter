-- ============================================================
-- 30 — Security hardening (audit of 2026-12-22, findings A, B, C, E, G)
-- Run this ONCE in the Supabase SQL Editor, BEFORE pushing the matching
-- Edge Function changes (scan-receipt now calls claim_scan(), defined below;
-- deploy-functions.yml redeploys automatically on push to main).
--
-- What it closes, in plain language:
--   A. A person could create a friend connection that was ALREADY "accepted",
--      skipping the other person's consent. Now a new request must be
--      'pending', and only the receiver can change it — and only its status.
--   B. A person could edit ANY column of their own profile, including
--      is_premium (free premium) and email (pretend to be someone else).
--      Now only the everyday columns are editable, and email always mirrors
--      the address Supabase Auth actually verified.
--   C. Helper functions could be called by someone who isn't signed in at
--      all (e.g. checking which email addresses have accounts). Now only
--      signed-in users can call them.
--   E. Many scans sent at the same instant were counted as one. claim_scan()
--      counts and checks in ONE locked step, so parallel requests queue up.
--   G. An invite could carry a ghost member from someone else's group and
--      quietly join that group. Now the inviter must own the group, and
--      invites expire after 14 days.
--
-- Safe to re-run: every step drops/replaces what it creates.
-- Expected result: "Success. No rows returned".
-- ============================================================


-- ------------------------------------------------------------
-- A. CONNECTIONS — no self-accepted requests
-- ------------------------------------------------------------
drop policy if exists "send connection" on connections;
create policy "send connection" on connections
  for insert with check (
    requester = auth.uid()
    and addressee <> auth.uid()
    and status = 'pending'
  );

drop policy if exists "respond to connection" on connections;
create policy "respond to connection" on connections
  for update
  using      (addressee = auth.uid() and status = 'pending')
  with check (addressee = auth.uid() and status in ('accepted', 'declined'));

-- Even with the policy above, an UPDATE could rewrite `requester` (pointing an
-- accepted connection at a different person). Column privileges stop that:
-- the app only ever sends { status }.
revoke update on connections from anon, authenticated;
grant  update (status) on connections to authenticated;


-- ------------------------------------------------------------
-- B. PROFILES — only everyday columns are user-editable
-- ------------------------------------------------------------
-- Rows are created by the signup trigger (handle_new_user, security definer)
-- and by accept_invite's safety net, never by the app directly.
revoke insert, update on profiles from anon, authenticated;

-- Grant UPDATE on just the columns the app edits. Built from the columns that
-- actually exist, so a project that skipped an optional script (e.g. db/13)
-- doesn't fail here on an unknown column.
do $$
declare
  cols text;
begin
  select string_agg(quote_ident(column_name), ', ')
    into cols
    from information_schema.columns
   where table_schema = 'public'
     and table_name   = 'profiles'
     and column_name in ('display_name', 'preferred_currency', 'avatar_url',
                         'pinned_groups', 'notify_daily', 'notify_monthly');
  execute format('grant update (%s) on public.profiles to authenticated', cols);
end $$;
-- NOT granted, deliberately: id, email, is_premium, premium_source,
-- premium_until, last_daily_digest_at, last_monthly_digest_at, created_at.
-- Those are written only by the service role (Edge Functions) or triggers.

drop policy if exists "update own profile" on profiles;
create policy "update own profile" on profiles
  for update using (id = auth.uid()) with check (id = auth.uid());

-- Keep profiles.email equal to the verified auth address, forever.
create or replace function sync_profile_email()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.profiles set email = new.email where id = new.id;
  return new;
end;
$$;

drop trigger if exists on_auth_user_email_changed on auth.users;
create trigger on_auth_user_email_changed
  after update of email on auth.users
  for each row
  when (old.email is distinct from new.email)
  execute function sync_profile_email();

-- One-time repair: undo any profile email that drifted from (or was edited
-- away from) the real auth address before this script ran.
update profiles p
   set email = u.email
  from auth.users u
 where u.id = p.id
   and p.email is distinct from u.email;


-- ------------------------------------------------------------
-- C. FUNCTIONS — signed-in users only
-- ------------------------------------------------------------
-- Postgres grants EXECUTE to PUBLIC by default and Supabase also grants it to
-- `anon`, so "grant ... to authenticated" alone never kept anonymous callers out.
revoke execute on function find_profile_by_email(text) from public, anon;
revoke execute on function accept_invite(text)          from public, anon;
revoke execute on function is_member_of(uuid)           from public, anon;
revoke execute on function public.shares_group_with(uuid) from public, anon;
revoke execute on function sync_profile_email()         from public, anon, authenticated;
grant  execute on function find_profile_by_email(text)  to authenticated;
grant  execute on function accept_invite(text)          to authenticated;
grant  execute on function is_member_of(uuid)           to authenticated;
grant  execute on function public.shares_group_with(uuid) to authenticated;


-- ------------------------------------------------------------
-- G. INVITES — inviter must own the group; invites expire
-- ------------------------------------------------------------
alter table invites
  add column if not exists expires_at timestamptz not null
  default (now() + interval '14 days');

drop policy if exists "inviter inserts invite" on invites;
create policy "inviter inserts invite" on invites
  for insert with check (
    inviter = auth.uid()
    and status = 'pending'
    -- A group, if named, must be one the inviter owns.
    and (group_id is null or exists (
          select 1 from groups g
           where g.id = invites.group_id and g.owner_id = auth.uid()))
    -- A ghost, if named, must be a still-unlinked ghost IN that group.
    and (ghost_member_id is null or exists (
          select 1 from group_members gm
           where gm.id = invites.ghost_member_id
             and gm.group_id = invites.group_id
             and gm.user_id is null))
  );

create or replace function accept_invite(invite_token text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  inv        invites;
  me         uuid := auth.uid();
  my_email   text;
  inviter_nm text;
  group_nm   text;
begin
  if me is null then
    return jsonb_build_object('ok', false, 'error', 'not signed in');
  end if;

  -- FOR UPDATE: two tabs accepting the same token at once can't both succeed.
  select * into inv from invites
   where token = invite_token and status = 'pending'
   limit 1
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'This invite is invalid or already used.');
  end if;

  if inv.expires_at < now() then
    return jsonb_build_object('ok', false, 'error',
      'This invite has expired. Ask them to send a new one.');
  end if;

  if inv.inviter = me then
    update invites set status = 'accepted' where id = inv.id;
    return jsonb_build_object('ok', false, 'error', 'own invite');
  end if;

  -- The signed-in user's email must match the address the invite was sent to.
  select email into my_email from auth.users where id = me;
  if lower(coalesce(my_email, '')) <> lower(inv.email) then
    return jsonb_build_object('ok', false, 'error',
      'This invite was sent to a different email address.');
  end if;

  insert into profiles (id, display_name, email)
    values (me, coalesce(nullif(split_part(my_email, '@', 1), ''), 'User'), my_email)
    on conflict (id) do nothing;

  -- 1) Accepted connection between inviter and the new user.
  insert into connections (requester, addressee, status)
    values (inv.inviter, me, 'accepted')
    on conflict (requester, addressee) do update set status = 'accepted';

  -- 2) Link the ghost — re-checked here, not only at insert time: the ghost
  --    must still be unlinked, in the invite's group, and that group must
  --    still belong to the inviter (ownership can't have moved since).
  if inv.ghost_member_id is not null then
    update group_members gm
       set user_id = me, ghost_name = null
     where gm.id = inv.ghost_member_id
       and gm.user_id is null
       and gm.group_id = inv.group_id
       and exists (select 1 from groups g
                    where g.id = gm.group_id and g.owner_id = inv.inviter);
  end if;

  -- 3) Mark the invite used.
  update invites set status = 'accepted' where id = inv.id;

  select display_name into inviter_nm from profiles where id = inv.inviter;
  select name         into group_nm   from groups   where id = inv.group_id;

  return jsonb_build_object('ok', true, 'inviter', inviter_nm, 'group', group_nm);
end;
$$;

revoke execute on function accept_invite(text) from public, anon;
grant  execute on function accept_invite(text) to authenticated;


-- ------------------------------------------------------------
-- E. SCANS — count and check in one atomic step
-- ------------------------------------------------------------
-- Called ONLY by the scan-receipt Edge Function (service role), BEFORE the
-- paid AI call. The row lock (FOR UPDATE) makes concurrent requests for the
-- same user wait in line, so 50 parallel scans are counted as 50, not 1.
--
-- Returns jsonb:
--   { ok:true,  used, limit, is_premium }                    → go ahead
--   { ok:false, code:'scan_rate_limited', retry_after }      → burst cap hit
--   { ok:false, code:'scan_quota_exceeded', used, limit, is_premium }
create or replace function claim_scan(
  p_user          uuid,
  p_free_limit    int,
  p_premium_limit int,
  p_enforce       boolean,
  p_burst_max     int,
  p_burst_window  int      -- seconds
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  period   date := date_trunc('month', now() at time zone 'utc')::date;
  su       scan_usage;
  premium  boolean;
  used_now int;
  burst    int;
  bstart   timestamptz;
  lim      int;
begin
  insert into scan_usage (user_id, period_start, used)
    values (p_user, period, 0)
    on conflict (user_id) do nothing;

  select * into su from scan_usage where user_id = p_user for update;

  select coalesce(is_premium, false) into premium from profiles where id = p_user;
  premium := coalesce(premium, false);

  -- Lazy roll-forward: a new month starts at zero, an expired burst window too.
  used_now := case when su.period_start < period then 0 else su.used end;
  if su.burst_start is not null
     and su.burst_start > now() - make_interval(secs => p_burst_window) then
    burst  := su.burst_count;
    bstart := su.burst_start;
  else
    burst  := 0;
    bstart := now();
  end if;

  lim := (case when premium then p_premium_limit else p_free_limit end)
         + coalesce(su.bonus_scans, 0);

  -- Burst cap: always on (a runaway loop spends money immediately).
  if burst >= p_burst_max then
    return jsonb_build_object(
      'ok', false, 'code', 'scan_rate_limited',
      'retry_after', greatest(1, ceil(extract(epoch from
                       (bstart + make_interval(secs => p_burst_window)) - now()))::int));
  end if;

  if p_enforce and used_now >= lim then
    return jsonb_build_object(
      'ok', false, 'code', 'scan_quota_exceeded',
      'used', used_now, 'limit', lim, 'is_premium', premium);
  end if;

  update scan_usage
     set period_start = period,
         used         = used_now + 1,
         burst_start  = bstart,
         burst_count  = burst + 1,
         updated_at   = now()
   where user_id = p_user;

  return jsonb_build_object('ok', true, 'used', used_now + 1, 'limit', lim, 'is_premium', premium);
end;
$$;

-- Give back the MONTHLY credit when a scan fails (provider outage, unreadable
-- file) — the user got nothing for it. The burst count is deliberately NOT
-- refunded: a script hammering failures should still be slowed down.
create or replace function refund_scan(p_user uuid)
returns void
language sql
security definer
set search_path = public
as $$
  update scan_usage
     set used = greatest(used - 1, 0), updated_at = now()
   where user_id = p_user;
$$;

revoke execute on function claim_scan(uuid, int, int, boolean, int, int) from public, anon, authenticated;
revoke execute on function refund_scan(uuid)                             from public, anon, authenticated;
grant  execute on function claim_scan(uuid, int, int, boolean, int, int) to service_role;
grant  execute on function refund_scan(uuid)                             to service_role;


-- ------------------------------------------------------------
-- VERIFY (optional — run on its own after the script)
-- ------------------------------------------------------------
-- 1) Column grants on profiles: should list ONLY the everyday columns.
--    select column_name from information_schema.column_privileges
--     where table_name = 'profiles' and grantee = 'authenticated'
--       and privilege_type = 'UPDATE';
--
-- 2) Anonymous callers are refused (expect false for anon):
--    select has_function_privilege('anon', 'find_profile_by_email(text)', 'execute');
--
-- 3) Policies on connections / invites:
--    select tablename, policyname, cmd, qual, with_check from pg_policies
--     where tablename in ('connections', 'invites', 'profiles');
