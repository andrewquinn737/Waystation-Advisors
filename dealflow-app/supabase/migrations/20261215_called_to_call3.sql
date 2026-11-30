-- Last call date on every lead, and sequence setup that never emails a lead we have already phoned.
-- 1. dials.last_called_at = the latest dialed call (calls.started_at, skipped calls excluded) or logged call outcome
--    (call_status_changes.changed_at, email outcomes excluded). Kept current by triggers on both tables.
-- 2. seq_prepare_list: a lead that was already called (has a last call date, or a status other than uncontacted) goes on
--    the call track even when it has an email. Unanswered ones (uncontacted / no_response) start the 3-step call
--    sequence counted from the last call, in business days (seq_start_call3). Anything else (callback, not interested,
--    intro booked, bad number) stays on plain calls with no new tasks. Leads never called keep the existing rules.

alter table public.dials add column if not exists last_called_at timestamptz;

update public.dials d set last_called_at = x.mx
  from (select dial_id, max(t) mx from (
          select dial_id, started_at t from public.calls where dial_id is not null and skip_reason is null and started_at is not null
          union all
          select dial_id, changed_at from public.call_status_changes where dial_id is not null and coalesce(contact_method, '') <> 'email'
        ) u group by dial_id) x
 where x.dial_id = d.id and d.last_called_at is distinct from x.mx;

create index if not exists dials_last_called_at_idx on public.dials (list_id, last_called_at);

create or replace function public.dials_touch_last_called() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_at timestamptz;
begin
  if tg_table_name = 'calls' then
    if new.dial_id is null or new.skip_reason is not null then return new; end if;
    v_at := coalesce(new.started_at, now());
  else
    if new.dial_id is null or coalesce(new.contact_method, '') = 'email' then return new; end if;
    v_at := coalesce(new.changed_at, now());
  end if;
  update dials set last_called_at = v_at where id = new.dial_id and (last_called_at is null or last_called_at < v_at);
  return new;
end $$;
revoke all on function public.dials_touch_last_called() from public, anon, authenticated;

drop trigger if exists calls_touch_last_called on public.calls;
create trigger calls_touch_last_called after insert or update of skip_reason, started_at on public.calls
  for each row execute function public.dials_touch_last_called();
drop trigger if exists csc_touch_last_called on public.call_status_changes;
create trigger csc_touch_last_called after insert on public.call_status_changes
  for each row execute function public.dials_touch_last_called();

create or replace function public.seq_prepare_list(p_list_id uuid, p_limit integer default null::integer)
 returns jsonb language plpgsql security definer set search_path to 'public'
as $$
declare v_owner uuid; n_email int := 0; n_backup int := 0; n_nocopy int := 0; n_inst int := 0; n_called int := 0; n_call3 int := 0;
        v_left int := 0; v_can boolean; v_tz text; r record;
begin
  select created_by into v_owner from dial_lists where id = p_list_id;
  if v_owner is null then raise exception 'List not found'; end if;
  if auth.uid() is null or not coalesce(auth.uid() = v_owner or is_admin() or is_team_lead_of(v_owner), false) then
    raise exception 'No access to that list';
  end if;
  v_can := seq_can_email(v_owner);
  v_tz := person_tz(v_owner);

  -- Already called: call track, never email. Unanswered ones get the 3-step call sequence from the last call date.
  for r in select id, contact_status, coalesce(last_called_at, updated_at, created_at) as at
             from dials where list_id = p_list_id and sequence is null
              and (last_called_at is not null or coalesce(contact_status, 'uncontacted') <> 'uncontacted')
            order by id limit p_limit
  loop
    update dials set sequence = 'backup', seq_state = null,
                     seq_stop_reason = 'Not emailed: this number was already called. On the call track.'
     where id = r.id;
    n_called := n_called + 1;
    if coalesce(r.contact_status, 'uncontacted') in ('uncontacted', 'no_response') then
      if seq_start_call3(r.id, (r.at at time zone coalesce(v_tz, 'America/New_York'))::date) then n_call3 := n_call3 + 1; end if;
    end if;
  end loop;
  if p_limit is not null then p_limit := greatest(p_limit - n_called, 0); end if;

  -- Never called: existing rules (personal email + a mailbox the owner can send from = email sequence, otherwise calls).
  with todo as (
    select id, email, v_can and coalesce(is_personal_email(email), false) as pe0 from dials
     where list_id = p_list_id and sequence is null order by id limit p_limit),
  todo2 as (select id, pe0, pe0 and instantly_emailed(email) as inst from todo),
  up as (
    update dials d set sequence = case when t.pe0 and not t.inst then 'email5' else 'backup' end,
                       seq_state = case when t.pe0 and not t.inst then 'awaiting_copy' else null end,
                       seq_stop_reason = case when t.inst then 'Not emailed: already in an Instantly campaign. On the call track.' else d.seq_stop_reason end
      from todo2 t where d.id = t.id
    returning (t.pe0 and not t.inst) as pe, t.inst as inst,
              (coalesce(btrim(d.email_1),'') = '' or coalesce(btrim(d.email_subject),'') = '') as nocopy)
  select count(*) filter (where pe), count(*) filter (where not pe), count(*) filter (where pe and nocopy), count(*) filter (where inst)
    into n_email, n_backup, n_nocopy, n_inst from up;
  select count(*) into v_left from dials where list_id = p_list_id and sequence is null;
  update dial_lists set copy_status = 'pending_review'
   where id = p_list_id and copy_status = 'none'
     and exists (select 1 from dials where list_id = p_list_id and sequence = 'email5' and seq_state = 'awaiting_copy');
  return jsonb_build_object('email_sequence', n_email, 'backup', n_backup + n_called, 'call_sequence', n_backup + n_called,
                            'already_called', n_called, 'call3_started', n_call3, 'missing_copy', n_nocopy,
                            'already_in_instantly', n_inst, 'remaining', v_left, 'can_email', v_can);
end $$;
revoke all on function public.seq_prepare_list(uuid, int) from public, anon;
grant execute on function public.seq_prepare_list(uuid, int) to authenticated;
