-- Inbox check that scales: runs claim mailboxes from here, stalest first, instead of one run reading them all in a row.
alter table public.email_accounts add column if not exists sync_lease_until timestamptz;

create or replace function public.claim_email_accounts(
  p_limit int default 1, p_owner uuid default null, p_account uuid default null,
  p_fresh_seconds int default 90, p_lease_seconds int default 60)
returns setof public.email_accounts language sql security definer set search_path = public as $$
  with pick as materialized (
    select a.id from email_accounts a
    where a.sync_enabled
      and (p_owner is null or a.owner_id = p_owner)
      and (p_account is null or a.id = p_account)
      and (a.sync_lease_until is null or a.sync_lease_until < now())
      and (a.last_synced_at is null or a.last_synced_at < now() - make_interval(secs => p_fresh_seconds))
    order by a.last_synced_at nulls first
    limit p_limit for update skip locked)
  update email_accounts e set sync_lease_until = now() + make_interval(secs => p_lease_seconds)
  from pick where e.id = pick.id
  returning e.*;
$$;
revoke all on function public.claim_email_accounts(int, uuid, uuid, int, int) from public, anon, authenticated;
grant execute on function public.claim_email_accounts(int, uuid, uuid, int, int) to service_role;

-- Every minute: one run per 40 mailboxes that are due (each run reads 5 at a time), at most 8. The call itself (URL and
-- secret) is taken from the existing job, so the secret never lands in the repo.
do $$
declare v_cmd text;
begin
  select command into v_cmd from cron.job where jobname = 'email-sync-poll';
  if v_cmd is null or v_cmd ilike '%generate_series%' then return; end if;
  v_cmd := regexp_replace(v_cmd, ';\s*$', '') || $q$
  from generate_series(1, least(8, (select ceil(count(*) / 40.0)::int from public.email_accounts
    where sync_enabled and (last_synced_at is null or last_synced_at < now() - interval '90 seconds'))));$q$;
  perform cron.schedule('email-sync-poll', '* * * * *', v_cmd);
end $$;
