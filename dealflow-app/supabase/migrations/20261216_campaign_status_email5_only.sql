-- Campaign status counts only email-sequence leads (call3 leads made campaigns read Running / launched)
CREATE OR REPLACE FUNCTION public.campaign_refresh(p_list uuid DEFAULT NULL::uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  insert into campaigns (list_id, name, mandate, created_at)
  select l.id, l.name, l.mandate, l.created_at from dial_lists l
   where l.deleted_at is null and (p_list is null or l.id = p_list)
     and exists (select 1 from dials d where d.list_id = l.id and d.sequence = 'email5')
  on conflict (list_id) do nothing;

  with agg as (
    select d.list_id,
      count(*) filter (where d.sequence = 'email5' and d.seq_state = 'awaiting_copy' and d.copy_ok
                         and d.copy_hash = copy_text_hash(d.email_subject, d.email_1, d.email_2)) as ready,
      count(*) filter (where d.sequence = 'email5' and d.seq_state = 'active') as active,
      count(*) filter (where d.email_1_message_id is not null or (d.sequence = 'email5' and d.seq_state in ('active','replied','completed'))) as launched_any
    from dials d where (p_list is null or d.list_id = p_list) group by d.list_id),
  pend as (
    select t.list_id, count(*) n from sequence_tasks t join dials d on d.id = t.dial_id and d.sequence = 'email5' and d.seq_state = 'active'
     where t.kind in ('email','followup_email') and t.status in ('pending','queued') and (p_list is null or t.list_id = p_list) group by t.list_id)
  update campaigns c set
      name = l.name, mandate = l.mandate,
      launched_at = coalesce(c.launched_at, case when coalesce(a.launched_any, 0) > 0 then now() end),
      status = case
        when c.status = 'paused' then 'paused'
        when coalesce(a.ready, 0) > 0 then 'ready'
        when c.launched_at is null and coalesce(a.launched_any, 0) = 0 then 'draft'
        when coalesce(p.n, 0) > 0 then 'live'
        else 'done' end,
      updated_at = now()
    from dial_lists l left join agg a on a.list_id = l.id left join pend p on p.list_id = l.id
   where l.id = c.list_id and (p_list is null or c.list_id = p_list);

  update campaigns c set variant_stats = coalesce((
      select jsonb_object_agg(v, jsonb_build_object('sent', s, 'replied', r)) from (
        select split_part(d.copy_variant, '/', 1) v,
               count(*) filter (where d.email_1_message_id is not null) s, count(*) filter (where d.seq_state = 'replied') r
          from dials d where d.list_id = c.list_id and d.copy_variant is not null group by 1) x), '{}'::jsonb)
   where c.spintax is not null and (p_list is null or c.list_id = p_list);
end $function$
;

CREATE OR REPLACE FUNCTION public.admin_campaigns(p_fresh boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare v jsonb;
begin
  if not coalesce(is_admin(), false) then raise exception 'Admins only'; end if;
  if coalesce(p_fresh, true) then perform campaign_refresh(null); end if;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.rank, x.created_at desc), '[]') into v from (
    select y.*, case y.status when 'ready' then 0 when 'live' then 1 when 'paused' then 2 when 'draft' then 3 else 4 end as rank from (
      select c.id, c.list_id, c.name, c.mandate,
             case when l.send_paused_reason is not null then 'paused'
                  when c.status = 'ready' and count(*) filter (where d.sequence = 'email5' and d.seq_state = 'active') > 0 then 'live'
                  else c.status end as status,
             case when l.send_paused_reason is not null then l.send_paused_reason else c.paused_reason end as paused_reason,
             (l.send_paused_reason is not null) as bounce_paused,
             c.launched_at, c.created_at, p.full_name as owner, l.created_by as owner_id,
             (c.spintax is not null) as has_spintax, coalesce((c.spintax->>'version')::int, 0) as spintax_version, c.variant_stats,
             (select count(*) from owner_eligible_mailboxes(l.created_by, l.mandate)) as mailboxes,
             jsonb_build_object(
               'leads', count(d.id) filter (where d.sequence = 'email5'),
               'ready', count(*) filter (where d.sequence = 'email5' and d.seq_state = 'awaiting_copy' and d.copy_ok and d.copy_hash = copy_text_hash(d.email_subject, d.email_1, d.email_2)),
               'need_fix', count(*) filter (where d.sequence = 'email5' and d.seq_state = 'awaiting_copy' and not (d.copy_ok and d.copy_hash = copy_text_hash(d.email_subject, d.email_1, d.email_2))),
               'copy_changed', count(*) filter (where d.sequence = 'email5' and d.seq_state = 'awaiting_copy' and d.copy_ok and d.copy_hash = copy_text_hash(d.email_subject, d.email_1, d.email_2)
                                                  and l.copy_approved_at is not null and d.copy_checked_at > l.copy_approved_at),
               'started', count(*) filter (where d.sequence = 'email5' and d.seq_state is not null and d.seq_state <> 'awaiting_copy'),
               'active', count(*) filter (where d.sequence = 'email5' and d.seq_state = 'active'),
               'sent_first', count(*) filter (where d.email_1_message_id is not null),
               'replied', count(*) filter (where d.seq_state = 'replied'),
               'bounced', count(*) filter (where d.seq_state = 'bounced'),
               'backup', count(*) filter (where d.sequence = 'backup'),
               'emails_sent', (select count(*) from email_messages m join scheduled_emails s on s.id = m.scheduled_id join dials sd on sd.id = s.dial_id where sd.list_id = c.list_id and m.direction = 'outbound'),
               'contacted', count(*) filter (where d.email_1_message_id is not null),
               'interested', count(*) filter (where d.sequence = 'email5' and d.contact_status in ('callback_interested', 'intro_call_scheduled')),
               'intro_calls', count(*) filter (where d.sequence = 'email5' and d.contact_status = 'intro_call_scheduled')) as counts
        from campaigns c join dial_lists l on l.id = c.list_id and l.deleted_at is null
        left join profiles p on p.id = l.created_by left join dials d on d.list_id = l.id
       group by c.id, p.full_name, l.id, l.created_by, l.mandate, l.send_paused_reason, l.copy_approved_at
       limit 200) y) x;
  return v;
end $function$
;
