-- Inboxes whose owner is using the site are checked about every 30 seconds; everyone else's every 5 minutes.
create table if not exists public.user_presence (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  last_active_at timestamptz not null default now());
alter table public.user_presence enable row level security;   -- no policies: only the functions below touch it
revoke all on public.user_presence from anon, authenticated;

-- Called by an open page about once a minute while the person is using it (js/presence.js).
create or replace function public.touch_presence() returns void
language sql security definer set search_path = public as $$
  insert into user_presence (user_id, last_active_at) select p.id, now() from profiles p where p.id = auth.uid()
  on conflict (user_id) do update set last_active_at = now();
$$;
revoke all on function public.touch_presence() from public, anon;
grant execute on function public.touch_presence() to authenticated;

-- Same claim as before plus p_idle_seconds: how long to leave a mailbox alone when its owner isn't on the site.
drop function if exists public.claim_email_accounts(int, uuid, uuid, int, int);
create or replace function public.claim_email_accounts(
  p_limit int default 1, p_owner uuid default null, p_account uuid default null,
  p_fresh_seconds int default 90, p_lease_seconds int default 60, p_idle_seconds int default 0)
returns setof public.email_accounts language sql security definer set search_path = public as $$
  with pick as materialized (
    select a.id from email_accounts a
    left join user_presence u on u.user_id = a.owner_id and u.last_active_at > now() - interval '3 minutes'
    cross join lateral (select make_interval(secs => case when u.user_id is null then greatest(p_fresh_seconds, p_idle_seconds) else p_fresh_seconds end) as wait) w
    where a.sync_enabled
      and (p_owner is null or a.owner_id = p_owner)
      and (p_account is null or a.id = p_account)
      and (a.sync_lease_until is null or a.sync_lease_until < now())
      and (a.last_synced_at is null or a.last_synced_at < now() - w.wait)
    order by a.last_synced_at + w.wait nulls first   -- longest overdue first, so neither group can starve the other
    limit p_limit for update of a skip locked)
  update email_accounts e set sync_lease_until = now() + make_interval(secs => p_lease_seconds)
  from pick where e.id = pick.id
  returning e.*;
$$;
revoke all on function public.claim_email_accounts(int, uuid, uuid, int, int, int) from public, anon, authenticated;
grant execute on function public.claim_email_accounts(int, uuid, uuid, int, int, int) to service_role;

-- How many runs to start now: one per 40 mailboxes that are due, at most 8, none when nothing is due.
create or replace function public.email_sync_runs_due() returns int
language sql stable security definer set search_path = public as $$
  select least(8, ceil(count(*) / 40.0))::int from email_accounts a
  left join user_presence u on u.user_id = a.owner_id and u.last_active_at > now() - interval '3 minutes'
  where a.sync_enabled and (a.sync_lease_until is null or a.sync_lease_until < now())
    and (a.last_synced_at is null or a.last_synced_at < now() - case when u.user_id is null then interval '300 seconds' else interval '25 seconds' end);
$$;
revoke all on function public.email_sync_runs_due() from public, anon, authenticated;

-- Every 30 seconds. The call (URL and secret) is kept from the existing job, so the secret never lands in the repo.
do $$
declare v_cmd text;
begin
  select command into v_cmd from cron.job where jobname = 'email-sync-poll';
  if v_cmd is null or v_cmd ilike '%email_sync_runs_due%' then return; end if;
  v_cmd := regexp_replace(regexp_replace(v_cmd, '\s*from generate_series\(.*$', '', 'is'), ';\s*$', '');
  perform cron.schedule('email-sync-poll', '30 seconds', v_cmd || ' from generate_series(1, public.email_sync_runs_due());');
end $$;
