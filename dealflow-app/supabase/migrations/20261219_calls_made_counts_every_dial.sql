-- Reports: "Calls made" counts every company dialed (a call that went out counts even with no outcome logged),
-- and a new dials_placed column counts every dial (a company rung twice = 2). Profile "companies contacted" matches.
alter table public.report_dial_rollups add column if not exists dials_placed integer not null default 0;

create or replace function public.compute_report_rollups()
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
declare
  v_today date := (now() at time zone 'America/Chicago')::date;
  v_week_start date;
  v_week_starts date[];
  v_month_start date;
  v_month_starts date[];
  v_period_start date;
  v_period_end_excl date;
  r record;
begin
  v_week_start := v_today - ((extract(dow from v_today)::int + 6) % 7);
  v_week_starts := array[v_week_start, v_week_start - 7, v_week_start - 14, v_week_start - 21];

  foreach v_period_start in array v_week_starts
  loop
    v_period_end_excl := v_period_start + 7;
    if not exists (select 1 from call_status_changes x where x.changed_at >= (v_period_start::timestamp at time zone 'America/Chicago') and x.changed_at < (v_period_end_excl::timestamp at time zone 'America/Chicago'))
       and not exists (select 1 from calls x where x.started_at >= (v_period_start::timestamp at time zone 'America/Chicago') and x.started_at < (v_period_end_excl::timestamp at time zone 'America/Chicago')) then continue; end if;

    for r in
      with dial_calls as (
        select csc.user_id,
               coalesce(csc.list_id, '00000000-0000-0000-0000-000000000000'::uuid) as list_id,
               csc.dial_id,
               coalesce(csc.contact_status_at_call, d.contact_status) as category,
               csc.changed_at,
               coalesce(csc.buyer_id, dl.buyer_id) as buyer_id
        from call_status_changes csc
        left join dials d on d.id = csc.dial_id
        left join dial_lists dl on dl.id = csc.list_id
        where csc.dial_type = 'seller'
          and csc.changed_at >= (v_period_start::timestamp at time zone 'America/Chicago')
          and csc.changed_at <  (v_period_end_excl::timestamp at time zone 'America/Chicago')
      ),
      -- every dial that actually went out (rang, was answered, or went to the phone's own dialer), outcome logged or not
      placed as (
        select c.user_id, coalesce(c.list_id, '00000000-0000-0000-0000-000000000000'::uuid) as list_id, c.dial_id, dl.buyer_id
        from calls c
        left join dial_lists dl on dl.id = c.list_id
        where coalesce(dl.dial_type, 'seller') = 'seller'
          and (c.mode = 'native' or c.answered is not null)
          and c.started_at >= (v_period_start::timestamp at time zone 'America/Chicago')
          and c.started_at <  (v_period_end_excl::timestamp at time zone 'America/Chicago')
      ),
      dial_latest as (
        select distinct on (user_id, list_id, dial_id) user_id, list_id, dial_id, category
        from dial_calls
        where dial_id is not null
        order by user_id, list_id, dial_id, changed_at desc
      ),
      first_scheduled as (
        select csc.dial_id, min(csc.changed_at) as first_at
        from call_status_changes csc
        left join dials d on d.id = csc.dial_id
        where csc.dial_type = 'seller'
          and csc.dial_id is not null
          and coalesce(csc.contact_status_at_call, d.contact_status) = 'intro_call_scheduled'
        group by csc.dial_id
      ),
      -- calls_made = companies contacted: a logged outcome OR a dial that went out (so a call with no outcome still counts)
      calls_agg as (
        select user_id, list_id,
               count(distinct dial_id) filter (where made) as calls_made,
               count(*) filter (where src = 'log') as attempted_contacts,
               count(*) filter (where src = 'call') as dials_placed,
               max(buyer_id::text)::uuid as buyer_id
        from (
          select user_id, list_id, dial_id, buyer_id, 'log' as src, category != 'uncontacted' as made from dial_calls
          union all
          select user_id, list_id, dial_id, buyer_id, 'call', true from placed
        ) u
        group by user_id, list_id
      ),
      talked_agg as (
        select user_id, list_id,
               count(distinct dial_id) filter (
                 where category in ('not_interested','callback_interested','busy_callback','intro_call_scheduled')
               ) as owners_talked
        from dial_latest
        group by user_id, list_id
      ),
      agreed_agg as (
        select dl.user_id, dl.list_id,
               count(distinct dl.dial_id) as owners_agreed_to_intro_call
        from dial_latest dl
        join first_scheduled fs on fs.dial_id = dl.dial_id
        where dl.category = 'intro_call_scheduled'
          and fs.first_at >= (v_period_start::timestamp at time zone 'America/Chicago')
          and fs.first_at <  (v_period_end_excl::timestamp at time zone 'America/Chicago')
        group by dl.user_id, dl.list_id
      ),
      dial_agg as (
        select coalesce(ca.user_id, ta.user_id, aa.user_id) as user_id,
               coalesce(ca.list_id, ta.list_id, aa.list_id) as list_id,
               coalesce(ca.calls_made, 0) as calls_made,
               coalesce(ca.attempted_contacts, 0) as attempted_contacts,
               coalesce(ca.dials_placed, 0) as dials_placed,
               coalesce(ta.owners_talked, 0) as owners_talked,
               coalesce(aa.owners_agreed_to_intro_call, 0) as owners_agreed_to_intro_call,
               ca.buyer_id
        from calls_agg ca
        full outer join talked_agg ta on ta.user_id = ca.user_id and ta.list_id = ca.list_id
        full outer join agreed_agg aa on aa.user_id = coalesce(ca.user_id, ta.user_id) and aa.list_id = coalesce(ca.list_id, ta.list_id)
      ),
      intro_agg as (
        select c.created_by as user_id,
               c.source_list_id as list_id,
               count(distinct c.id) as intro_calls_completed
        from client_events ce
        join clients c on c.id = ce.client_id
        where ce.event_type = 'intro_call' and ce.confirmed = true and c.client_type = 'seller'
          and c.source_list_id is not null
          and ce.event_date >= (v_period_start::timestamp at time zone 'America/Chicago')
          and ce.event_date <  (v_period_end_excl::timestamp at time zone 'America/Chicago')
        group by c.created_by, c.source_list_id
      )
      select
        coalesce(da.user_id, ia.user_id) as user_id,
        coalesce(da.list_id, ia.list_id) as list_id,
        coalesce(da.calls_made, 0) as calls_made,
        coalesce(da.attempted_contacts, 0) as attempted_contacts,
        coalesce(da.dials_placed, 0) as dials_placed,
        coalesce(da.owners_talked, 0) as owners_talked,
        coalesce(da.owners_agreed_to_intro_call, 0) as owners_agreed_to_intro_call,
        coalesce(ia.intro_calls_completed, 0) as intro_calls_completed,
        coalesce(da.buyer_id, dl2.buyer_id) as buyer_id
      from dial_agg da
      full outer join intro_agg ia on ia.user_id = da.user_id and ia.list_id = da.list_id
      left join dial_lists dl2 on dl2.id = coalesce(da.list_id, ia.list_id)
    loop
      insert into report_dial_rollups (user_id, period_type, period_start, list_id, calls_made, attempted_contacts, dials_placed, owners_talked, owners_agreed_to_intro_call, intro_calls_completed, buyer_id, computed_at)
      values (r.user_id, 'week', v_period_start, r.list_id, r.calls_made, r.attempted_contacts, r.dials_placed, r.owners_talked, r.owners_agreed_to_intro_call, r.intro_calls_completed, r.buyer_id, now())
      on conflict (user_id, period_type, period_start, list_id)
      do update set calls_made = excluded.calls_made, attempted_contacts = excluded.attempted_contacts, dials_placed = excluded.dials_placed,
                    owners_talked = excluded.owners_talked, owners_agreed_to_intro_call = excluded.owners_agreed_to_intro_call,
                    intro_calls_completed = excluded.intro_calls_completed, buyer_id = excluded.buyer_id, computed_at = now();
    end loop;
    -- rollup rows no longer backed by the log
    delete from report_dial_rollups where period_start = v_period_start and period_type = 'week' and computed_at < now() and (
      exists (select 1 from call_status_changes x where x.changed_at >= (v_period_start::timestamp at time zone 'America/Chicago') and x.changed_at < (v_period_end_excl::timestamp at time zone 'America/Chicago'))
      or exists (select 1 from calls x where x.started_at >= (v_period_start::timestamp at time zone 'America/Chicago') and x.started_at < (v_period_end_excl::timestamp at time zone 'America/Chicago')));
  end loop;

  v_month_start := date_trunc('month', v_today)::date;
  v_month_starts := array[v_month_start, (v_month_start - interval '1 month')::date];

  foreach v_period_start in array v_month_starts
  loop
    v_period_end_excl := (v_period_start + interval '1 month')::date;

    for r in
      with dial_calls as (
        select csc.user_id,
               coalesce(csc.list_id, '00000000-0000-0000-0000-000000000000'::uuid) as list_id,
               csc.dial_id,
               coalesce(csc.contact_status_at_call, d.contact_status) as category,
               csc.changed_at,
               coalesce(csc.buyer_id, dl.buyer_id) as buyer_id
        from call_status_changes csc
        left join dials d on d.id = csc.dial_id
        left join dial_lists dl on dl.id = csc.list_id
        where csc.dial_type = 'seller'
          and csc.changed_at >= (v_period_start::timestamp at time zone 'America/Chicago')
          and csc.changed_at <  (v_period_end_excl::timestamp at time zone 'America/Chicago')
      ),
      -- every dial that actually went out (rang, was answered, or went to the phone's own dialer), outcome logged or not
      placed as (
        select c.user_id, coalesce(c.list_id, '00000000-0000-0000-0000-000000000000'::uuid) as list_id, c.dial_id, dl.buyer_id
        from calls c
        left join dial_lists dl on dl.id = c.list_id
        where coalesce(dl.dial_type, 'seller') = 'seller'
          and (c.mode = 'native' or c.answered is not null)
          and c.started_at >= (v_period_start::timestamp at time zone 'America/Chicago')
          and c.started_at <  (v_period_end_excl::timestamp at time zone 'America/Chicago')
      ),
      dial_latest as (
        select distinct on (user_id, list_id, dial_id) user_id, list_id, dial_id, category
        from dial_calls
        where dial_id is not null
        order by user_id, list_id, dial_id, changed_at desc
      ),
      first_scheduled as (
        select csc.dial_id, min(csc.changed_at) as first_at
        from call_status_changes csc
        left join dials d on d.id = csc.dial_id
        where csc.dial_type = 'seller'
          and csc.dial_id is not null
          and coalesce(csc.contact_status_at_call, d.contact_status) = 'intro_call_scheduled'
        group by csc.dial_id
      ),
      -- calls_made = companies contacted: a logged outcome OR a dial that went out (so a call with no outcome still counts)
      calls_agg as (
        select user_id, list_id,
               count(distinct dial_id) filter (where made) as calls_made,
               count(*) filter (where src = 'log') as attempted_contacts,
               count(*) filter (where src = 'call') as dials_placed,
               max(buyer_id::text)::uuid as buyer_id
        from (
          select user_id, list_id, dial_id, buyer_id, 'log' as src, category != 'uncontacted' as made from dial_calls
          union all
          select user_id, list_id, dial_id, buyer_id, 'call', true from placed
        ) u
        group by user_id, list_id
      ),
      talked_agg as (
        select user_id, list_id,
               count(distinct dial_id) filter (
                 where category in ('not_interested','callback_interested','busy_callback','intro_call_scheduled')
               ) as owners_talked
        from dial_latest
        group by user_id, list_id
      ),
      agreed_agg as (
        select dl.user_id, dl.list_id,
               count(distinct dl.dial_id) as owners_agreed_to_intro_call
        from dial_latest dl
        join first_scheduled fs on fs.dial_id = dl.dial_id
        where dl.category = 'intro_call_scheduled'
          and fs.first_at >= (v_period_start::timestamp at time zone 'America/Chicago')
          and fs.first_at <  (v_period_end_excl::timestamp at time zone 'America/Chicago')
        group by dl.user_id, dl.list_id
      ),
      dial_agg as (
        select coalesce(ca.user_id, ta.user_id, aa.user_id) as user_id,
               coalesce(ca.list_id, ta.list_id, aa.list_id) as list_id,
               coalesce(ca.calls_made, 0) as calls_made,
               coalesce(ca.attempted_contacts, 0) as attempted_contacts,
               coalesce(ca.dials_placed, 0) as dials_placed,
               coalesce(ta.owners_talked, 0) as owners_talked,
               coalesce(aa.owners_agreed_to_intro_call, 0) as owners_agreed_to_intro_call,
               ca.buyer_id
        from calls_agg ca
        full outer join talked_agg ta on ta.user_id = ca.user_id and ta.list_id = ca.list_id
        full outer join agreed_agg aa on aa.user_id = coalesce(ca.user_id, ta.user_id) and aa.list_id = coalesce(ca.list_id, ta.list_id)
      ),
      intro_agg as (
        select c.created_by as user_id,
               c.source_list_id as list_id,
               count(distinct c.id) as intro_calls_completed
        from client_events ce
        join clients c on c.id = ce.client_id
        where ce.event_type = 'intro_call' and ce.confirmed = true and c.client_type = 'seller'
          and c.source_list_id is not null
          and ce.event_date >= (v_period_start::timestamp at time zone 'America/Chicago')
          and ce.event_date <  (v_period_end_excl::timestamp at time zone 'America/Chicago')
        group by c.created_by, c.source_list_id
      )
      select
        coalesce(da.user_id, ia.user_id) as user_id,
        coalesce(da.list_id, ia.list_id) as list_id,
        coalesce(da.calls_made, 0) as calls_made,
        coalesce(da.attempted_contacts, 0) as attempted_contacts,
        coalesce(da.dials_placed, 0) as dials_placed,
        coalesce(da.owners_talked, 0) as owners_talked,
        coalesce(da.owners_agreed_to_intro_call, 0) as owners_agreed_to_intro_call,
        coalesce(ia.intro_calls_completed, 0) as intro_calls_completed,
        coalesce(da.buyer_id, dl2.buyer_id) as buyer_id
      from dial_agg da
      full outer join intro_agg ia on ia.user_id = da.user_id and ia.list_id = da.list_id
      left join dial_lists dl2 on dl2.id = coalesce(da.list_id, ia.list_id)
    loop
      insert into report_dial_rollups (user_id, period_type, period_start, list_id, calls_made, attempted_contacts, dials_placed, owners_talked, owners_agreed_to_intro_call, intro_calls_completed, buyer_id, computed_at)
      values (r.user_id, 'month', v_period_start, r.list_id, r.calls_made, r.attempted_contacts, r.dials_placed, r.owners_talked, r.owners_agreed_to_intro_call, r.intro_calls_completed, r.buyer_id, now())
      on conflict (user_id, period_type, period_start, list_id)
      do update set calls_made = excluded.calls_made, attempted_contacts = excluded.attempted_contacts, dials_placed = excluded.dials_placed,
                    owners_talked = excluded.owners_talked, owners_agreed_to_intro_call = excluded.owners_agreed_to_intro_call,
                    intro_calls_completed = excluded.intro_calls_completed, buyer_id = excluded.buyer_id, computed_at = now();
    end loop;
    -- rollup rows no longer backed by the log
    delete from report_dial_rollups where period_start = v_period_start and period_type = 'month' and computed_at < now() and (
      exists (select 1 from call_status_changes x where x.changed_at >= (v_period_start::timestamp at time zone 'America/Chicago') and x.changed_at < (v_period_end_excl::timestamp at time zone 'America/Chicago'))
      or exists (select 1 from calls x where x.started_at >= (v_period_start::timestamp at time zone 'America/Chicago') and x.started_at < (v_period_end_excl::timestamp at time zone 'America/Chicago')));
  end loop;
end;
$function$;

create or replace function public.profile_companies_contacted(p_user_ids uuid[], p_dial_type text, p_starts timestamp with time zone[], p_ends timestamp with time zone[])
 returns table(bucket integer, n bigint)
 language sql
 stable
 set search_path to 'public'
as $function$
  select t.i::int, count(distinct x.k)
    from unnest(p_starts, p_ends) with ordinality as t(s, e, i)
    left join lateral (
      select coalesce(c.dial_id::text, lower(c.company_name)) as k
        from call_status_changes c
       where c.user_id = any(p_user_ids) and c.dial_type = p_dial_type and c.changed_at >= t.s and c.changed_at < t.e
      union all
      select cl.dial_id::text
        from calls cl left join dial_lists dl on dl.id = cl.list_id
       where cl.user_id = any(p_user_ids) and coalesce(dl.dial_type, 'seller') = p_dial_type
         and (cl.mode = 'native' or cl.answered is not null) and cl.started_at >= t.s and cl.started_at < t.e
    ) x on true
   group by t.i order by t.i
$function$;

select public.compute_report_rollups();
