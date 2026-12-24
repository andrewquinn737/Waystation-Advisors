"""Emails after unanswered mobile calls: email 1 after the first unanswered mobile call, email 2 (same thread, same mailbox) after the
next one on a later day; every skip/stop rule. Rollback-only: one DO block that raises its results at the end."""
import sb, re, json
SQL = r"""
do $$
declare ow uuid; lst uuid; mb uuid; r jsonb := '{}'; v_now timestamptz; tz text; i int; k text; ids jsonb := '{}'; d uuid; c uuid; x record; sid uuid; mid uuid; v text; e text[];
  labels text[] := array['A','B','C','D','E','F','G','H','I','J','K','L'];
begin
  select id into ow from auth.users where email = 'test.caleb.hong@example.com';
  tz := person_tz(ow);
  -- next business day at 11:00 for the sender
  v_now := (date_trunc('day', now() at time zone tz) + interval '1 day 11 hours') at time zone tz;
  while not is_business_day((v_now at time zone tz)::date) loop v_now := v_now + interval '1 day'; end loop;
  insert into dial_lists (name, created_by, dial_type, status) values ('CE_T', ow, 'seller', 'current') returning id into lst;
  insert into email_accounts (owner_id, label, email_address, imap_host, smtp_host, username, last_synced_at, sync_enabled)
  values (ow, 'CE', 'ce-mbx@wsignal-cetest.com', 'imap.example.com', 'smtp.example.com', 'ce', v_now, true) returning id into mb;
  update email_accounts set send_paused_reason = 'test' where owner_id = ow and id <> mb;
  foreach k in array labels loop
    insert into dials (list_id, created_by, full_name, company_name, mobile_phone, email, contact_status, tz, mv_result, mv_checked_at)
    values (lst, ow, case k when 'J' then 'J. Smith' else 'DR. MIKE ' || k || 'STONE' end, 'CE ' || k || 'STONE FAB, LLC', '+1555555' || lpad((200 + ascii(k))::text, 4, '0'),
            case k when 'D' then null else 'mike@ce' || lower(k) || 'stonefab.com' end, 'uncontacted', tz, case k when 'E' then 'invalid' when 'K' then null else 'ok' end, case k when 'K' then null else now() end)
    returning id into d;
    ids := ids || jsonb_build_object(k, d);
  end loop;
  -- 0. no approved template: nothing happens
  insert into calls (user_id, dial_id, list_id, to_number, direction, mode, started_at, call_outcome, dial_method) values (ow, (ids->>'A')::uuid, lst, '+15555550265', 'outbound', 'native', now(), 'no_response', 'mobile') returning id into c;
  r := r || jsonb_build_object('no_template', (select count(*) from call_emails where list_id = lst));
  delete from calls where id = c;
  -- wording checks
  e := call_email_lint('Hi {{first_name}}', E'Hi {{first_name}},\n\nI tried your cell — see www.x.com {{bogus}}', E'Hi,\n\nText\n\n{{sender_first_name}}');
  r := r || jsonb_build_object('lint_bad', array_length(e, 1), 'lint_ok', coalesce(array_length(call_email_lint('{{company}}', E'Hi {{first_name}},\n\nI tried your cell.\n\nBest,\n{{sender_first_name}}', E'Hi {{first_name}},\n\nTrying once more.\n\nBest,\n{{sender_first_name}}'), 1), 0));
  insert into call_email_templates (list_id, subject, email_1, email_2, approved_at) values (lst, '{{company}}', E'Hi {{first_name}},\n\nI tried your cell.\n\nBest,\n{{sender_first_name}}', E'Hi {{first_name}},\n\nTrying once more.\n\nBest,\n{{sender_first_name}}', now());
  -- 1. calls: A..F mobile, G company line only, H answered, two rings on A
  foreach k in array array['A','A','B','C','D','E','F','J','K','L'] loop
    insert into calls (user_id, dial_id, list_id, to_number, direction, mode, started_at, call_outcome, dial_method)
      values (ow, (ids->>k)::uuid, lst, '+1555555' || lpad((200 + ascii(k))::text, 4, '0'), 'outbound', 'native', now(), null, 'mobile') returning id into c;
    update calls set call_outcome = 'no_response' where id = c;
  end loop;
  insert into calls (user_id, dial_id, list_id, to_number, direction, mode, started_at, call_outcome, dial_method) values (ow, (ids->>'G')::uuid, lst, '+15555560271', 'outbound', 'native', now(), 'no_response', 'company');
  insert into calls (user_id, dial_id, list_id, to_number, direction, mode, started_at, call_outcome, dial_method) values (ow, (ids->>'H')::uuid, lst, '+15555550272', 'outbound', 'native', now(), 'not_interested', 'mobile');
  update dials set contact_status = 'no_response' where list_id = lst and id not in ((ids->>'G')::uuid, (ids->>'H')::uuid);
  update dials set contact_status = 'not_interested' where id = (ids->>'C')::uuid;     -- changed their mind later
  perform suppress_email_internal('mike@cefstonefab.com', 't', 'manual', null);
  r := r || jsonb_build_object('rows_A', (select count(*) from call_emails where dial_id = (ids->>'A')::uuid), 'G', (select count(*) from call_emails where dial_id = (ids->>'G')::uuid),
       'H', (select count(*) from call_emails where dial_id = (ids->>'H')::uuid), 'D', (select reason from call_emails where dial_id = (ids->>'D')::uuid),
       'C', (select status || ':' || reason from call_emails where dial_id = (ids->>'C')::uuid));
  -- 2. grace: nothing goes out in the first minutes; not at night
  r := r || jsonb_build_object('verify_K', (select count(*) from call_emails_to_verify(100) where dial_id = (ids->>'K')::uuid));
  update call_emails set due_at = v_now + interval '1 minute', expires_at = v_now + interval '30 days' where list_id = lst;
  r := r || jsonb_build_object('grace', call_email_dispatch(v_now));
  update call_emails set due_at = v_now - interval '1 minute' where list_id = lst;
  if not test_send_now_on() then r := r || jsonb_build_object('night', call_email_dispatch(v_now + interval '12 hours')); else r := r || '{"night":0}'; end if;
  -- 3. day 1 sends, one per mailbox per pass
  for i in 1..12 loop
    perform call_email_dispatch(v_now);
    update scheduled_emails s set send_at = v_now - interval '20 minutes' where s.account_id = mb and s.status = 'pending' ;
    if i = 1 then r := r || jsonb_build_object('pass1', (select count(*) from call_emails where list_id = lst and status = 'queued')); end if;
  end loop;
  r := r || jsonb_build_object('state', (select jsonb_object_agg(l.k, c2.status || coalesce(':' || c2.reason, '')) from (select key k, value v from jsonb_each_text(ids)) l join call_emails c2 on c2.dial_id = l.v::uuid and c2.step = 1));
  select s.* into x from scheduled_emails s join call_emails c3 on c3.scheduled_email_id = s.id where c3.dial_id = (ids->>'A')::uuid;
  r := r || jsonb_build_object('subject', x.subject, 'body', x.body_text, 'mailbox_ok', x.account_id = mb, 'by_ok', x.created_by = ow);
  -- 4. A, B, L sent
  foreach k in array array['A','B','L'] loop
    select scheduled_email_id into sid from call_emails where dial_id = (ids->>k)::uuid;
    insert into email_messages (account_id, direction, from_address, to_addresses, subject, message_id, thread_id, sent_at, scheduled_id, created_by)
    select mb, 'outbound', 'ce-mbx@wsignal-cetest.com', jsonb_build_array(jsonb_build_object('address', to_address)), subject, '<ce-' || k || '@t>', gen_random_uuid(), now() - interval '2 days', sid, ow from scheduled_emails where id = sid returning id into mid;
    update scheduled_emails set status = 'sent', sent_at = now() - interval '2 days', sent_message_id = mid where id = sid;
  end loop;
  update call_emails set call_day = call_day - 2 where list_id = lst;
  -- 5. B replies, L bounces, then day 2 calls
  insert into email_messages (account_id, direction, from_address, subject, body_text, sent_at) values (mb, 'inbound', 'mike@cebstonefab.com', 'Re: CE', 'Please remove me from your list', now());
  insert into email_messages (account_id, direction, from_address, subject, body_text, sent_at) values (mb, 'inbound', 'mailer-daemon@googlemail.com', 'Delivery Status Notification (Failure)', 'Final-Recipient: rfc822; mike@celstonefab.com
Status: 5.1.1 Address not found', now());
  r := r || jsonb_build_object('B_stop', is_suppressed('mike@cebstonefab.com'), 'L_bounce', (select bounce_kind from call_emails where dial_id = (ids->>'L')::uuid), 'L_supp', is_suppressed('mike@celstonefab.com'));
  foreach k in array array['A','B','L'] loop
    insert into calls (user_id, dial_id, list_id, to_number, direction, mode, started_at, call_outcome, dial_method)
      values (ow, (ids->>k)::uuid, lst, '+1555555' || lpad((200 + ascii(k))::text, 4, '0'), 'outbound', 'native', now(), 'no_response', 'mobile');
  end loop;
  r := r || jsonb_build_object('step2', (select string_agg(l.key, ',') from jsonb_each_text(ids) l join call_emails c2 on c2.dial_id = l.value::uuid and c2.step = 2));
  update call_emails set due_at = v_now - interval '1 minute', expires_at = v_now + interval '9 days' where list_id = lst and step = 2;
  update scheduled_emails set send_at = v_now - interval '20 minutes' where account_id = mb;
  perform call_email_dispatch(v_now);
  select s.* into x from scheduled_emails s join call_emails c3 on c3.scheduled_email_id = s.id where c3.dial_id = (ids->>'A')::uuid and c3.step = 2;
  r := r || jsonb_build_object('s2_subject', x.subject, 's2_reply_to', x.in_reply_to, 's2_thread', x.thread_id is not null, 's2_mailbox', x.account_id = mb);
  -- 6. a third call does nothing; interest cancels what is queued
  insert into calls (user_id, dial_id, list_id, to_number, direction, mode, started_at, call_outcome, dial_method) values (ow, (ids->>'A')::uuid, lst, '+15555550265', 'outbound', 'native', now(), 'no_response', 'mobile');
  update dials set contact_status = 'callback_interested' where id = (ids->>'A')::uuid;
  select c2.status || '/' || s.status into v from call_emails c2 join scheduled_emails s on s.id = c2.scheduled_email_id or (s.dial_id = c2.dial_id and s.in_reply_to is not null) where c2.dial_id = (ids->>'A')::uuid and c2.step = 2 limit 1;
  r := r || jsonb_build_object('rows_A_end', (select count(*) from call_emails where dial_id = (ids->>'A')::uuid), 'cancel', v);
  -- 7. bounce guard counts these sends; turning off clears what is waiting
  update call_emails set bounced_at = now(), bounce_kind = 'hard', status = 'sent', sent_at = now(), account_id = mb where list_id = lst and step = 1 and dial_id in ((ids->>'A')::uuid, (ids->>'B')::uuid, (ids->>'L')::uuid);
  perform check_bounce_rates();
  r := r || jsonb_build_object('guard_mailbox', (select send_paused_reason from email_accounts where id = mb), 'guard_list', (select send_paused_reason from dial_lists where id = lst));
  raise exception 'RESULT %', r::text;
end $$;
"""
def run():
    try: sb.test_sql(SQL)
    except RuntimeError as e:
        s = str(e)
        if "RESULT" not in s: raise SystemExit("FAIL: " + s[:900])
        s = s[s.find("RESULT ") + 7:]
        for un in (lambda t: t, lambda t: json.loads('"' + t + '"', strict=False)):
            for end in [m.start() + 1 for m in re.finditer(r"\}", s)][::-1]:
                try: return json.loads(un(s[:end]), strict=False)
                except Exception: pass
        raise SystemExit("FAIL: unreadable " + s[:900])
    raise SystemExit("FAIL: block did not raise")
r = run(); n = ok = 0
def t(name, cond, got=None):
    global n, ok
    n += 1; ok += bool(cond); print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  got {got!r}"))
st = r.get("state") or {}
t("no template on the list: no email", r["no_template"] == 0, r["no_template"])
t("bad wording is refused, good wording passes", r["lint_bad"] >= 4 and r["lint_ok"] == 0, (r["lint_bad"], r["lint_ok"]))
t("two rings on one day = one email", r["rows_A"] == 1, r["rows_A"])
t("company-line call: no email", r["G"] == 0, r["G"]); t("answered call: no email", r["H"] == 0, r["H"])
t("no address: skipped with a reason", "No email" in (r["D"] or ""), r["D"])
t("status changed later: cancelled", (r["C"] or "").startswith("cancelled"), r["C"])
t("unchecked address is queued for checking", r["verify_K"] == 1, r["verify_K"])
t("waits after the call", r["grace"] == 0, r["grace"]); t("nothing at night", r["night"] == 0, r["night"])
t("one email per mailbox per minute", r["pass1"] == 1, r["pass1"])
t("good leads queued", st.get("A") == st.get("B") == st.get("L") == "queued", st)
t("bad address skipped", "Address check" in st.get("E", ""), st.get("E")); t("do-not-email skipped", st.get("F", "").startswith("skipped"), st.get("F"))
t("unchecked address never sends", st.get("K", "").startswith("waiting"), st.get("K"))
t("missing first name skipped, not sent with a gap", "first name" in st.get("J", ""), st.get("J"))
t("names tidied", r["subject"] == "CE Astone Fab" and r["body"].startswith("Hi Mike,"), (r["subject"], r["body"][:30]))
t("sent from the caller's own mailbox", r["mailbox_ok"] and r["by_ok"])
t("'remove me' reply is honoured", r["B_stop"]); t("bounce recorded and blocked", r["L_bounce"] == "hard" and r["L_supp"], r["L_bounce"])
t("email 2 only for the lead with no reply or bounce", r["step2"] == "A", r["step2"])
t("email 2 is in the same thread and mailbox", (r["s2_subject"] or "").startswith("Re: ") and r["s2_reply_to"] == "<ce-A@t>" and r["s2_thread"] and r["s2_mailbox"], r["s2_subject"])
t("a third call sends nothing", r["rows_A_end"] == 2, r["rows_A_end"]); t("interest cancels the queued email", r["cancel"] == "cancelled/cancelled", r["cancel"])
t("bounce guard pauses mailbox and list", "Auto-paused" in (r["guard_mailbox"] or "") and "Auto-paused" in (r["guard_list"] or ""), r["guard_mailbox"])
print(f"{ok}/{n} passed"); raise SystemExit(ok != n)
