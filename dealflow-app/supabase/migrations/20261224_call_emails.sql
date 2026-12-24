-- Emails after unanswered mobile calls.
-- One approved template per list (two emails). When a caller records "No response" on a call to the lead's mobile,
-- email 1 is lined up; after the next unanswered mobile call on a later day, email 2 (same thread, same mailbox).
-- Several rings on one day count as one attempt. Sent from the caller's own mailbox, inside every existing limit
-- (mailbox/domain caps, spacing, business hours, recipient hours, suppression, bounce pauses).

create table if not exists public.call_email_templates (
  list_id uuid primary key references public.dial_lists(id) on delete cascade,
  subject text not null default '', email_1 text not null default '', email_2 text not null default '',
  approved_at timestamptz, approved_by uuid references public.profiles(id) on delete set null,
  updated_at timestamptz not null default now(), updated_by uuid references public.profiles(id) on delete set null
);
alter table public.call_email_templates enable row level security;
drop policy if exists call_email_templates_select on public.call_email_templates;
create policy call_email_templates_select on public.call_email_templates for select using ((select public.is_admin()));

create table if not exists public.call_emails (
  id uuid primary key default gen_random_uuid(),
  dial_id uuid not null references public.dials(id) on delete cascade,
  list_id uuid references public.dial_lists(id) on delete cascade,
  caller_id uuid not null references public.profiles(id) on delete cascade,
  account_id uuid references public.email_accounts(id) on delete set null,
  call_id uuid references public.calls(id) on delete set null,
  step smallint not null check (step in (1, 2)),
  status text not null default 'waiting' check (status in ('waiting','queued','sent','skipped','cancelled','expired','failed')),
  reason text,
  call_day date not null,
  due_at timestamptz not null, expires_at timestamptz not null,
  attempts int not null default 0,
  verify_requested_at timestamptz,
  scheduled_email_id uuid references public.scheduled_emails(id) on delete set null,
  to_address text, message_id text, thread_id uuid, sent_at timestamptz,
  replied_at timestamptz, bounced_at timestamptz, bounce_kind text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  unique (dial_id, step)
);
create index if not exists call_emails_open on public.call_emails (caller_id, due_at) where status in ('waiting','queued');
create index if not exists call_emails_sched on public.call_emails (scheduled_email_id) where scheduled_email_id is not null;
create index if not exists call_emails_sent on public.call_emails (account_id, sent_at) where status = 'sent';
create index if not exists call_emails_list on public.call_emails (list_id);
create index if not exists call_emails_thread on public.call_emails (thread_id) where thread_id is not null;
alter table public.call_emails enable row level security;
drop policy if exists call_emails_select on public.call_emails;
create policy call_emails_select on public.call_emails for select using (
  caller_id = (select auth.uid()) or (select public.is_admin()) or public.is_team_lead_of(caller_id)
  or exists (select 1 from public.dials d where d.id = dial_id and d.created_by = (select auth.uid())));
revoke all on public.call_email_templates, public.call_emails from anon;
revoke insert, update, delete, truncate on public.call_email_templates, public.call_emails from authenticated;
grant select on public.call_email_templates, public.call_emails to authenticated;

-- ---------- wording ----------
create or replace function public.call_email_tidy_word(w text) returns text language sql immutable as $$
  select case when w ~ '^[^aeiouyAEIOUY]{1,4}$' or (length(w) = 2 and upper(w) not in ('OF','BY','IN','ON','AT','TO','MY')) or upper(w) in ('ABC','AAA','USA','HVAC','III') then upper(w)
              when w ~* '^mc[a-z]{3,}$' then 'Mc' || initcap(substr(w, 3))
              else regexp_replace(initcap(w), '''S\M', '''s', 'g') end $$;

create or replace function public.call_email_company(p text) returns text language plpgsql immutable as $$
declare v text := btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g'));
begin
  for i in 1..3 loop
    v := btrim(regexp_replace(v, '[,\s]+(l\.?l\.?c|inc|incorporated|corp|corporation|co|ltd|limited|l\.?l\.?p|l\.?p|p\.?l\.?l\.?c|p\.?c)\.?$', '', 'i'), ' ,');
  end loop;
  if length(v) > 4 and v = upper(v) and v ~ '[A-Z]' then
    select string_agg(case when lower(w) in ('and','of','the','for','in','on','at','by','to') and n > 1 then lower(w) else public.call_email_tidy_word(w) end, ' ' order by n)
      into v from regexp_split_to_table(v, ' ') with ordinality x(w, n);
  end if;
  return nullif(v, '');
end $$;

create or replace function public.call_email_first_name(p text) returns text language plpgsql immutable as $$
declare v text := btrim(regexp_replace(coalesce(p, ''), '\s+', ' ', 'g')); f text;
begin
  v := regexp_replace(v, '^((mr|mrs|ms|miss|dr|prof|sir)\.?\s+)+', '', 'i');
  f := regexp_replace(split_part(v, ' ', 1), '[^[:alpha:]''-]', '', 'g');
  if length(f) < 2 then return null; end if;                      -- "J. Smith": no usable first name
  if (f = upper(f) and length(f) > 2) or f = lower(f) then f := initcap(f); end if;
  return f;
end $$;

create or replace function public.call_email_fields(p_dial uuid, p_caller uuid) returns jsonb
language sql stable security definer set search_path to 'public' as $$
  select jsonb_build_object('first_name', call_email_first_name(d.full_name), 'company', call_email_company(d.company_name),
           'city', nullif(btrim(d.city), ''), 'state', nullif(btrim(d.state), ''),
           'sender_name', nullif(btrim(p.full_name), ''), 'sender_first_name', call_email_first_name(p.full_name))
    from dials d, profiles p where d.id = p_dial and p.id = p_caller $$;

-- Fills {{fields}}. Returns null when a field the text uses is blank for this lead (that lead is skipped, never sent a gap).
create or replace function public.call_email_render(p_text text, p_fields jsonb) returns text language plpgsql immutable as $$
declare v text := p_text; m text[];
begin
  for m in select regexp_matches(p_text, '\{\{\s*([a-z_]+)\s*\}\}', 'g') loop
    if p_fields->>m[1] is null then return null; end if;
    v := regexp_replace(v, '\{\{\s*' || m[1] || '\s*\}\}', replace(p_fields->>m[1], '\', '\\'), 'g');
  end loop;
  return v;
end $$;

create or replace function public.call_email_lint(p_subject text, p_email_1 text, p_email_2 text) returns text[]
language plpgsql immutable as $$
declare e text[] := '{}'; r record; m text[]; w int; body text;
begin
  if btrim(coalesce(p_subject, '')) = '' then e := e || 'Add a subject.'::text; end if;
  if length(p_subject) > 60 then e := e || 'Subject is over 60 characters.'::text; end if;
  if p_subject ~ '[\r\n]' then e := e || 'Subject must be one line.'::text; end if;
  for r in select * from (values ('Subject', p_subject), ('Email 1', p_email_1), ('Email 2', p_email_2)) x(lbl, t) loop
    if r.lbl <> 'Subject' and btrim(coalesce(r.t, '')) = '' then e := e || (r.lbl || ' is empty.'); continue; end if;
    if r.t ~ '[–—―]' then e := e || (r.lbl || ' has a long dash.'); end if;
    if r.t ~* 'https?://|\mwww\.' then e := e || (r.lbl || ' has a link.'); end if;
    for m in select regexp_matches(coalesce(r.t, ''), '\{\{\s*([^}]*?)\s*\}\}', 'g') loop
      if m[1] not in ('first_name','company','city','state','sender_name','sender_first_name') then
        e := e || (r.lbl || ' uses an unknown field: {{' || m[1] || '}}'); end if;
    end loop;
    if regexp_replace(coalesce(r.t, ''), '\{\{[^{}]*\}\}', '', 'g') ~ '[{}\[\]]' then e := e || (r.lbl || ' has a stray bracket.'); end if;
    if r.lbl <> 'Subject' then
      body := regexp_replace(btrim(r.t), '^(hi|hello|hey|dear)\M[^\n]{0,60}\n', '', 'i');                       -- greeting and sign-off not counted
      body := regexp_replace(body, '\n\s*(best|best regards|kind regards|regards|thanks|thank you|many thanks|cheers|sincerely|thanks again)\s*[,.!]?\s*(\n.*)?$', '', 'i');
      w := coalesce(array_length(regexp_split_to_array(btrim(body), '\s+'), 1), 0);
      if w > 85 then e := e || (r.lbl || ' is ' || w || ' words (85 at most).'); end if;
      if r.t !~ '\{\{\s*sender_(first_)?name\s*\}\}' then e := e || (r.lbl || ' needs a sign-off with {{sender_first_name}} or {{sender_name}}.'); end if;
    end if;
  end loop;
  return e;
end $$;

-- ---------- checks ----------
create or replace function public.call_email_block(p_dial uuid, p_caller uuid) returns text
language plpgsql stable security definer set search_path to 'public' as $$
declare d record; v text;
begin
  select x.id, x.email, x.sequence, x.seq_state, x.email_1_message_id, l.mandate into d
    from dials x join dial_lists l on l.id = x.list_id where x.id = p_dial;
  if d.id is null then return 'Lead was removed'; end if;
  if coalesce(d.email, '') !~ '^[^@\s]+@[^@\s]+\.[^@\s]{2,}$' then return 'No email address on this lead'; end if;
  if d.sequence = 'email5' and (d.seq_state in ('awaiting_copy', 'active', 'replied', 'bounced') or d.email_1_message_id is not null) then
    return 'Already in an email campaign'; end if;
  v := lead_block_reason(p_dial);
  if v is not null then return case v when 'suppressed' then 'On the do-not-email list' when 'instantly' then 'Already emailed through Instantly'
                                      else 'Another lead with this address is already being emailed' end; end if;
  if exists (select 1 from call_emails o join dials od on od.id = o.dial_id
              where o.dial_id <> p_dial and o.status in ('waiting','queued','sent') and norm_email(od.email) = norm_email(d.email)) then
    return 'Another lead with this address is already being emailed'; end if;
  if not exists (select 1 from owner_eligible_mailboxes(p_caller, d.mandate)) then return 'Caller has no mailbox that can send yet'; end if;
  return null;
end $$;

-- ---------- a call was logged as "No response" ----------
create or replace function public.call_email_on_call() returns trigger
language plpgsql security definer set search_path to 'public' as $$
declare d record; s1 call_emails; s2 call_emails; v_day date; v_step int; v_block text;
begin
  if new.call_outcome is distinct from 'no_response' or new.direction is distinct from 'outbound' or new.dial_id is null
     or new.user_id is null or new.started_at < now() - interval '12 hours' then return new; end if;
  select x.id, x.list_id, x.mobile_phone, x.contact_status into d from dials x
    join call_email_templates t on t.list_id = x.list_id and t.approved_at is not null
    join dial_lists l on l.id = x.list_id and l.deleted_at is null
   where x.id = new.dial_id;
  if d.id is null then return new; end if;
  if not exists (select 1 from calls c where c.dial_id = d.id and c.user_id = new.user_id and c.direction = 'outbound'
                    and c.started_at > now() - interval '12 hours' and coalesce(c.call_outcome, 'no_response') = 'no_response'
                    and (c.dial_method = 'mobile' or (length(regexp_replace(coalesce(d.mobile_phone,''), '\D', '', 'g')) >= 10
                         and right(regexp_replace(coalesce(c.to_number,''), '\D', '', 'g'), 10) = right(regexp_replace(d.mobile_phone, '\D', '', 'g'), 10)))) then
    return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('call_email:' || d.id::text, 0));
  v_day := (new.started_at at time zone person_tz(new.user_id))::date;
  select * into s1 from call_emails where dial_id = d.id and step = 1;
  select * into s2 from call_emails where dial_id = d.id and step = 2;
  if s1.replied_at is not null or s1.bounced_at is not null or s2.replied_at is not null or s2.bounced_at is not null then return new; end if;
  if s1.id is null then v_step := 1;
  elsif s1.status in ('waiting','queued','sent') then
    if s1.call_day >= v_day then return new; end if;                          -- same day = same attempt
    if s2.id is not null and s2.status in ('waiting','queued','sent') then return new; end if;
    if s2.id is not null and s2.call_day >= v_day and s2.status in ('expired','failed') then return new; end if;
    if s1.caller_id <> new.user_id then v_block := 'Called by someone other than the person who sent email 1'; end if;
    v_step := 2;
  else
    if s1.call_day >= v_day and s1.status in ('expired','failed') then return new; end if;
    v_step := 1;                                                              -- email 1 never went out: try it again now
  end if;
  v_block := coalesce(v_block, call_email_block(d.id, new.user_id));
  insert into call_emails (dial_id, list_id, caller_id, call_id, step, status, reason, call_day, due_at, expires_at)
  values (d.id, d.list_id, new.user_id, new.id, v_step, case when v_block is null then 'waiting' else 'skipped' end, v_block,
          v_day, now() + interval '10 minutes', now() + interval '5 days')
  on conflict (dial_id, step) do update set list_id = excluded.list_id, caller_id = excluded.caller_id, call_id = excluded.call_id,
     status = excluded.status, reason = excluded.reason, call_day = excluded.call_day, due_at = excluded.due_at, expires_at = excluded.expires_at,
     attempts = 0, account_id = null, scheduled_email_id = null, verify_requested_at = null, updated_at = now();
  return new;
exception when others then
  raise warning 'call_email_on_call: %', sqlerrm;                             -- never get in the way of logging a call
  return new;
end $$;
drop trigger if exists call_email_on_call on public.calls;
create trigger call_email_on_call after insert or update of call_outcome on public.calls for each row execute function public.call_email_on_call();

create or replace function public.call_email_cancel(p_dial uuid, p_reason text) returns void
language plpgsql security definer set search_path to 'public' as $$
declare v_ids uuid[];
begin
  with x as (update call_emails c set status = 'cancelled', reason = p_reason, updated_at = now()
              where c.dial_id = p_dial and (c.status = 'waiting' or (c.status = 'queued' and exists
                (select 1 from scheduled_emails s where s.id = c.scheduled_email_id and s.status = 'pending')))
          returning c.scheduled_email_id)
  select array_agg(scheduled_email_id) into v_ids from x where scheduled_email_id is not null;
  update scheduled_emails set status = 'cancelled', error = p_reason where id = any(coalesce(v_ids, '{}')) and status = 'pending';
end $$;

-- the lead's status or address changed
create or replace function public.call_email_on_dial() returns trigger
language plpgsql security definer set search_path to 'public' as $$
declare r record;
begin
  if not exists (select 1 from call_emails where dial_id = new.id and status in ('waiting','queued')) then return new; end if;
  if new.contact_status is distinct from old.contact_status and new.contact_status not in ('no_response', 'uncontacted') then
    perform call_email_cancel(new.id, 'Lead status changed');
  elsif lower(coalesce(new.email, '')) is distinct from lower(coalesce(old.email, '')) then
    for r in select c.id, c.scheduled_email_id from call_emails c join scheduled_emails s on s.id = c.scheduled_email_id
              where c.dial_id = new.id and c.status = 'queued' and s.status = 'pending' loop
      update call_emails set status = 'waiting', scheduled_email_id = null, updated_at = now() where id = r.id;
      update scheduled_emails set status = 'cancelled', error = 'Email address changed' where id = r.scheduled_email_id;
    end loop;
    update call_emails set verify_requested_at = null where dial_id = new.id and status = 'waiting';
    update dials set mv_result = null, mv_checked_at = null where id = new.id and mv_checked_at is not null and mv_checked_at is not distinct from old.mv_checked_at;
  end if;
  return new;
end $$;
drop trigger if exists call_email_on_dial on public.dials;
create trigger call_email_on_dial after update of contact_status, email on public.dials for each row
  when (new.contact_status is distinct from old.contact_status or new.email is distinct from old.email) execute function public.call_email_on_dial();

-- ---------- sending ----------
create or replace function public.call_emails_to_verify(p_limit int default 100) returns table (dial_id uuid, email text)
language sql stable security definer set search_path to 'public' as $$
  select d.id, d.email from call_emails c join dials d on d.id = c.dial_id
   where c.status = 'waiting' and d.email is not null and (d.mv_checked_at is null or d.mv_result is null or d.mv_checked_at < now() - interval '30 days')
   order by c.due_at desc limit p_limit $$;

create or replace function public.call_email_request_verify(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path to 'public' as $$
declare n int; v_url text; v_bearer text; v_secret text;
begin
  update call_emails c set verify_requested_at = p_now
    from (select v.dial_id from call_emails_to_verify(100) v join call_emails w on w.dial_id = v.dial_id and w.status = 'waiting'
           where w.verify_requested_at is null or w.verify_requested_at < p_now - interval '10 minutes') q
   where c.dial_id = q.dial_id and c.status = 'waiting';
  get diagnostics n = row_count;
  if n = 0 then return 0; end if;
  select value into v_url from app_secrets where key = 'dispatch_fn_url';
  select value into v_bearer from app_secrets where key = 'dispatch_bearer';
  select value into v_secret from app_secrets where key = 'dispatch_cron_secret';
  perform net.http_post(url := regexp_replace(v_url, 'email-send/?$', 'verify-email'),
    headers := jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || v_bearer, 'x-cron-secret', v_secret),
    body := jsonb_build_object('call_emails', true), timeout_milliseconds := 60000);
  return n;
end $$;

create or replace function public.call_email_dispatch(p_now timestamptz default now()) returns int
language plpgsql security definer set search_path to 'public' as $$
declare m record; t record; n int := 0; v_tz text; v_local timestamp; v_today date; v_last timestamptz; v_at timestamptz;
  v_r double precision; v_tsn boolean := public.test_send_now_on(); v_ov boolean; v_f jsonb; v_subject text; v_body text; v_sid uuid; v_why text;
begin
  if not pg_try_advisory_xact_lock(hashtext('call_email_dispatch')) then return 0; end if;
  update call_emails set status = 'expired', reason = 'Not sent within 5 days (sending limits, hours or address check)', updated_at = now()
   where status = 'waiting' and expires_at < p_now;
  update call_emails c set status = 'cancelled', reason = 'Email 1 was not sent', updated_at = now()
    from call_emails s1 where c.step = 2 and c.status = 'waiting' and s1.dial_id = c.dial_id and s1.step = 1 and s1.status not in ('waiting','queued','sent');
  perform call_email_request_verify(p_now);
  -- address checked and not safe to email
  update call_emails c set status = 'skipped', reason = 'Address check: ' || replace(d.mv_result, '_', '-'), updated_at = now()
    from dials d where d.id = c.dial_id and c.status = 'waiting' and d.mv_result is not null and d.mv_result <> 'ok' and d.mv_checked_at > p_now - interval '30 days';

  for m in
    select a.id, a.owner_id, a.mandate, person_tz(a.owner_id) tz, mailbox_day_cap(a.id, p_now) cap,
           (a.sync_enabled and a.last_synced_at > p_now - interval '2 hours' and coalesce(a.last_sync_error,'') = '') as inbox_ok
      from (select * from email_accounts x where not x.needs_assignment and coalesce(x.send_paused_reason,'') = ''
              and x.owner_id in (select c.caller_id from call_emails c where c.status = 'waiting' and (c.due_at <= p_now or v_tsn))) a
           cross join lateral mailbox_send_counts(a.id) c
     where c.sent + c.scheduled < c.daily_limit
     order by c.sent + c.scheduled, a.id
  loop
    v_tz := m.tz; v_local := p_now at time zone v_tz; v_today := v_local::date;
    v_ov := public.send_window_override_on(m.owner_id, p_now);
    continue when not v_tsn and not v_ov and (not is_business_day(v_today) or v_local::time < '08:30' or v_local::time >= '17:00');
    continue when mailbox_used_today(m.id, p_now) >= m.cap;
    continue when domain_used_today(m.id, p_now) >= domain_cap();
    v_last := mailbox_last_send(m.id);
    continue when v_last is not null and v_last > p_now + interval '15 minutes';
    v_r := case when v_ov then 100 + random() * 80 else 240 + random() * 300 end;
    v_at := case when v_last is null or v_last <= p_now - interval '9 minutes' then p_now + make_interval(secs => v_r)
                 else greatest(p_now, v_last + make_interval(secs => v_r)) end;
    continue when not v_tsn and not v_ov and ((v_at at time zone v_tz)::date <> v_today or (v_at at time zone v_tz)::time >= '17:00');
    -- up to 10 leads are looked at per mailbox per minute; ones that can no longer be emailed are marked with the reason
    for i in 1..10 loop
      t := null;
      select c.id, c.step, c.dial_id, d.email, d.full_name, d.contact_status, tp.subject, tp.email_1, tp.email_2,
             s1.message_id as m1, s1.thread_id as th1, s1.sent_at as sent1
        into t
        from call_emails c join dials d on d.id = c.dial_id join dial_lists l on l.id = d.list_id
             join call_email_templates tp on tp.list_id = d.list_id and tp.approved_at is not null
             left join call_emails s1 on s1.dial_id = c.dial_id and s1.step = 1 and c.step = 2
       where c.caller_id = m.owner_id and c.status = 'waiting' and (c.due_at <= p_now or v_tsn)
         and l.deleted_at is null and l.send_paused_reason is null
         and (l.mandate is null or m.mandate is null or l.mandate = m.mandate)
         and d.mv_result = 'ok' and d.mv_checked_at > p_now - interval '30 days'
         and (v_tsn or v_ov or public.recipient_window_ok(coalesce(d.tz, m.tz), v_at))
         and (c.step = 1 or (s1.status = 'sent' and s1.account_id = m.id and s1.message_id is not null and m.inbox_ok
                             and (v_tsn or s1.sent_at < p_now - interval '20 hours')))
       order by c.step desc, c.due_at desc                                       -- freshest calls first: a late "I tried you" email reads wrong
       limit 1 for update of c skip locked;
      exit when t.id is null;
      v_why := case when t.contact_status not in ('no_response', 'uncontacted') then 'Lead status changed' else call_email_block(t.dial_id, m.owner_id) end;
      if v_why is null and exists (select 1 from email_messages e where e.sent_at > p_now - interval '30 days'
            and (e.thread_id is distinct from t.th1 or t.th1 is null)
            and ((e.direction = 'inbound' and lower(e.from_address) = lower(t.email))
              or (e.direction = 'outbound' and e.to_addresses @> jsonb_build_array(jsonb_build_object('address', lower(t.email)))))) then
        v_why := 'Already emailing with this person';
      end if;
      v_f := call_email_fields(t.dial_id, m.owner_id);
      v_subject := call_email_render(t.subject, v_f);
      v_body := call_email_render(case when t.step = 1 then t.email_1 else t.email_2 end, v_f);
      if v_why is null and (v_subject is null or v_body is null) then
        select 'Missing on this lead: ' || string_agg(replace(k, '_', ' '), ', ') into v_why
          from jsonb_each_text(v_f) x(k, v) where v is null and (t.subject || t.email_1 || t.email_2) ~ ('\{\{\s*' || k || '\s*\}\}');
        v_why := coalesce(v_why, 'Could not fill in the email');
      end if;
      if v_why is not null then
        update call_emails set status = 'skipped', reason = v_why, updated_at = now() where id = t.id; continue;
      end if;
      begin
        insert into scheduled_emails (created_by, account_id, dial_id, recipient_name, to_address, subject, body_text, in_reply_to, thread_id, send_at, status)
        values (m.owner_id, m.id, t.dial_id, t.full_name, t.email, case when t.step = 2 then 'Re: ' else '' end || v_subject, v_body, t.m1, t.th1, v_at, 'pending')
        returning id into v_sid;
      exception when others then
        update call_emails set reason = left(sqlerrm, 200), updated_at = now() where id = t.id; exit;    -- e.g. today's limit reached meanwhile
      end;
      update call_emails set status = 'queued', reason = null, account_id = m.id, scheduled_email_id = v_sid, to_address = lower(t.email),
             attempts = attempts + 1, updated_at = now() where id = t.id;
      n := n + 1; exit;
    end loop;
  end loop;
  return n;
end $$;

create or replace function public.call_email_dispatch_safe() returns int language plpgsql security definer set search_path to 'public' as $$
begin return call_email_dispatch(now());
exception when others then raise warning 'call_email_dispatch: %', sqlerrm; return -1; end $$;

create or replace function public.call_email_sched_sync() returns trigger
language plpgsql security definer set search_path to 'public' as $$
declare c call_emails; m record;
begin
  if new.status is not distinct from old.status or new.dial_id is null then return new; end if;
  select * into c from call_emails where scheduled_email_id = new.id;
  if c.id is null then return new; end if;
  if new.status = 'sent' then
    select message_id, thread_id into m from email_messages where id = new.sent_message_id;
    if m.message_id is null then
      select message_id, thread_id into m from email_messages where scheduled_id = new.id and direction = 'outbound' order by created_at limit 1; end if;
    update call_emails set status = 'sent', reason = null, sent_at = coalesce(new.sent_at, now()), message_id = m.message_id, thread_id = m.thread_id, updated_at = now() where id = c.id;
  elsif new.status = 'unknown' then
    update call_emails set status = 'failed', reason = 'Send result unknown: check the Sent folder', updated_at = now() where id = c.id;
  elsif new.status = 'failed' and c.status = 'queued' then
    if coalesce(new.error,'') ~* '^(mailbox paused|login failed)|daily limit' then
      update call_emails set status = 'waiting', scheduled_email_id = null, reason = new.error, attempts = greatest(0, attempts - 1), due_at = now() + interval '30 minutes', updated_at = now() where id = c.id;
    elsif c.attempts >= 3 then
      update call_emails set status = 'failed', reason = left(coalesce(new.error, 'Send failed'), 300), updated_at = now() where id = c.id;
    else
      update call_emails set status = 'waiting', scheduled_email_id = null, reason = new.error, due_at = now() + interval '30 minutes', updated_at = now() where id = c.id;
    end if;
  elsif new.status = 'cancelled' and c.status = 'queued' then
    update call_emails set status = 'cancelled', reason = coalesce(new.error, 'Cancelled'), updated_at = now() where id = c.id;
  end if;
  return new;
end $$;
drop trigger if exists call_email_sched_sync on public.scheduled_emails;
create trigger call_email_sched_sync after update of status on public.scheduled_emails for each row execute function public.call_email_sched_sync();

-- ---------- replies and bounces ----------
create or replace function public.call_email_on_message() returns trigger
language plpgsql security definer set search_path to 'public' as $$
declare r record; v_from text := lower(btrim(coalesce(new.from_address, ''))); v_dom text := email_domain(v_from); v_txt text; v_hard boolean; v_stop boolean;
begin
  if new.direction is distinct from 'inbound' then return new; end if;
  if v_from ~ '^(mailer-daemon|postmaster|mail-daemon)@' or coalesce(new.subject,'') ~* '(undeliver|delivery status notification|delivery has failed|returned mail|failure notice)' then
    if coalesce(new.subject,'') ~* '\(delay\)|delivery delay|delayed|warning: (message )?could not be delivered|not yet (been )?delivered'
       or coalesce(new.body_text,'') ~* '(will (keep|continue) (to )?(try|retry|attempt)|still (be )?trying to deliver|delivery (has been |is )?delayed|no action is (required|needed))' then return new; end if;
    v_txt := lower(coalesce(new.body_text,'') || ' ' || coalesce(new.subject,''));
    v_hard := bounce_is_hard(new.subject, new.body_text);
    for r in select id, dial_id, to_address from call_emails where account_id = new.account_id and status in ('queued','sent')
                and bounced_at is null and to_address is not null and position(to_address in v_txt) > 0 loop
      update call_emails set bounced_at = now(), bounce_kind = case when v_hard then 'hard' else 'soft' end, reason = 'Email bounced', updated_at = now() where id = r.id;
      perform call_email_cancel(r.dial_id, 'Email 1 bounced');
      if v_hard then perform suppress_email_internal(r.to_address, 'Hard bounce', 'bounce', null); end if;
    end loop;
    return new;
  end if;
  if coalesce(new.is_auto_reply, false) then return new; end if;
  v_stop := reply_wants_stop(new.subject, new.body_text);
  for r in select id, dial_id, to_address from call_emails where status in ('queued','sent') and (
              to_address = v_from or (new.thread_id is not null and thread_id = new.thread_id) or (new.in_reply_to is not null and message_id = new.in_reply_to)
              or (account_id = new.account_id and v_dom <> '' and email_domain(to_address) = v_dom and not dedup_domain_exempt(v_dom)
                  and split_part(v_from, '@', 1) !~ '^(no[-_.]?reply|do[-_.]?not[-_.]?reply|quarantine|abuse|security|bounces?|notifications?|alerts?|system|spam|helpdesk)([-_.+0-9]|$)')) loop
    update call_emails set replied_at = coalesce(replied_at, now()), updated_at = now() where id = r.id;
    perform call_email_cancel(r.dial_id, 'They replied');
    if v_stop then perform suppress_email_internal(r.to_address, 'Asked to stop / unsubscribe', 'reply', null); end if;
  end loop;
  return new;
exception when others then raise warning 'call_email_on_message: %', sqlerrm; return new;    -- never lose an incoming email
end $$;
drop trigger if exists call_email_on_message on public.email_messages;
create trigger call_email_on_message after insert on public.email_messages for each row execute function public.call_email_on_message();

-- bounce guard: count these sends too
create or replace function public.bounce_guard_sends() returns table (acct uuid, list_id uuid, sent_at timestamptz, bounced boolean)
language sql stable security definer set search_path to 'public' as $$
  select d.sender_account_id, t.list_id, t.completed_at, d.bounced_at is not null and (coalesce(d.bounce_kind, 'hard') = 'hard' or d.soft_bounces >= 2)
    from sequence_tasks t join dials d on d.id = t.dial_id
   where t.kind = 'email' and t.status = 'done' and t.completed_at > now() - interval '7 days'
  union all
  select c.account_id, c.list_id, c.sent_at, c.bounced_at is not null and coalesce(c.bounce_kind, 'hard') = 'hard'
    from call_emails c where c.step = 1 and c.status = 'sent' and c.sent_at > now() - interval '7 days' $$;

create or replace function public.check_bounce_rates() returns integer
language plpgsql security definer set search_path to 'public' as $$
declare r record; n int := 0;
begin
  -- Mailbox rules: a new mailbox pauses early (>= 3 counted bounces in under 20 sends, or > 10% from 10 sends); then > 3% from 20 sends.
  for r in
    with x as (select s.acct, count(*) as sent, count(*) filter (where s.bounced) as bounced
                 from bounce_guard_sends() s join email_accounts a on a.id = s.acct
                where s.sent_at > coalesce(a.bounce_check_from, '-infinity'::timestamptz) group by s.acct)
    select * from x where (sent < 20 and bounced >= 3) or (sent >= 10 and bounced::numeric / sent > 0.10) or (sent >= 20 and bounced::numeric / sent > 0.03)
  loop
    update email_accounts set send_paused_reason = 'Auto-paused: bounce rate ' || round(100.0 * r.bounced / r.sent, 1) || '% (' || r.bounced || ' of ' || r.sent || ' sends bounced)'
     where id = r.acct and coalesce(send_paused_reason, '') = '';
    if found then n := n + 1; end if;
  end loop;
  for r in
    with x as (select s.list_id, count(*) as sent, count(*) filter (where s.bounced) as bounced
                 from bounce_guard_sends() s join dial_lists l on l.id = s.list_id
                where l.deleted_at is null and s.sent_at > coalesce(l.bounce_check_from, '-infinity'::timestamptz) group by s.list_id)
    select * from x where (sent < 20 and bounced >= 3) or (sent >= 10 and bounced::numeric / sent > 0.10) or (sent >= 20 and bounced::numeric / sent > 0.03)
  loop
    update dial_lists set send_paused_reason = 'Auto-paused: bounce rate ' || round(100.0 * r.bounced / r.sent, 1) || '% (' || r.bounced || ' of ' || r.sent || ' sends bounced)'
     where id = r.list_id and send_paused_reason is null;
    if found then n := n + 1; end if;
  end loop;
  return n;
end $$;

-- ---------- admin screens ----------
create or replace function public.call_email_overview() returns table (list_id uuid, list_name text, owner_name text, mandate text, leads bigint, with_email bigint,
  state text, waiting bigint, sent_1 bigint, sent_2 bigint, replied bigint, bounced bigint, skipped bigint)
language plpgsql stable security definer set search_path to 'public' as $$
begin
  if not is_admin() then raise exception 'Admins only'; end if;
  return query
  with dl as (select d.list_id lid, count(*) n, count(*) filter (where coalesce(d.email,'') <> '') e from dials d group by 1),
       ce as (select c.list_id lid, count(*) filter (where c.status in ('waiting','queued')) w, count(*) filter (where c.status='sent' and c.step=1) s1,
                     count(*) filter (where c.status='sent' and c.step=2) s2, count(distinct c.dial_id) filter (where c.replied_at is not null) rp,
                     count(distinct c.dial_id) filter (where c.bounced_at is not null) b, count(*) filter (where c.status in ('skipped','expired','failed')) sk
                from call_emails c group by 1)
  select l.id, l.name, p.full_name, l.mandate, coalesce(dl.n,0), coalesce(dl.e,0),
         case when t.list_id is null then 'none' when t.approved_at is null then 'draft' else 'on' end,
         coalesce(ce.w,0), coalesce(ce.s1,0), coalesce(ce.s2,0), coalesce(ce.rp,0), coalesce(ce.b,0), coalesce(ce.sk,0)
    from dial_lists l left join profiles p on p.id = l.created_by left join call_email_templates t on t.list_id = l.id
         left join dl on dl.lid = l.id left join ce on ce.lid = l.id
   where l.deleted_at is null order by (t.approved_at is not null) desc, (t.list_id is not null) desc, l.created_at desc;
end $$;

create or replace function public.save_call_email_template(p_list uuid, p_subject text, p_email_1 text, p_email_2 text) returns text[]
language plpgsql security definer set search_path to 'public' as $$
declare s text := btrim(coalesce(p_subject,'')); a text := btrim(replace(coalesce(p_email_1,''), E'\r', '')); b text := btrim(replace(coalesce(p_email_2,''), E'\r', ''));
begin
  if not is_admin() then raise exception 'Admins only'; end if;
  insert into call_email_templates as t (list_id, subject, email_1, email_2, updated_by) values (p_list, s, a, b, auth.uid())
  on conflict (list_id) do update set subject = s, email_1 = a, email_2 = b, updated_at = now(), updated_by = auth.uid(),
     approved_at = case when (t.subject, t.email_1, t.email_2) = (s, a, b) then t.approved_at end,       -- any change needs a new approval
     approved_by = case when (t.subject, t.email_1, t.email_2) = (s, a, b) then t.approved_by end;
  return call_email_lint(s, a, b);
end $$;

create or replace function public.approve_call_email_template(p_list uuid, p_on boolean) returns void
language plpgsql security definer set search_path to 'public' as $$
declare t call_email_templates; e text[]; r record;
begin
  if not is_admin() then raise exception 'Admins only'; end if;
  select * into t from call_email_templates where list_id = p_list for update;
  if t.list_id is null then raise exception 'Write the emails first'; end if;
  if p_on then
    e := call_email_lint(t.subject, t.email_1, t.email_2);
    if array_length(e, 1) > 0 then raise exception '%', array_to_string(e, ' '); end if;
    update call_email_templates set approved_at = now(), approved_by = auth.uid() where list_id = p_list;
  else
    update call_email_templates set approved_at = null, approved_by = null where list_id = p_list;
    for r in select distinct dial_id from call_emails where list_id = p_list and status in ('waiting','queued') loop
      perform call_email_cancel(r.dial_id, 'After-call emails were turned off'); end loop;
  end if;
end $$;

create or replace function public.preview_call_email(p_list uuid, p_subject text, p_email_1 text, p_email_2 text) returns jsonb
language plpgsql stable security definer set search_path to 'public' as $$
declare v jsonb;
begin
  if not is_admin() then raise exception 'Admins only'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('lead', x.company_name, 'subject', call_email_render(p_subject, f), 'email_1', call_email_render(p_email_1, f),
           'email_2', call_email_render(p_email_2, f))), '[]') into v
    from (select d.company_name, call_email_fields(d.id, d.created_by) f from dials d
           where d.list_id = p_list and coalesce(d.email,'') <> '' order by md5(d.id::text) limit 3) x;
  return jsonb_build_object('errors', to_jsonb(call_email_lint(p_subject, p_email_1, p_email_2)), 'samples', v);
end $$;

revoke execute on function public.call_email_fields(uuid,uuid), public.call_email_block(uuid,uuid), public.call_email_on_call(), public.call_email_cancel(uuid,text),
  public.call_email_on_dial(), public.call_emails_to_verify(int), public.call_email_request_verify(timestamptz), public.call_email_dispatch(timestamptz),
  public.call_email_dispatch_safe(), public.call_email_sched_sync(), public.call_email_on_message(), public.bounce_guard_sends(), public.check_bounce_rates()
  from public, anon, authenticated;
grant execute on function public.call_emails_to_verify(int) to service_role;
revoke execute on function public.call_email_overview(), public.save_call_email_template(uuid,text,text,text), public.approve_call_email_template(uuid,boolean),
  public.preview_call_email(uuid,text,text,text) from public, anon;
grant execute on function public.call_email_overview(), public.save_call_email_template(uuid,text,text,text), public.approve_call_email_template(uuid,boolean),
  public.preview_call_email(uuid,text,text,text) to authenticated;

-- same job as the campaign sender, one after the other, so the two never put emails too close together on one mailbox
select cron.schedule('sequence-dispatch', '* * * * *', 'select public.sequence_dispatch(); select public.call_email_dispatch_safe();');
