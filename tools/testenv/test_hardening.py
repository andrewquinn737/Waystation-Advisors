"""Hardening suite (20261124_hardening.sql + edge functions) on the TEST project.
Setup and the clock-driven dispatcher run as the database owner; what people do goes through the real API with their login.
Sections: 1 anonymous access / null-safe guards, 2 mailbox-admin, 3 duplicate-send protection, 4 suppression + dedup,
5 time zones + caps + ramp, 6 bounce auto-pause, 7 SMTP auth failure + header injection, 8 list/lead deletion, 9 Vault.
Run: python3 test_hardening.py"""
import sys, sb, json, os, uuid, hashlib, time, traceback, urllib.request, urllib.error, urllib.parse
import test_sequences as T
from test_sequences import q, uid, lit, make_list, COPY, gate, start, seed_mv, login, api, rpc, CALEB, GAVIN, ADMIN, URL, ANON, SEC, LEAD_A, LEAD_B

results = []
def check(name, cond, detail=""):
    results.append(bool(cond)); print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {str(detail)[:400]}"))

SRK = SEC["service_role"]
INTERN = "jordan.intern@example.com"
OWNER = T.LEAD_B      # dispatcher-driven scenarios run as this team lead (no mailboxes of its own: only this suite's temp boxes), so other suites' mailboxes/leads cannot interfere
KEY = SEC["mailbox_admin_api_key"]
TAG = uuid.uuid4().hex[:6]
FN_MA = URL + "/functions/v1/mailbox-admin"

def http(method, url, body=None, headers=None, raw=None, timeout=120):
    r = urllib.request.Request(url, method=method, data=raw if raw is not None else (None if body is None else json.dumps(body).encode()),
                               headers={"Content-Type": "application/json", **(headers or {})})
    try:
        with urllib.request.urlopen(r, timeout=timeout) as f: txt = f.read().decode(); code = f.status
    except urllib.error.HTTPError as e: txt = e.read().decode(); code = e.code
    try: return code, json.loads(txt)
    except Exception: return code, txt

def anon_rpc(fn, args=None):
    return http("POST", URL + f"/rest/v1/rpc/{fn}", args or {}, {"apikey": ANON, "Authorization": "Bearer " + ANON})

def ma(body, who="admin", raw=None, headers=None):
    h = dict(headers or {})
    if who == "admin": h["Authorization"] = "Bearer " + login(ADMIN)
    elif who == "intern": h["Authorization"] = "Bearer " + login(INTERN)
    elif who == "key": h["x-admin-api-key"] = KEY
    elif who == "badkey": h["x-admin-api-key"] = "nope"
    return http("POST", FN_MA, body, h, raw)

def fn_user(name, body, email=CALEB):
    return http("POST", URL + f"/functions/v1/{name}", body, {"apikey": ANON, "Authorization": "Bearer " + login(email)})

def raises(sql, needle=None):
    try: q(sql); return False
    except RuntimeError as e: return needle is None or needle.lower() in str(e).lower()

def seed_mv(email, result="ok"):
    # own source tag: other suites' cleanups delete source='test' and @example.com rows
    q(f"insert into email_verifications (email, result, checked_at, source) values ({lit(email.lower())}, {lit(result)}, now(), 'hardtest') on conflict (email) do update set result=excluded.result, checked_at=excluded.checked_at")

def park():
    """Cancel every pending task of the dispatcher owner so earlier scenarios' leads cannot take the mailbox's slot."""
    q(f"update sequence_tasks set status='cancelled' where owner_id='{uid(OWNER)}' and status in ('pending','queued') and list_id in (select id from dial_lists where name like 'TEST-HARD {TAG} %')")

def sha(t): return hashlib.sha256(t.encode()).hexdigest()
def mid(): return f"<hard-{TAG}-{uuid.uuid4().hex[:10]}@x>"
def tmp_box(owner, domain, limit=None, ramp=None, smtp=("smtp.example.com", 465), password="Fake-Pass-9z!"):
    addr = f"hard-{uuid.uuid4().hex[:6]}@{domain}"
    bid = q(f"""insert into email_accounts (owner_id, label, email_address, username, imap_host, imap_port, smtp_host, smtp_port, password, mandate,
                  daily_send_limit, ramp_start, source, sync_enabled)
                values ('{uid(owner)}', 'TEST-HARD-BOX-{TAG}', '{addr}', '{addr}', 'imap.example.com', 993, '{smtp[0]}', {smtp[1]}, 'x', 'data',
                  {lit(limit) if limit else 'null'}, {lit(ramp)}, 'api', false) returning id""")[0]["id"]
    q(f"select set_mailbox_password('{bid}', {lit(password)})")
    return bid, addr


def new_list(owner, leads, state=None, name=None):
    lid = make_list(owner, leads, name=name or f"TEST-HARD {TAG} {uuid.uuid4().hex[:8]}")
    rpc(owner, "seq_prepare_list", p_list_id=lid)
    if state: q(f"update dials set state={lit(state)} where list_id='{lid}'")
    return lid

def activate(owner, lid, day0, n=None):
    code, res = start(owner, lid, n)
    q(f"update dials set seq_day0='{day0}' where list_id='{lid}' and seq_state='active'")
    q(f"select seq_build_tasks(id) from dials where list_id='{lid}' and seq_state='active'")
    return res

# simulated send days must stay in the future: the real every-minute sender picks up anything already due
SIM_START = "2027-01-12"
assert time.strftime("%Y-%m-%d") < SIM_START, "move the simulated dates (2027-01-12 to 2027-03-08) forward"

def sched_count(lid):
    return q(f"select count(*) n from scheduled_emails s join sequence_tasks t on t.scheduled_email_id=s.id where t.list_id='{lid}' and s.status='pending'")[0]["n"]

def cleanup():
    # boxes left by a crashed or killed earlier run (other tag) would join the owner's pool and soak up the leads of the cap/ramp
    # scenarios; this suite's boxes only live for minutes, so anything older than an hour is debris
    q("""delete from scheduled_emails where account_id in (select id from email_accounts where label like 'TEST-HARD-BOX-%' and created_at < now() - interval '1 hour')""")
    q("""delete from email_accounts where label like 'TEST-HARD-BOX-%' and created_at < now() - interval '1 hour'""")
    # only this run's own rows (tagged): other suites and other copies of this suite share the TEST project
    q(f"""delete from scheduled_emails where dial_id in (select d.id from dials d join dial_lists l on l.id=d.list_id where l.name like 'TEST-HARD {TAG} %')
            or account_id in (select id from email_accounts where label='TEST-HARD-BOX-{TAG}') or to_address like '%{TAG}%'""")
    q(f"delete from dial_lists where name like 'TEST-HARD {TAG} %'")
    q(f"delete from email_accounts where label='TEST-HARD-BOX-{TAG}'")
    q(f"delete from email_verifications where email like '%{TAG}%'")
    q(f"delete from suppressed_emails where email like '%{TAG}%'")
    q(f"delete from suppressed_domains where domain like '%{TAG}%'")
    q(f"delete from email_messages where message_id like '<hard-{TAG}-%'")
    q("delete from app_secrets where key = 'domain_daily_cap'")
    q(f"update profiles set timezone = 'America/Denver' where id = '{uid(CALEB)}'")
    q(f"update profiles set timezone = null where id = '{uid(GAVIN)}'")

def run():
    cleanup()
    caleb_box = q(f"select id from email_accounts where owner_id='{uid(CALEB)}' order by email_address limit 1")[0]["id"]

    # ================================================================ 1. anonymous access
    print("-- 1. anonymous access")
    dummy = "00000000-0000-0000-0000-000000000001"
    for fn, args in [("start_emails", {"p_list_id": dummy}), ("approve_list_copy", {"p_list_id": dummy}),
                     ("complete_sequence_task", {"p_task_id": dummy}), ("stop_sequence", {"p_dial_id": dummy}),
                     ("seq_prepare_list", {"p_list_id": dummy}), ("email_queue_status", {"p_owner": dummy}),
                     ("trash_dial_list", {"p_list_id": dummy}), ("sequence_dispatch", {}), ("dispatch_scheduled_emails", {}),
                     ("get_mailbox_password", {"p_account": dummy}), ("set_mailbox_password", {"p_account": dummy, "p_password": "x"}),
                     ("suppress_email", {"p_email": "a@b.co"}), ("resume_sending", {"p_kind": "list", "p_id": dummy}),
                     ("create_claude_connector_token", {"p_label": "x"}), ("transfer_dial_list", {"p_list_id": dummy, "p_new_owner": dummy}),
                     ("create_notification", {"p_user_id": dummy, "p_message": "x", "p_type": "x"})]:
        code, body = anon_rpc(fn, args)
        check(f"anon cannot call {fn}", code in (401, 403, 404) and "permission denied" in json.dumps(body).lower(), (code, body))
    open_fns = {r["proname"] for r in q("select p.proname from pg_proc p where p.pronamespace='public'::regnamespace and p.prosecdef and p.prorettype <> 'trigger'::regtype and has_function_privilege('anon', p.oid, 'execute')")}
    check("only the RLS predicate helpers stay executable by anon", open_fns <= {"is_admin", "is_team_lead", "is_team_lead_of", "my_team_ids", "has_sourcing_access", "wp_key_ok"}, open_fns)
    pub = {r["proname"] for r in q("select p.proname from pg_proc p where p.pronamespace='public'::regnamespace and p.prosecdef and p.prorettype <> 'trigger'::regtype and has_function_privilege('public', p.oid, 'execute')")}
    check("PUBLIC has no execute on definer functions (beyond the helpers)", pub <= {"is_admin", "is_team_lead", "is_team_lead_of", "my_team_ids", "has_sourcing_access", "wp_key_ok"}, pub)
    code, body = anon_rpc("is_admin")
    check("anon can still evaluate the RLS predicate (null-safe false)", code == 200 and body in (False, None), (code, body))
    code, body = http("GET", URL + "/rest/v1/email_accounts?select=password&limit=1", None, {"apikey": ANON, "Authorization": "Bearer " + ANON})
    check("anon cannot read the password column", code >= 400 or body == [], (code, body))
    code, body = http("GET", URL + "/rest/v1/email_accounts?select=password&limit=1", None, {"apikey": ANON, "Authorization": "Bearer " + login(CALEB)})
    check("a signed-in user cannot read the password column either", code >= 400, (code, body))

    # null-safe guards: a call with NO signed-in user (the database owner has auth.uid() = null) is refused, never waved through
    lid_g = new_list(CALEB, [dict(email=f"hardtest-g1-{TAG}@example.com", **COPY)])
    gate(CALEB, lid_g); start(CALEB, lid_g)
    dial_g = q(f"select id from dials where list_id='{lid_g}'")[0]["id"]
    task_g = q(f"select id from sequence_tasks where dial_id='{dial_g}' limit 1")[0]["id"]
    for label, sql in [("seq_prepare_list", f"select seq_prepare_list('{lid_g}')"), ("start_emails", f"select start_emails('{lid_g}')"),
                       ("approve_list_copy", f"select approve_list_copy('{lid_g}')"), ("stop_sequence", f"select stop_sequence('{dial_g}')"),
                       ("complete_sequence_task", f"select complete_sequence_task('{task_g}')"),
                       ("email_queue_status", f"select email_queue_status('{uid(CALEB)}')"), ("trash_dial_list", f"select trash_dial_list('{lid_g}')")]:
        check(f"no signed-in user -> {label} raises (null-safe guard)", raises(sql), sql)
    check("the list was not trashed by the null-user call", q(f"select deleted_at from dial_lists where id='{lid_g}'")[0]["deleted_at"] is None)
    check("start_emails: another intern is refused (guard still works for people)", rpc(GAVIN, "start_emails", p_list_id=lid_g)[0] != 200)
    check("complete_sequence_task: another intern is refused", rpc(GAVIN, "complete_sequence_task", p_task_id=task_g)[0] != 200)
    q(f"update sequence_tasks set status='cancelled' where list_id='{lid_g}'")      # keep this lead out of the dispatcher's way
    # signup trigger still works with the function grants removed
    sr = {"apikey": SRK, "Authorization": "Bearer " + SRK}
    code, u = http("POST", URL + "/auth/v1/admin/users", {"email": f"hardtest-signup-{TAG}@example.com", "password": "Fake-Pass-9z!x", "email_confirm": True,
                   "user_metadata": {"full_name": "Hard Test"}}, sr)
    ok = code in (200, 201) and q(f"select count(*) n from profiles where id='{u.get('id')}'")[0]["n"] == 1 if isinstance(u, dict) else False
    check("signup trigger (handle_new_user) still creates the profile", ok, (code, u))
    if isinstance(u, dict) and u.get("id"):
        q(f"delete from profiles where id='{u['id']}'"); http("DELETE", URL + f"/auth/v1/admin/users/{u['id']}", None, sr)

    # ================================================================ 2. mailbox-admin
    print("-- 2. mailbox-admin")
    q("delete from mailbox_admin_audit")
    q("insert into app_secrets(key,value) values ('mailbox_host_allowlist','imap.example.com,smtp.example.com,localhost') on conflict (key) do update set value=excluded.value")
    q(f"delete from email_accounts where email_address ilike 'hardtest-mbx-{TAG}-%'")
    def mrow(i, **kw): return {"email": f"hardtest-mbx-{TAG}-{i}@example.com", "password": "Fake-Pass-9z!", "imap_host": "imap.example.com", "smtp_host": "smtp.example.com", **kw}
    code, r = ma({"action": "bulk_upsert", "mailboxes": [mrow(1), mrow(2, imap_host="imap.evil-host.test"), mrow(3, smtp_host="10.0.0.5"),
                                                         mrow(4, imap_host="localhost"), mrow(5, provider="google"), mrow(6, provider="microsoft")]})
    st = [x["status"] for x in r["results"]]
    check("allowlisted + provider presets created, others refused", st == ["created", "error", "error", "error", "created", "created"], r)
    check("not-on-allowlist host names the reason", "allowed mail server list" in r["results"][1].get("error", ""), r["results"][1])
    check("IP literal host refused", "not an IP" in r["results"][2].get("error", ""), r["results"][2])
    check("host that is private/local refused", "private" in r["results"][3].get("error", ""), r["results"][3])
    # host / port change needs the password in the same request
    code, r = ma({"action": "bulk_upsert", "mailboxes": [{"email": f"hardtest-mbx-{TAG}-1@example.com", "smtp_host": "smtp.gmail.com"}]})
    check("host change without password refused", r["results"][0]["status"] == "error" and "password" in r["results"][0]["error"], r)
    code, r = ma({"action": "bulk_upsert", "mailboxes": [{"email": f"hardtest-mbx-{TAG}-1@example.com", "smtp_port": 2525}]})
    check("port change without password refused", r["results"][0]["status"] == "error" and "password" in r["results"][0]["error"], r)
    code, r = ma({"action": "bulk_upsert", "mailboxes": [{"email": f"hardtest-mbx-{TAG}-1@example.com", "smtp_host": "smtp.gmail.com", "password": "New-Pass-1!"}]})
    check("host change WITH the password works", r["results"][0]["status"] == "updated", r)
    row = q(f"select smtp_host, password, password_secret_id from email_accounts where email_address='hardtest-mbx-{TAG}-1@example.com'")[0]
    check("host changed, plaintext column stays empty, secret stored in Vault", row["smtp_host"] == "smtp.gmail.com" and row["password"] is None and row["password_secret_id"], row)
    check("Vault returns the new password", q(f"select get_mailbox_password(id) p from email_accounts where email_address='hardtest-mbx-{TAG}-1@example.com'")[0]["p"] == "New-Pass-1!")
    code, r = ma({"action": "bulk_upsert", "mailboxes": [{"email": f"hardtest-mbx-{TAG}-1@example.com", "daily_send_limit": 9}]})
    check("update without host change needs no password", r["results"][0]["status"] == "updated", r)
    code, r = ma({"action": "update", "account_id": q(f"select id from email_accounts where email_address='hardtest-mbx-{TAG}-1@example.com'")[0]["id"], "ramp_start": "2026-12-01"})
    check("update ramp_start", code == 200 and q(f"select ramp_start::text d from email_accounts where email_address='hardtest-mbx-{TAG}-1@example.com'")[0]["d"] == "2026-12-01", r)
    check("bad ramp_start refused", ma({"action": "update", "account_id": q(f"select id from email_accounts where email_address='hardtest-mbx-{TAG}-1@example.com'")[0]["id"], "ramp_start": "soon"})[0] == 400)
    # key hashed
    secrets = {r["key"]: r["value"] for r in q("select key, value from app_secrets where key like 'mailbox_admin_api_key%'")}
    check("API key is stored only as a SHA-256 hash", "mailbox_admin_api_key" not in secrets and secrets.get("mailbox_admin_api_key_hash") == sha(KEY), list(secrets))
    check("the key still works", ma({"action": "list"}, who="key")[0] == 200)
    check("wrong key -> 401", ma({"action": "list"}, who="badkey")[0] == 401)
    check("get_api_key no longer reveals a key", ma({"action": "get_api_key"})[1].get("api_key") is None)
    check("rotate_api_key: not by key", ma({"action": "rotate_api_key"}, who="key")[0] == 403)
    check("rotate_api_key: not by intern", ma({"action": "rotate_api_key"}, who="intern")[0] == 403)
    code, r = ma({"action": "rotate_api_key"})
    new_key = r.get("api_key", "")
    check("rotate_api_key (admin) returns a new key once", code == 200 and new_key.startswith("wsk_") and len(new_key) > 40, r)
    try:
        check("old key stops working, new key works", ma({"action": "list"}, who="key")[0] == 401 and
              http("POST", FN_MA, {"action": "list"}, {"x-admin-api-key": new_key})[0] == 200)
        check("only the new hash is stored", q("select value from app_secrets where key='mailbox_admin_api_key_hash'")[0]["value"] == sha(new_key))
    finally:
        q(f"update app_secrets set value={lit(sha(KEY))} where key='mailbox_admin_api_key_hash'")    # restore the suite's key
    check("original key works again after restore", ma({"action": "list"}, who="key")[0] == 200)
    # audit
    au = q("select actor, actor_key, action, target, ip, at from mailbox_admin_audit order by id")
    acts = [a["action"] for a in au]
    check("audit: every call recorded (action, actor, time)", "bulk_upsert" in acts and "rotate_api_key" in acts and "update" in acts and all(a["actor"] and a["at"] for a in au), acts[:8])
    check("audit: failed key attempts recorded", "auth_failed" in acts, acts)
    check("audit: key actor and user actor distinguished", {a["actor_key"][:4] for a in au} >= {"key:", "user"}, {a["actor_key"] for a in au})
    check("audit: rows are not readable by users", http("GET", URL + "/rest/v1/mailbox_admin_audit?select=id", None, {"apikey": ANON, "Authorization": "Bearer " + login(ADMIN)})[0] >= 400)
    # rate limit: 60 calls / 10 min per key or user
    q("delete from mailbox_admin_audit")
    adm = uid(ADMIN)
    q(f"insert into mailbox_admin_audit (actor, actor_key, action) select '{adm}', 'user:{adm}', 'list' from generate_series(1,59)")
    check("rate limit: call number 60 still allowed", ma({"action": "list"})[0] == 200)
    code, r = ma({"action": "list"})
    check("rate limit: call number 61 -> 429", code == 429, (code, r))
    check("rate limit: the API key has its own bucket", ma({"action": "list"}, who="key")[0] == 200)
    q("delete from mailbox_admin_audit")
    # dry login test: stored (Vault) password, IMAP + SMTP login only, nothing is sent
    wa = q("select id, email_address, imap_host, smtp_host, smtp_port from email_accounts where email_address in ('austin.price@getwaystationadvisors.com','austin@getwaystationadvisors.com') order by 2 desc limit 1")
    if wa:
        code, r = ma({"action": "check_login", "account_id": wa[0]["id"]})
        check(f"dry login on a Waystation mailbox ({wa[0]['email_address']}): password came from Vault, IMAP+SMTP answered",
              code == 200 and isinstance(r.get("imap", {}).get("ok"), bool) and isinstance(r.get("smtp", {}).get("ok"), bool) and "No password" not in json.dumps(r), r)
        print(f"   (dry login result: imap={r.get('imap')} smtp={r.get('smtp')})")
    else:
        check("a Waystation mailbox exists for the dry login test", False)
    check("check_login refuses bad ids", ma({"action": "check_login", "account_id": "nope"})[0] == 400)
    q(f"delete from email_accounts where email_address ilike 'hardtest-mbx-{TAG}-%'")
    q("delete from mailbox_admin_audit")

    # ================================================================ 3. duplicate sends
    print("-- 3. duplicate sends")
    box, addr = tmp_box(OWNER, f"dup-{TAG}.example")
    lid = new_list(OWNER, [dict(email=f"hardtest-d1-{TAG}@example.com", **COPY)])
    activate(OWNER, lid, "2027-01-12")
    q(f"update dials set sender_account_id='{box}' where list_id='{lid}'")
    q("select sequence_dispatch('2027-01-12 10:00-07')")
    rows = q(f"select s.id from scheduled_emails s join sequence_tasks t on t.scheduled_email_id=s.id where t.list_id='{lid}'")
    if not rows:
        print("DEBUG", q(f"select d.seq_state, d.sender_account_id, d.copy_ok, d.tz from dials d where d.list_id='{lid}'"),
              q(f"select kind,status,due_on from sequence_tasks where list_id='{lid}'"),
              q(f"select id, owner_id, send_paused_reason, needs_assignment from email_accounts where id='{box}'"),
              q("select sequence_dispatch('2027-01-12 10:01-07') n"))
    sid = rows[0]["id"]
    check("setup: lead queued on the temp mailbox", q(f"select account_id from scheduled_emails where id='{sid}'")[0]["account_id"] == box)
    q(f"update scheduled_emails set status='sending', claimed_at = now() - interval '20 minutes' where id='{sid}'")
    q("select dispatch_scheduled_emails()")
    s = q(f"select status, error from scheduled_emails where id='{sid}'")[0]
    check("stuck in 'sending' >15 min -> 'unknown' (not failed, not retried)", s["status"] == "unknown", s)
    t = q(f"select status, last_error, attempts from sequence_tasks where scheduled_email_id='{sid}'")[0]
    check("task becomes needs-review: failed + 'Send result unknown — check Sent folder'", t["status"] == "failed" and t["last_error"] == "Send result unknown — check Sent folder", t)
    q("select dispatch_scheduled_emails()"); q("select sequence_dispatch('2027-01-12 11:00-07')")
    n = q(f"select count(*) n from scheduled_emails s join sequence_tasks t on t.dial_id=(select dial_id from sequence_tasks where scheduled_email_id='{sid}' limit 1) where s.id=t.scheduled_email_id")[0]["n"]
    check("unknown rows are never auto-retried (still one row, still unknown)", n == 1 and q(f"select status from scheduled_emails where id='{sid}'")[0]["status"] == "unknown", n)
    q(f"update scheduled_emails set status='sending', claimed_at=now() - interval '5 minutes' where id='{sid}'")
    q("select dispatch_scheduled_emails()")
    check("a 'sending' row younger than 15 min is left alone", q(f"select status from scheduled_emails where id='{sid}'")[0]["status"] == "sending")
    # idempotency in email-send
    mid1 = mid()
    q(f"""insert into email_messages (account_id, message_id, direction, from_address, to_addresses, subject, body_text, sent_at, created_by, scheduled_id, is_read)
          values ('{box}', '{mid1}', 'outbound', '{addr}', '[{{"address":"x@example.com"}}]', 's', 'b', now(), '{uid(OWNER)}', '{sid}', true)""")
    check("email_messages.scheduled_id is unique", raises(f"""insert into email_messages (account_id, message_id, direction, from_address, subject, body_text, sent_at, created_by, scheduled_id)
          values ('{box}', '{mid()}', 'outbound', '{addr}', 's', 'b', now(), '{uid(OWNER)}', '{sid}')"""))
    cron = q("select value from app_secrets where key='dispatch_cron_secret'")[0]["value"]
    hdr = {"apikey": ANON, "Authorization": "Bearer " + ANON, "x-cron-secret": cron}
    code, r = http("POST", URL + "/functions/v1/email-send", {"scheduled_id": sid}, hdr)
    check("email-send refuses to send a row that already has a stored message", code == 200 and r.get("already_sent") is True, (code, r))
    n = q(f"select count(*) n from email_messages where scheduled_id='{sid}'")[0]["n"]
    check("...and stores no second message", n == 1, n)
    time.sleep(1)
    check("...and the row is marked sent", q(f"select status from scheduled_emails where id='{sid}'")[0]["status"] == "sent", q(f"select status, error from scheduled_emails where id='{sid}'"))
    # suppressed recipient on the queue path
    sid2 = q(f"""insert into scheduled_emails (created_by, account_id, to_address, subject, body_text, send_at, status, claimed_at)
                 values ('{uid(OWNER)}', '{box}', 'hardtest-supp-{TAG}@example.com', 's', 'b', now(), 'sending', now()) returning id""")[0]["id"]
    q(f"insert into suppressed_emails (email, reason, source) values ('hardtest-supp-{TAG}@example.com', 'test', 'test')")
    code, r = http("POST", URL + "/functions/v1/email-send", {"scheduled_id": sid2}, hdr)
    check("email-send: queued send to a suppressed address is refused", code == 409 and r.get("code") == "suppressed", (code, r))
    time.sleep(1)
    check("...and the queue row is cancelled", q(f"select status from scheduled_emails where id='{sid2}'")[0]["status"] == "cancelled")
    # paused mailbox on the queue path
    q(f"update email_accounts set send_paused_reason='test pause' where id='{box}'")
    sid3 = q(f"""insert into scheduled_emails (created_by, account_id, to_address, subject, body_text, send_at, status, claimed_at)
                 values ('{uid(OWNER)}', '{box}', 'hardtest-p-{TAG}@example.com', 's', 'b', now(), 'sending', now()) returning id""")[0]["id"]
    code, r = http("POST", URL + "/functions/v1/email-send", {"scheduled_id": sid3}, hdr)
    check("email-send: a paused mailbox does not send", code == 409 and r.get("code") == "paused", (code, r))
    q(f"update email_accounts set send_paused_reason=null where id='{box}'")
    # dispatcher skips rows of paused mailboxes / paused lists
    sid4 = q(f"""insert into scheduled_emails (created_by, account_id, to_address, subject, body_text, send_at, status)
                 values ('{uid(OWNER)}', '{box}', 'hardtest-q-{TAG}@example.com', 's', 'b', now() - interval '1 minute', 'pending') returning id""")[0]["id"]
    q(f"update email_accounts set send_paused_reason='test pause' where id='{box}'")
    q("select dispatch_scheduled_emails()")
    check("dispatcher leaves a paused mailbox's pending rows alone", q(f"select status from scheduled_emails where id='{sid4}'")[0]["status"] == "pending")
    q(f"update email_accounts set send_paused_reason=null where id='{box}'")
    q(f"delete from scheduled_emails where id='{sid4}'")

    # ================================================================ 7. SMTP auth failure, header injection (before 4 to keep sections short)
    print("-- 7. SMTP auth failure + header injection")
    gbox, gaddr = tmp_box(OWNER, f"authfail-{TAG}.example", smtp=("smtp.gmail.com", 465), password="definitely-wrong-password")
    q(f"update email_accounts set imap_host='imap.gmail.com' where id='{gbox}'")
    lid = new_list(OWNER, [dict(email=f"hardtest-af-{TAG}@example.com", **COPY)])
    activate(OWNER, lid, "2027-01-13")
    q(f"update dials set sender_account_id='{gbox}' where list_id='{lid}'")
    q("select sequence_dispatch('2027-01-13 10:00-07')")
    sid = q(f"select s.id from scheduled_emails s join sequence_tasks t on t.scheduled_email_id=s.id where t.list_id='{lid}'")[0]["id"]
    q(f"update scheduled_emails set send_at = now() - interval '1 minute' where id='{sid}'")
    q("select dispatch_scheduled_emails()")
    for _ in range(40):
        s = q(f"select status, error from scheduled_emails where id='{sid}'")[0]
        if s["status"] not in ("pending", "sending"): break
        time.sleep(3)
    check("SMTP auth failure: queue row failed with 'Login failed'", s["status"] == "failed" and s["error"].startswith("Login failed"), s)
    check("SMTP auth failure: the mailbox is paused with the reason", q(f"select send_paused_reason r from email_accounts where id='{gbox}'")[0]["r"] == "Login failed — update the password")
    t = q(f"select status, attempts from sequence_tasks where list_id='{lid}' and kind='email'")[0]
    check("SMTP auth failure: the lead's attempt is not burned (task back to pending, 0 attempts)", t["status"] == "pending" and t["attempts"] == 0, t)
    check("SMTP auth failure: lead is unpinned from the dead mailbox", q(f"select sender_account_id s from dials where list_id='{lid}'")[0]["s"] is None)
    check("SMTP auth failure: password never in the stored error", "definitely-wrong" not in json.dumps(q(f"select error from scheduled_emails where id='{sid}'")))
    # header injection
    base = {"account_id": str(caleb_box), "subject": f"hardinj-{TAG}", "text": "b"}
    for label, extra in [("CR/LF in to", {"to": ["a@b.co\r\nBcc: evil@x.co"]}), ("LF in to", {"to": ["a@b.co\nBcc: evil@x.co"]}),
                         ("two recipients smuggled in one string", {"to": ["a@b.co, c@d.co"]}),
                         ("CR/LF in cc", {"to": ["a@b.co"], "cc": ["c@d.co\r\nX: 1"]}),
                         ("CR/LF in in_reply_to", {"to": ["a@b.co"], "in_reply_to": "<x@y>\r\nBcc: z@z.co"}),
                         ("CR/LF in attachment filename", {"to": ["a@b.co"], "attachments": [{"filename": "a.txt\r\nX: 1", "contentType": "text/plain", "base64": "QQ=="}]}),
                         ("quote in attachment filename", {"to": ["a@b.co"], "attachments": [{"filename": 'a".txt', "contentType": "text/plain", "base64": "QQ=="}]}),
                         ("CR/LF in attachment type", {"to": ["a@b.co"], "attachments": [{"filename": "a.txt", "contentType": "text/plain\r\nX: 1", "base64": "QQ=="}]})]:
        code, r = fn_user("email-send", {**base, **extra})
        check(f"email-send rejects {label}", code == 400, (code, r))
    n0 = q(f"select count(*) n from email_messages where subject like '%hardinj-{TAG}%'")[0]["n"]
    check("rejected injection attempts stored nothing", n0 == 0, n0)

    # ================================================================ 4. suppression + dedup
    print("-- 4. suppression + dedup")
    pos = ["Please unsubscribe me", "Remove me from your list", "stop", "STOP.", "Not interested, thanks", "We are no longer interested", "Please stop emailing me",
           "take me off your list", "do not contact me again", "Don't email me", "opt out", "leave me alone", "Unsubscribe", "never contact us again",
           "remove me from this mailing list please"]
    neg = ["Sounds good, call me Tuesday", "Who is the buyer?", "Tell me more about the offer", "Can we talk next week", "I will stop by your office on Friday",
           "Thanks for reaching out. Interested in a call.", "Please call my cell",
           "Not sure yet, ask me again in March", "What does the process look like"]
    bad_pos = [t for t in pos if not q(f"select reply_wants_stop(null, {lit(t)}) r")[0]["r"]]
    bad_neg = [t for t in neg if q(f"select reply_wants_stop(null, {lit(t)}) r")[0]["r"]]
    check("stop phrases detected", not bad_pos, bad_pos)
    check("ordinary replies not flagged", not bad_neg, bad_neg)
    check("quoted history is ignored", not q("select reply_wants_stop('Re: hello', E'Sounds good.\\n\\nOn Mon, Nov 23, Caleb wrote:\\n> reply stop to unsubscribe') r")[0]["r"])
    check("quoted lines (>) are ignored", not q("select reply_wants_stop('Re: hello', E'Great.\\n> unsubscribe here') r")[0]["r"])
    check("hard vs soft bounce classifier", q("select bounce_is_hard('Undelivered', '550 5.1.1 user unknown') a, bounce_is_hard('Undelivered', '452 4.2.2 mailbox full') b, bounce_is_hard('Undelivered', '550 5.7.1 blocked by policy') c")[0] == {"a": True, "b": False, "c": False})
    # admin-only edits
    check("intern cannot add to the suppression list", rpc(INTERN, "suppress_email", p_email="hardtest-x@example.com")[0] != 200)
    code, res = rpc(ADMIN, "suppress_email", p_email=f"HardTest-Admin-{TAG}@Example.com", p_reason="asked by phone")
    check("admin can suppress (stored lower-case, unique)", code == 200 and q(f"select count(*) n from suppressed_emails where email='hardtest-admin-{TAG}@example.com'")[0]["n"] == 1, (code, res))
    code, res = rpc(ADMIN, "suppress_email", p_email=f"hardtest-admin-{TAG}@example.com")
    check("suppressing twice is harmless", code == 200 and q(f"select count(*) n from suppressed_emails where email='hardtest-admin-{TAG}@example.com'")[0]["n"] == 1)
    check("gmail dots/plus are normalised", rpc(ADMIN, "suppress_email", p_email=f"jane.doe+hardtest{TAG}@gmail.com")[0] == 200 and
          q("select is_suppressed('janedoe@gmail.com') a, is_suppressed('JANE.DOE@gmail.com') b, is_suppressed('jane.other@gmail.com') c")[0] == {"a": True, "b": True, "c": False})
    rpc(ADMIN, "suppress_domain", p_domain=f"blocked-{TAG}.hardtest.org")
    check("suppressed domain blocks every address there", q(f"select is_suppressed('anyone@blocked-{TAG}.hardtest.org') a, is_suppressed('anyone@ok-{TAG}.hardtest.org') b")[0] == {"a": True, "b": False})
    # start_emails skips suppressed addresses
    emails = [f"hardtest-s{i}-{TAG}@example.com" for i in range(3)]
    q(f"insert into suppressed_emails (email, reason, source) values ('{emails[1]}', 'unsubscribed earlier', 'test')")
    lid = new_list(CALEB, [dict(email=e, **COPY) for e in emails])
    code, res = start(CALEB, lid)
    check("start: suppressed address -> backup, others start", code == 200 and res["started"] == 2 and res["suppressed"] == 1, res)
    d = q(f"select sequence, seq_state, seq_stop_reason from dials where list_id='{lid}' and email='{emails[1]}'")[0]
    check("start: suppressed lead is a backup number with the reason", d["sequence"] == "backup" and "suppression" in d["seq_stop_reason"], d)
    check("start: suppressed lead has no tasks", q(f"select count(*) n from sequence_tasks t join dials d on d.id=t.dial_id where d.list_id='{lid}' and d.email='{emails[1]}'")[0]["n"] == 0)
    # suppressed AFTER it started: admin RPC stops it at once; a raw table insert is caught by the dispatcher
    q(f"update dials set seq_day0='2027-01-14' where list_id='{lid}' and seq_state='active'"); q(f"select seq_build_tasks(id) from dials where list_id='{lid}' and seq_state='active'")
    rpc(ADMIN, "suppress_email", p_email=emails[0])
    d = q(f"select sequence, seq_state from dials where list_id='{lid}' and email='{emails[0]}'")[0]
    check("suppress_email moves an active, not-yet-emailed lead to backup immediately", d == {"sequence": "backup", "seq_state": None}, d)
    q(f"insert into suppressed_emails (email, reason, source) values ('{emails[2]}', 'raw insert', 'test')")
    q("select sequence_dispatch('2027-01-14 10:00-07')")
    d = q(f"select sequence, seq_state from dials where list_id='{lid}' and email='{emails[2]}'")[0]
    check("dispatcher never queues a suppressed address (lead -> backup)", d["sequence"] == "backup" and sched_count(lid) == 0, (d, sched_count(lid)))
    # inbound: reply says stop / bounces
    ibox = caleb_box
    lead_e = [f"hardtest-r{i}-{TAG}@example.com" for i in range(6)]
    lid = new_list(CALEB, [dict(email=e, **COPY) for e in lead_e])
    activate(CALEB, lid, "2027-01-14")
    q(f"update dials set sender_account_id='{ibox}', email_1_message_id='<hard-sent>' where list_id='{lid}'")
    def inbound(frm, subject, body):
        q(f"""insert into email_messages (account_id, message_id, direction, from_address, subject, body_text, sent_at, to_addresses, is_read)
              values ('{ibox}', '{mid()}', 'inbound', {lit(frm)}, {lit(subject)}, {lit(body)}, now(), '[]', false)""")
    def supp(e): return q(f"select reason, source from suppressed_emails where email={lit(e.lower())}")
    inbound(lead_e[0], "Re: quick question", "Please remove me from your list.")
    check("reply 'remove me' -> sender suppressed (source reply)", supp(lead_e[0]) and supp(lead_e[0])[0]["source"] == "reply", supp(lead_e[0]))
    check("...and the lead is marked replied with a reply task for the intern", q(f"select seq_state from dials where email='{lead_e[0]}'")[0]["seq_state"] == "replied"
          and q(f"select count(*) n from sequence_tasks t join dials d on d.id=t.dial_id where d.email='{lead_e[0]}' and t.kind='reply'")[0]["n"] == 1)
    inbound(lead_e[1], "Re: quick question", "Sounds good, call me Tuesday afternoon.")
    check("normal interested reply -> NOT suppressed", not supp(lead_e[1]))
    inbound(lead_e[2], "Re: quick question", "Thanks.\n\nOn Mon, Nov 23, 2026 Caleb wrote:\n> If you'd like to unsubscribe, reply STOP")
    check("quoted 'unsubscribe' in the reply history -> NOT suppressed", not supp(lead_e[2]))
    inbound(lead_e[3], "Re: quick question", "Not interested, thanks")
    check("'not interested' -> suppressed", bool(supp(lead_e[3])))
    inbound(f"hardtest-stranger-{TAG}@example.com", "unsubscribe", "unsubscribe me")
    check("someone we never emailed saying unsubscribe is not added", not supp(f"hardtest-stranger-{TAG}@example.com"))
    inbound("mailer-daemon@hardtest-mail.example", "Undelivered Mail Returned to Sender", f"Final-Recipient: rfc822; {lead_e[4]}\n550 5.1.1 <{lead_e[4]}>: user unknown")
    check("hard bounce -> address suppressed (source bounce)", supp(lead_e[4]) and supp(lead_e[4])[0]["source"] == "bounce", supp(lead_e[4]))
    check("...lead is bounced and bounced_at set", q(f"select seq_state, bounced_at is not null b from dials where email='{lead_e[4]}'")[0] == {"seq_state": "bounced", "b": True})
    # round 4: a "(Delay)" notice is ignored and a first mailbox-full failure is retried once; the SECOND soft bounce stops the lead
    for _ in range(2): inbound("mailer-daemon@hardtest-mail.example", "Undelivered Mail Returned to Sender", f"Final-Recipient: rfc822; {lead_e[5]}\n452 4.2.2 mailbox full for {lead_e[5]}")
    check("soft bounce (mailbox full, twice) -> lead bounced but address NOT suppressed", not supp(lead_e[5]) and q(f"select seq_state from dials where email='{lead_e[5]}'")[0]["seq_state"] == "bounced")
    # global dedup: same address / same company domain across interns; free-mail domains are not companies
    dom, dom2 = f"dupco-{TAG}.hardtest.org", f"other-{TAG}.hardtest.org"
    for e in (f"a@{dom}", f"b@{dom}", f"c@{dom2}", f"hardtestjohn{TAG}@gmail.com", f"hardtestother.person{TAG}@gmail.com"): seed_mv(e, "ok")
    l1 = new_list(CALEB, [dict(email=f"a@{dom}", **COPY), dict(email=f"hardtestjohn{TAG}@gmail.com", **COPY)])
    code, res = start(CALEB, l1)
    check("dedup: first owner starts both", code == 200 and res["started"] == 2 and res["duplicate"] == 0, res)
    l2 = new_list(GAVIN, [dict(email=f"A@{dom}", **COPY), dict(email=f"b@{dom}", **COPY), dict(email=f"c@{dom2}", **COPY),
                          dict(email=f"hardtest.j.o.h.n{TAG}+tag@gmail.com", **COPY), dict(email=f"hardtestother.person{TAG}@gmail.com", **COPY)])
    q(f"update dials set email = lower(email) where list_id='{l2}' and email like 'hardtest.j.o%'")
    code, res = start(GAVIN, l2)
    check("dedup: other intern, same address / same company domain -> duplicate; other company + other free-mail person start",
          code == 200 and res["duplicate"] == 3 and res["started"] == 2, res)
    rows = {r["email"].lower(): r for r in q(f"select email, sequence, seq_state, seq_stop_reason from dials where list_id='{l2}'")}
    check("dedup: same address (case-insensitive) is a backup with the reason", rows[f"a@{dom}"]["sequence"] == "backup" and "active sequence" in rows[f"a@{dom}"]["seq_stop_reason"], rows[f"a@{dom}"])
    check("dedup: colleague at the same company domain is a backup", rows[f"b@{dom}"]["sequence"] == "backup", rows[f"b@{dom}"])
    check("dedup: a different company starts", rows[f"c@{dom2}"]["seq_state"] == "active", rows[f"c@{dom2}"])
    check("dedup: two different gmail people both start (free mail is not a company)", rows[f"hardtestother.person{TAG}@gmail.com"]["seq_state"] == "active")
    gm = [r for e, r in rows.items() if e.startswith("hardtest.j.o.h.n")]
    check("dedup: gmail dots/plus tags count as the same address", gm and gm[0]["sequence"] == "backup", gm)
    # same batch: two people at one company in the same list -> the first wins
    dom3 = f"batch-{TAG}.hardtest.org"
    for e in (f"x@{dom3}", f"y@{dom3}"): seed_mv(e, "ok")
    l3 = new_list(CALEB, [dict(email=f"x@{dom3}", **COPY), dict(email=f"y@{dom3}", **COPY)])
    code, res = start(CALEB, l3)
    check("dedup inside one batch: first starts, second is a duplicate", res["started"] == 1 and res["duplicate"] == 1, res)
    code, res = rpc(CALEB, "start_emails", p_list_id=l1)
    check("start_emails result carries suppressed + duplicate counts", "suppressed" in res and "duplicate" in res, res)

    # ================================================================ 5. time zones, caps, ramp
    print("-- 5. time zones, caps, ramp")
    z = q("select state_tz('TX') a, state_tz('New York') b, state_tz('az') c, state_tz('CA') d, state_tz('UT') e, state_tz('ZZ') f, state_tz(null) g, state_tz('Hawaii') h")[0]
    check("state -> IANA zone map", z == {"a": "America/Chicago", "b": "America/New_York", "c": "America/Phoenix", "d": "America/Los_Angeles", "e": "America/Denver", "f": None, "g": None, "h": "Pacific/Honolulu"}, z)
    lid = new_list(OWNER, [dict(email=f"hardtest-tz-{TAG}@example.com", **COPY)])
    q(f"update dials set state='TX' where list_id='{lid}'")
    check("dials.tz is derived from the state", q(f"select tz from dials where list_id='{lid}'")[0]["tz"] == "America/Chicago")
    code, _ = api(OWNER, "PATCH", f"/dials?list_id=eq.{lid}", {"tz": "Asia/Tokyo"})
    check("a client cannot set tz (it follows the state)", q(f"select tz from dials where list_id='{lid}'")[0]["tz"] == "America/Chicago")
    q(f"update dials set state='Narnia' where list_id='{lid}'")
    check("unknown state -> tz null (owner's zone)", q(f"select tz from dials where list_id='{lid}'")[0]["tz"] is None)
    w = q("""select recipient_window_ok('America/New_York', '2027-01-19 08:59-05') a, recipient_window_ok('America/New_York', '2027-01-19 09:00-05') b,
             recipient_window_ok('America/New_York', '2027-01-19 15:59-05') c, recipient_window_ok('America/New_York', '2027-01-19 16:00-05') d,
             recipient_window_ok('America/New_York', '2027-01-23 10:00-05') e""")[0]
    check("recipient window: 9:00-16:00 local on weekdays only", w == {"a": False, "b": True, "c": True, "d": False, "e": False}, w)

    wbox, _ = tmp_box(OWNER, f"win-{TAG}.example")
    def window_case(label, state, when, expect):
        park()
        lid = new_list(OWNER, [dict(email=f"hardtest-w-{TAG}-{uuid.uuid4().hex[:6]}@example.com", **COPY)], state=state)
        activate(OWNER, lid, when[:10])
        q(f"select sequence_dispatch('{when}')")
        got = sched_count(lid) == 1
        check(f"window: {label}", got == expect, (got, when))
        T.reset_queue(lid)
    # owner Caleb is in America/Denver; Tuesday 2027-01-19
    window_case("NY lead, 08:35 Denver = 10:35 ET -> sends", "NY", "2027-01-19 08:35-07", True)
    window_case("NY lead, 14:30 Denver = 16:30 ET -> held (recipient window closed)", "NY", "2027-01-19 14:30-07", False)
    window_case("CA lead, 08:35 Denver = 07:35 PT -> held (too early for them)", "CA", "2027-01-19 08:35-07", False)
    window_case("CA lead, 10:05 Denver = 09:05 PT -> sends", "CA", "2027-01-19 10:05-07", True)
    window_case("CA lead, 16:30 Denver = 15:30 PT -> sends", "CA", "2027-01-19 16:30-07", True)
    window_case("no state: 08:35 Denver -> held (default window 9:00)", None, "2027-01-19 08:35-07", False)
    window_case("no state: 09:05 Denver -> sends", None, "2027-01-19 09:05-07", True)
    window_case("TX lead, 08:35 Denver = 09:35 CT -> sends", "TX", "2027-01-19 08:35-07", True)

    park(); q(f"delete from email_accounts where label='TEST-HARD-BOX-{TAG}'")
    # per-domain daily cap: three mailboxes on one sending domain, cap 2/day in total
    dd = f"domcap-{TAG}.example"
    boxes = [tmp_box(OWNER, dd)[0] for _ in range(3)]
    q("insert into app_secrets(key,value) values ('domain_daily_cap','2') on conflict (key) do update set value='2'")
    lid = new_list(OWNER, [dict(email=f"hardtest-dc{i}-{TAG}@example.com", **COPY) for i in range(6)])
    activate(OWNER, lid, "2027-01-20")
    t0 = "2027-01-20 09:00-07"
    q(f"select sequence_dispatch(g) from generate_series('{t0}'::timestamptz, '2027-01-20 15:00-07', interval '5 minutes') g")
    check("domain cap: 3 mailboxes on one domain together send at most the configured cap (2)", sched_count(lid) == 2, sched_count(lid))
    check("domain_used_today counts all mailboxes on the domain", q(f"select domain_used_today('{boxes[0]}', '2027-01-20 12:00-07') n")[0]["n"] == 2)
    q("update app_secrets set value='60' where key='domain_daily_cap'")
    T.reset_queue(lid)
    q(f"select sequence_dispatch(g) from generate_series('2027-01-20 09:00-07'::timestamptz, '2027-01-20 16:30-07', interval '5 minutes') g")
    check("domain cap default 60: the 3 mailboxes then send up to their own caps", sched_count(lid) > 2, sched_count(lid))
    q("delete from app_secrets where key='domain_daily_cap'")
    check("domain_cap() defaults to 60", q("select domain_cap() c")[0]["c"] == 60)
    q(f"delete from scheduled_emails where account_id in ({','.join(repr(b) for b in boxes)})")
    q(f"delete from email_accounts where label='TEST-HARD-BOX-{TAG}'")
    # new-mailbox ramp: 2 on the first day, +1 per day, never above the normal cap
    park()
    rb, _ = tmp_box(OWNER, f"ramp-{TAG}.example", ramp="2027-01-21")
    caps = q(f"""select mailbox_day_cap('{rb}', '2027-01-21 10:00-07') d0, mailbox_day_cap('{rb}', '2027-01-22 10:00-07') d1,
                 mailbox_day_cap('{rb}', '2027-01-25 10:00-07') d4, mailbox_day_cap('{rb}', '2027-01-20 10:00-07') before,
                 mailbox_day_cap('{rb}', '2027-03-08 10:00-07') late""")[0]
    check("ramp: cap = 2 + days since ramp_start, never above 20", caps == {"d0": 2, "d1": 3, "d4": 6, "before": 2, "late": 20}, caps)
    q(f"update email_accounts set ramp_start=null where id='{rb}'")
    check("no ramp_start: normal cap", q(f"select mailbox_day_cap('{rb}') c")[0]["c"] == 20)
    q(f"update email_accounts set ramp_start='2027-01-21', daily_send_limit=3 where id='{rb}'")
    check("ramp never exceeds the mailbox's own limit", q(f"select mailbox_day_cap('{rb}', '2027-02-03 10:00-07') c")[0]["c"] == 3)
    q(f"update email_accounts set daily_send_limit=null where id='{rb}'")
    lid = new_list(OWNER, [dict(email=f"hardtest-rp{i}-{TAG}@example.com", **COPY) for i in range(6)])
    activate(OWNER, lid, "2027-01-21")
    q(f"select sequence_dispatch(g) from generate_series('2027-01-21 09:00-07'::timestamptz, '2027-01-21 15:00-07', interval '5 minutes') g")
    check("ramp: the dispatcher sends only 2 on the first ramp day from the new mailbox", sched_count(lid) == 2, sched_count(lid))
    q(f"delete from scheduled_emails where account_id='{rb}'"); q(f"delete from email_accounts where label='TEST-HARD-BOX-{TAG}'")

    # ================================================================ 6. bounce auto-pause
    print("-- 6. bounce auto-pause")
    def bounce_case(label, sends, bounces, expect_pause):
        b, _ = tmp_box(OWNER, f"bnc-{uuid.uuid4().hex[:5]}.example")
        lid = make_list(OWNER, [dict(email=f"hardtest-b-{TAG}-{uuid.uuid4().hex[:6]}@example.com", **COPY)], name=f"TEST-HARD {TAG} bounce {uuid.uuid4().hex[:6]}")
        q(f"delete from dials where list_id='{lid}'")
        q(f"""insert into dials (list_id, created_by, company_name, full_name, email, sequence, seq_state, sender_account_id, email_1_message_id)
              select '{lid}', '{uid(OWNER)}', 'Bnc ' || g, 'P', 'hardtest-bn-' || g || '-{TAG}{uuid.uuid4().hex[:5]}@example.com', 'email5', 'completed', '{b}', '<hard-x>' from generate_series(1,{sends}) g""")
        q(f"""insert into sequence_tasks (dial_id, list_id, owner_id, step, seq_day, kind, due_on, status, completed_at)
              select id, list_id, created_by, 1, 1, 'email', current_date, 'done', now() from dials where list_id='{lid}'""")
        if bounces: q(f"update dials set bounced_at=now() where id in (select id from dials where list_id='{lid}' limit {bounces})")
        n = q("select check_bounce_rates() n")[0]["n"]
        r = q(f"select send_paused_reason from email_accounts where id='{b}'")[0]["send_paused_reason"]
        l = q(f"select send_paused_reason from dial_lists where id='{lid}'")[0]["send_paused_reason"]
        check(f"bounce guard: {label}", (r is not None and l is not None) == expect_pause and (not expect_pause or (r.startswith("Auto-paused: bounce rate") and l.startswith("Auto-paused: bounce rate"))), (r, l))
        return b, lid, r
    bounce_case("19 sends, 5 bounced -> a new mailbox now pauses early (round 3: >= 3 hard bounces under 20 sends)", 19, 5, True)
    bounce_case("40 sends, 1 bounced (2.5%) -> fine", 40, 1, False)
    bounce_case("100 sends, 3 bounced (exactly 3%) -> fine, the limit is 'over 3%'", 100, 3, False)
    b, lid_p, reason = bounce_case("30 sends, 1 bounced (3.3%) -> mailbox AND list paused", 30, 1, True)
    check("pause reason shows the rate", "3.3%" in reason, reason)
    # paused list: nothing dispatched, cannot be started
    code, res = rpc(OWNER, "start_emails", p_list_id=lid_p)
    check("a paused list cannot be (re)started", code != 200 and "paused" in str(res).lower(), (code, res))
    park()
    qbox, _ = tmp_box(OWNER, f"pl-{TAG}.example")
    lead = [dict(email=f"hardtest-pl-{TAG}@example.com", **COPY)]
    lid_q = new_list(OWNER, lead)
    activate(OWNER, lid_q, "2027-01-18")
    q(f"update dial_lists set send_paused_reason='Auto-paused: bounce rate 9%' where id='{lid_q}'")
    q("select sequence_dispatch('2027-01-18 10:00-07')")
    check("dispatcher skips a paused list", sched_count(lid_q) == 0)
    check("intern cannot resume", rpc(OWNER, "resume_sending", p_kind="list", p_id=lid_q)[0] != 200)
    code, res = rpc(ADMIN, "resume_sending", p_kind="list", p_id=lid_q)
    check("admin resumes a list", code == 200 and q(f"select send_paused_reason r from dial_lists where id='{lid_q}'")[0]["r"] is None, (code, res))
    q("select sequence_dispatch('2027-01-18 10:10-07')")
    check("...and the dispatcher sends again", sched_count(lid_q) == 1)
    T.reset_queue(lid_q)
    code, res = rpc(ADMIN, "resume_sending", p_kind="mailbox", p_id=b)
    check("admin resumes a mailbox", code == 200 and q(f"select send_paused_reason r from email_accounts where id='{b}'")[0]["r"] is None, (code, res))
    q("select check_bounce_rates()")
    check("resumed mailbox is not re-paused by the same old bounces", q(f"select send_paused_reason r from email_accounts where id='{b}'")[0]["r"] is None)
    check("resume_sending: bad kind refused", rpc(ADMIN, "resume_sending", p_kind="x", p_id=b)[0] != 200)
    check("bounce-guard cron job is scheduled every 15 minutes", q("select schedule from cron.job where jobname='bounce-guard'")[0]["schedule"] == "*/15 * * * *")

    # ================================================================ 8. deleting a list / lead
    print("-- 8. deleting a list or a lead cancels what is queued")
    park()
    dbox, _ = tmp_box(OWNER, f"del-{TAG}.example")
    lid = new_list(OWNER, [dict(email=f"hardtest-dl1-{TAG}@example.com", **COPY), dict(email=f"hardtest-dl2-{TAG}@example.com", **COPY)])
    activate(OWNER, lid, "2027-01-15")
    q(f"update dials set sender_account_id='{dbox}' where list_id='{lid}'")
    q("select sequence_dispatch(g) from generate_series('2027-01-15 09:00-07'::timestamptz, '2027-01-15 12:00-07', interval '5 minutes') g")
    check("setup: two sends queued", sched_count(lid) == 2, sched_count(lid))
    one = q(f"select d.id from dials d join sequence_tasks t on t.dial_id=d.id where d.list_id='{lid}' and t.status='queued' limit 1")[0]["id"]
    q(f"delete from dials where id='{one}'")
    check("deleting a lead cancels its queued send", sched_count(lid) == 1 and q(f"select count(*) n from scheduled_emails where dial_id='{one}' and status='cancelled'")[0]["n"] == 1)
    code, res = rpc(OWNER, "trash_dial_list", p_list_id=lid)
    check("owner trashes the list", code == 200, (code, res))
    check("trashing a list cancels queued sends", sched_count(lid) == 0, sched_count(lid))
    check("...and every pending/queued task", q(f"select count(*) n from sequence_tasks where list_id='{lid}' and status in ('pending','queued')")[0]["n"] == 0)
    check("trash_dial_list: another intern is refused", rpc(CALEB, "trash_dial_list", p_list_id=lid_q)[0] != 200)

    # ================================================================ 9. Vault
    print("-- 9. Vault")
    a = q("select count(*) n, count(password) pw, count(password_secret_id) sid from email_accounts where label not like 'TEST-HARD-BOX%' and coalesce(source,'') <> 'live_copy'")[0]
    check("every mailbox password lives in Vault; plaintext column is empty on test", a["pw"] == 0 and a["sid"] == a["n"], a)
    pwb, _ = tmp_box(CALEB, f"vault-{TAG}.example", password="Sup3r-Secret-Value")
    raw = q(f"select s.secret from vault.secrets s join email_accounts a on a.password_secret_id=s.id where a.id='{pwb}'")[0]["secret"]
    check("Vault stores it encrypted (not the plain value)", "Sup3r-Secret-Value" not in raw)
    check("get_mailbox_password returns it", q(f"select get_mailbox_password('{pwb}') p")[0]["p"] == "Sup3r-Secret-Value")
    q(f"select set_mailbox_password('{pwb}', 'Changed-Secret-2')")
    check("set_mailbox_password rotates the same secret", q(f"select get_mailbox_password('{pwb}') p")[0]["p"] == "Changed-Secret-2"
          and q(f"select count(*) n from vault.secrets where name='mailbox_password_{pwb}'")[0]["n"] == 1)
    code, body = http("POST", URL + "/rest/v1/rpc/get_mailbox_password", {"p_account": pwb}, {"apikey": ANON, "Authorization": "Bearer " + login(ADMIN)})
    check("a signed-in admin cannot read a mailbox password through the API", code >= 400, (code, body))
    code, body = http("POST", URL + "/rest/v1/rpc/get_mailbox_password", {"p_account": pwb}, {"apikey": SRK, "Authorization": "Bearer " + SRK})
    check("service_role can (edge functions)", code == 200 and body == "Changed-Secret-2", (code, body))
    q(f"update email_accounts set password='legacy-plain', password_secret_id=null where id='{pwb}'")
    check("rollout fallback: legacy plaintext is used if Vault has nothing", q(f"select get_mailbox_password('{pwb}') p")[0]["p"] == "legacy-plain")
    round3()

def round3():
    """Round 3 (20261203_round3_review.sql): the three security majors, bounce guard for new mailboxes, reply-stop on thread / domain,
    auto-replies, suppression list screen RPCs."""
    print("-- 10. round 3: security")
    JORDAN, CASEY, TAYLOR = "jordan.intern@example.com", "casey.intern@example.com", "taylor.lead@example.com"
    co = f"TEST-HARD r3 {TAG}"
    def post(who, path, body): return api(who, "POST", path, body)
    # ---- call_status_changes: insert only as yourself; read own / team / admin
    code, _ = post(JORDAN, "/call_status_changes", {"user_id": uid(CASEY), "company_name": co})
    check("call_status_changes: an intern cannot write a row for someone else", code in (401, 403), code)
    code, _ = post(JORDAN, "/call_status_changes", {"user_id": uid(JORDAN), "company_name": co})
    check("call_status_changes: an intern can write their own row", code in (200, 201), code)
    code, _ = post(ADMIN, "/call_status_changes", {"user_id": uid(CASEY), "company_name": co + " admin"})
    check("call_status_changes: an admin may write for anyone", code in (200, 201), code)
    q(f"insert into call_status_changes (user_id, company_name) values ('{uid(CASEY)}', '{co} casey')")
    def see(who, tag): return len(api(who, "GET", f"/call_status_changes?company_name=eq.{urllib.parse.quote(co + tag)}&select=id")[1] or [])
    check("call_status_changes: you read your own rows", see(JORDAN, "") == 1)
    check("call_status_changes: another team's intern cannot read them", see(CASEY, "") == 0 and see(JORDAN, " casey") == 0)
    check("call_status_changes: a team lead reads their own team's rows, not another team's", see(LEAD_A, "") == 1 and see(LEAD_A, " casey") == 0 and see(LEAD_B, " casey") == 1)
    check("call_status_changes: an admin reads all", see(ADMIN, "") == 1 and see(ADMIN, " casey") == 1)
    q(f"delete from call_status_changes where company_name like '{co}%'")
    # ---- profiles: nothing for the anonymous key
    code, body = http("GET", URL + "/rest/v1/profiles?select=email&limit=5", None, {"apikey": ANON, "Authorization": "Bearer " + ANON})
    check("profiles: the public anon key reads nothing (no names, emails, phones)", code in (200, 401, 403) and (body == [] or code != 200), (code, str(body)[:100]))
    code, body = api(JORDAN, "GET", "/profiles?select=full_name&limit=3")
    check("profiles: a signed-in user still reads the directory", code == 200 and len(body) == 3, (code, body))
    # ---- create_notification: self / team lead of the target / admin / service role
    def notify(who, to, msg): return post(who, "/rpc/create_notification", {"p_user_id": uid(to), "p_message": msg, "p_type": "hard_r3"})
    check("create_notification: an intern cannot push a message to someone else", notify(JORDAN, CASEY, f"r3 forged {TAG}")[0] in (401, 403, 400))
    check("create_notification: an intern can notify themselves", notify(JORDAN, JORDAN, f"r3 self {TAG}")[0] in (200, 204))
    check("create_notification: a team lead can notify their own intern", notify(LEAD_A, JORDAN, f"r3 lead {TAG}")[0] in (200, 204))
    check("create_notification: a team lead cannot notify another team's intern", notify(LEAD_A, CASEY, f"r3 lead2 {TAG}")[0] in (401, 403, 400))
    check("create_notification: an admin can notify anyone", notify(ADMIN, CASEY, f"r3 admin {TAG}")[0] in (200, 204))
    code, _ = http("POST", URL + "/rest/v1/rpc/create_notification", {"p_user_id": uid(CASEY), "p_message": f"r3 service {TAG}", "p_type": "hard_r3"}, {"apikey": SRK, "Authorization": "Bearer " + SRK})
    check("create_notification: the service role (edge functions) can", code in (200, 204), code)
    got = {r["message"] for r in q(f"select message from notifications where type='hard_r3' and message like '%{TAG}'")}
    check("create_notification: exactly the allowed ones were written", got == {f"r3 self {TAG}", f"r3 lead {TAG}", f"r3 admin {TAG}", f"r3 service {TAG}"}, got)
    check("create_notification_internal and the heavy jobs are not callable by a signed-in user",
          all(post(JORDAN, "/rpc/" + fn, a)[0] in (401, 403, 404) for fn, a in [("create_notification_internal", {"p_user_id": uid(JORDAN), "p_message": "x"}), ("compute_report_rollups", {}),
              ("prune_report_data", {}), ("run_daily_event_notifications", {}), ("callback_tasks_escalate", {})]))
    q(f"delete from notifications where type='hard_r3'")
    # the server-side notice survives: cron/trigger callers still create notifications (a transfer notifies the recipient via a trigger)
    lid_t = new_list(CALEB, [dict(email=f"hardtest-t1-{TAG}@example.com", **COPY)])
    n0 = q(f"select count(*) n from notifications where user_id='{uid(GAVIN)}' and type='dial_transfer'")[0]["n"]
    code, _ = rpc(ADMIN, "transfer_dial_list", p_list_id=lid_t, p_new_owner=uid(GAVIN))
    n1 = q(f"select count(*) n from notifications where user_id='{uid(GAVIN)}' and type='dial_transfer'")[0]["n"]
    check("transfer: the recipient is notified once, by the database", code in (200, 204) and n1 == n0 + 1, (code, n0, n1))
    q(f"delete from notifications where user_id='{uid(GAVIN)}' and type='dial_transfer' and message like '%sent you a list%' and created_at > now() - interval '2 minutes'")

    # ---- bounce guard: new mailbox pauses early; soft bounces count only when repeated
    print("-- 11. round 3: bounce guard, reply stop, auto-replies")
    def bounce_case2(label, sends, hard=0, soft=0, repeated_soft=0, expect=True):
        b, _ = tmp_box(OWNER, f"bn3-{uuid.uuid4().hex[:5]}.example")
        lid = make_list(OWNER, [dict(email=f"hardtest-b3-{TAG}-{uuid.uuid4().hex[:6]}@example.com", **COPY)], name=f"TEST-HARD {TAG} b3 {uuid.uuid4().hex[:6]}")
        q(f"delete from dials where list_id='{lid}'")
        q(f"""insert into dials (list_id, created_by, company_name, full_name, email, sequence, seq_state, sender_account_id, email_1_message_id)
              select '{lid}', '{uid(OWNER)}', 'B3 ' || g, 'P', 'hardtest-b3-' || g || '-{TAG}{uuid.uuid4().hex[:5]}@example.com', 'email5', 'completed', '{b}', '<hard-x>' from generate_series(1,{sends}) g""")
        q(f"""insert into sequence_tasks (dial_id, list_id, owner_id, step, seq_day, kind, due_on, status, completed_at)
              select id, list_id, created_by, 1, 1, 'email', current_date, 'done', now() from dials where list_id='{lid}'""")
        ids = [r["id"] for r in q(f"select id from dials where list_id='{lid}' order by company_name")]
        for i in ids[:hard]: q(f"update dials set bounced_at=now(), bounce_kind='hard' where id='{i}'")
        for i in ids[hard:hard + soft]: q(f"update dials set bounced_at=now(), bounce_kind='soft', soft_bounces=1 where id='{i}'")
        for i in ids[hard + soft:hard + soft + repeated_soft]: q(f"update dials set bounced_at=now(), bounce_kind='soft', soft_bounces=2 where id='{i}'")
        q("select check_bounce_rates()")
        r = q(f"select send_paused_reason from email_accounts where id='{b}'")[0]["send_paused_reason"]
        check(f"bounce guard (r3): {label}", (r is not None) == expect, r)
        return r
    r = bounce_case2("a new mailbox with 3 hard bounces in 12 sends pauses at once", 12, hard=3)
    check("...and the reason says how many", r and "3 of 12" in r, r)
    bounce_case2("2 hard bounces in 9 sends is under the early limit (needs 3, or 10 sends)", 9, hard=2, expect=False)
    bounce_case2("12 sends, 2 hard bounces (16.7%) pauses at the 10% rule", 12, hard=2)
    bounce_case2("12 sends, 1 hard bounce (8.3%) is fine", 12, hard=1, expect=False)
    bounce_case2("5 soft bounces (mailbox full) in 12 sends do not pause", 12, soft=5, expect=False)
    bounce_case2("soft bounces that repeated count: 3 repeated in 12 sends pauses", 12, repeated_soft=3)
    bounce_case2("after 20 sends the old 3% rule still applies (1 of 25 = 4%)", 25, hard=1)
    # soft bounce counters come from the real inbound path
    sb_box = q(f"select id from email_accounts where owner_id='{uid(CALEB)}' order by email_address limit 1")[0]["id"]
    em = f"hardtest-sb-{TAG}@example.com"
    lid = new_list(CALEB, [dict(email=em, **COPY)]); activate(CALEB, lid, "2027-01-14")
    q(f"update dials set sender_account_id='{sb_box}', email_1_message_id='<hard-sent>' where list_id='{lid}'")
    def inbound3(frm, subject, body, thread=None, reply_to=None, auto=False):
        cols = ["account_id", "message_id", "direction", "from_address", "subject", "body_text", "snippet", "sent_at", "to_addresses", "is_read", "is_auto_reply"]
        vals = [f"'{sb_box}'", lit(mid()), "'inbound'", lit(frm), lit(subject), lit(body), lit(body[:150]), "now()", "'[]'", "false", str(auto).lower()]
        if thread: cols.append("thread_id"); vals.append(lit(thread))
        if reply_to: cols.append("in_reply_to"); vals.append(lit(reply_to))
        q(f"insert into email_messages ({', '.join(cols)}) values ({', '.join(vals)})")
    for _ in range(2): inbound3("mailer-daemon@hardtest-mail.example", "Undelivered Mail Returned to Sender", f"Final-Recipient: rfc822; {em}\n452 4.2.2 mailbox full for {em}")   # round 4: a "(Delay)" notice is no longer a bounce; a real mailbox-full failure is
    d = q(f"select bounce_kind, soft_bounces, seq_state from dials where email='{em}'")[0]
    check("soft bounce is recorded as soft, and a second one counts as repeated", d == {"bounce_kind": "soft", "soft_bounces": 2, "seq_state": "bounced"}, d)
    em2 = f"hardtest-hb-{TAG}@example.com"
    lid = new_list(CALEB, [dict(email=em2, **COPY)]); activate(CALEB, lid, "2027-01-14")
    q(f"update dials set sender_account_id='{sb_box}', email_1_message_id='<hard-sent>' where list_id='{lid}'")
    inbound3("mailer-daemon@hardtest-mail.example", "Undelivered Mail Returned to Sender", f"Final-Recipient: rfc822; {em2}\n550 5.1.1 <{em2}>: user unknown")
    check("hard bounce is recorded as hard", q(f"select bounce_kind from dials where email='{em2}'")[0]["bounce_kind"] == "hard")

    # ---- reply stop: thread, in-reply-to, company domain; auto-replies do not stop it
    dom = f"co-{TAG}.hardtest.org"
    leads = [f"alpha@{dom}", f"beta-{TAG}@thread-{TAG}.hardtest.org", f"gamma{TAG}@gmail.com", f"delta-{TAG}@third-{TAG}.hardtest.org", f"eps-{TAG}@fourth-{TAG}.hardtest.org"]
    for e in leads: seed_mv(e, "ok")
    lid = new_list(CALEB, [dict(email=e, **COPY) for e in leads]); activate(CALEB, lid, "2027-01-14")
    th = str(uuid.uuid4())
    q(f"update dials set sender_account_id='{sb_box}', email_1_message_id='<hard-sent-'||left(id::text,8)||'>' where list_id='{lid}'")
    q(f"update dials set email_1_thread_id='{th}' where list_id='{lid}' and email='{leads[1]}'")
    def state(e): return q(f"select seq_state from dials where list_id='{lid}' and email='{e}'")[0]["seq_state"]
    def reply_tasks(e): return q(f"select count(*) n from sequence_tasks t join dials d on d.id=t.dial_id where d.list_id='{lid}' and d.email='{e}' and t.kind='reply'")[0]["n"]
    inbound3(f"assistant@{dom}", "Re: quick question", "Sure, he will call you.")
    check("reply from someone else at the lead's company domain stops the sequence", state(leads[0]) == "replied" and reply_tasks(leads[0]) == 1, state(leads[0]))
    inbound3(f"an-alias-{TAG}@elsewhere.hardtest.org", "Re: quick question", "Forwarded to the owner.", thread=th)
    check("reply on the same thread from a different address stops the sequence", state(leads[1]) == "replied" and reply_tasks(leads[1]) == 1, q(f"select sequence, seq_state, seq_stop_reason, email_1_thread_id from dials where list_id='{lid}' and email='{leads[1]}'"))
    inbound3(f"other-person{TAG}@gmail.com", "Re: hi", "who is this")
    check("a stranger on a free-mail domain does not stop anyone", state(leads[2]) == "active")
    h = q(f"select email_1_message_id m from dials where list_id='{lid}' and email='{leads[3]}'")[0]["m"]
    inbound3(f"ghost-{TAG}@nowhere.hardtest.org", "Re: quick question", "Thanks, we will think about it.", reply_to=h)
    check("reply whose In-Reply-To is our first email stops the sequence", state(leads[3]) == "replied", state(leads[3]))
    inbound3(leads[4], "Automatic reply: quick question", "I am out of the office until Monday with limited access to email.")
    check("an out-of-office reply from the lead does NOT stop the sequence or create a reply task", state(leads[4]) == "active" and reply_tasks(leads[4]) == 0, (state(leads[4]), reply_tasks(leads[4])))
    check("...and the message is marked as an auto-reply (Inbox badge)", q(f"select is_auto_reply a from email_messages where from_address={lit(leads[4])} order by created_at desc limit 1")[0]["a"] is True)
    inbound3(leads[4], "Re: quick question", "x", auto=True)
    check("a message the mail sync flagged from Auto-Submitted headers is an auto-reply too", state(leads[4]) == "active")
    inbound3(leads[4], "Re: quick question", "Yes, interested. Call me.")
    check("a normal reply from the lead still stops it", state(leads[4]) == "replied")
    check("email_is_auto_reply: real replies are not flagged", not q("select email_is_auto_reply('a@b.co', 'Re: your note', 'Thanks, sounds good. Call me Tuesday.') f")[0]["f"] and q("select email_is_auto_reply('a@b.co', 'Out of Office: hello', 'x') f")[0]["f"])
    nn = q(f"select count(*) n from notifications where type='new_email' and message like 'New email from %Automatic reply%' and created_at > now() - interval '3 minutes'")[0]["n"]
    check("an auto-reply does not push a 'New email' notification", nn == 0, nn)

    # ---- suppression list screen RPCs
    print("-- 12. round 3: suppression list screen")
    code, res = rpc(ADMIN, "suppress_many", p_text=f"R3One-{TAG}@Example.com, r3two-{TAG}@example.org\nr3-{TAG}.hardtest.org  not-an-address", p_reason=f"r3reason{TAG}")
    check("suppress_many: emails and a domain are added, junk is reported", code == 200 and res["emails"] == 2 and res["domains"] == 1 and res["skipped"] == ["not-an-address"], (code, res))
    code, res = rpc(ADMIN, "suppress_many", p_text=f"r3one-{TAG}@example.com", p_reason="again")
    check("suppress_many: repeats are counted as already on the list", code == 200 and res["emails"] == 0 and res["already"] == 1, (code, res))
    code, res = rpc(ADMIN, "suppression_list", p_search=f"r3reason{TAG}", p_limit=10, p_offset=0)
    check("suppression_list: search returns kind, value, reason, date, who added it", code == 200 and res["total"] == 3 and {x["kind"] for x in res["items"]} == {"email", "domain"}
          and all(x["reason"] and x["created_at"] for x in res["items"]), (code, res))
    code, res = rpc(ADMIN, "suppression_list", p_search=f"r3reason{TAG}", p_limit=2, p_offset=2)
    check("suppression_list: paging", code == 200 and len(res["items"]) == 1 and res["total"] == 3, (code, res))
    check("suppression list: an intern can neither read nor edit it", rpc(JORDAN, "suppression_list")[0] != 200 and rpc(JORDAN, "suppress_many", p_text="x@y.co")[0] != 200 and rpc(JORDAN, "unsuppress_domain", p_domain="y.co")[0] != 200)
    rpc(ADMIN, "unsuppress_domain", p_domain=f"r3-{TAG}.hardtest.org"); rpc(ADMIN, "unsuppress_email", p_email=f"r3one-{TAG}@example.com")
    check("unsuppress removes a domain and an address", rpc(ADMIN, "suppression_list", p_search=f"r3reason{TAG}")[1]["total"] == 1)
    q(f"delete from suppressed_emails where email like '%{TAG}%'"); q(f"delete from suppressed_domains where domain like '%{TAG}%'")
    q(f"delete from email_messages where from_address like '%{TAG}%' or from_address like 'assistant@co-{TAG}%'")

def round4():
    """Round 4 (20261204_round4_review.sql): security exploits that must now fail AND the legit access that must still work, email reply /
    bounce / pause / do-not-email behaviour."""
    print("-- 13. round 4: security (anon / intern exploits fail, legit roles still work)")
    JORDAN, CASEY, TAYLOR = "jordan.intern@example.com", "casey.intern@example.com", "taylor.lead@example.com"
    ah = {"apikey": ANON, "Authorization": "Bearer " + ANON}
    fails = (401, 403)
    # ---- is_team_lead() and the five legacy tables
    for t, body in [("buyers", {"company_name": f"R4 {TAG}"}), ("sellers", {"business_name": f"R4 {TAG}"}), ("deals", {}), ("commissions", {}), ("subscription_payments", {})]:
        c1, _ = http("GET", URL + f"/rest/v1/{t}?select=id&limit=1", None, ah)
        c2, _ = http("POST", URL + f"/rest/v1/{t}", body, ah)
        c3, _ = http("DELETE", URL + f"/rest/v1/{t}?id=not.is.null", None, ah)
        check(f"anon cannot read, write or delete {t}", c1 in fails and c2 in fails and c3 in fails, (c1, c2, c3))
    check("is_team_lead() is false for anon / intern and true for lead / admin",
          rpc(JORDAN, "is_team_lead")[1] is False and rpc(LEAD_A, "is_team_lead")[1] is True and rpc(ADMIN, "is_team_lead")[1] is True and anon_rpc("is_team_lead")[0] in fails)
    code, _ = api(JORDAN, "POST", "/buyers", {"company_name": f"R4 intern {TAG}"})
    check("an intern cannot create a buyer", code in fails, code)
    code, _ = api(JORDAN, "POST", "/sellers", {"business_name": f"R4 intern {TAG}"})
    check("an intern cannot create a seller they did not find", code in fails, code)
    code, body = api(JORDAN, "POST", "/sellers", {"business_name": f"R4 own {TAG}", "found_by": uid(JORDAN)})
    check("an intern can still create a seller they found (legit access)", code in (200, 201) and body, (code, body))
    code, body = api(LEAD_A, "POST", "/buyers", {"company_name": f"R4 lead {TAG}"})
    check("a team lead can create a buyer (legit access)", code in (200, 201) and body, (code, body))
    seen = lambda who, t, col, val: len(api(who, "GET", f"/{t}?{col}=eq.{urllib.parse.quote(val)}&select=id")[1] or [])
    check("an intern cannot read the lead's buyer; lead and admin can", seen(JORDAN, "buyers", "company_name", f"R4 lead {TAG}") == 0 and seen(LEAD_A, "buyers", "company_name", f"R4 lead {TAG}") == 1 and seen(ADMIN, "buyers", "company_name", f"R4 lead {TAG}") == 1)
    q(f"update sellers set assigned_to='{uid(JORDAN)}' where business_name='R4 own {TAG}'")
    code, body = api(JORDAN, "PATCH", f"/sellers?business_name=eq.R4%20own%20{TAG}", {"asking_price": 5})
    check("protect_seller_financials: an intern cannot set the asking price", code in (400, 403, 409), (code, body))
    code, _ = api(LEAD_A, "PATCH", f"/buyers?company_name=eq.R4%20lead%20{TAG}", {"monthly_fee": 100})
    check("protect_buyer_financials: a team lead can set the fee", code == 200)
    q(f"delete from sellers where business_name like 'R4 %{TAG}'"); q(f"delete from buyers where company_name like 'R4 %{TAG}'")

    # ---- profiles self-update lock
    def patch_me(who, body): return api(who, "PATCH", f"/profiles?id=eq.{uid(who)}", body)
    before = q(f"select sourcing_access, sourcing_send_access, role, team_id, autodial_enabled, timezone, record_all_calls from profiles where id='{uid(JORDAN)}'")[0]
    for col, val in [("sourcing_access", True), ("sourcing_send_access", True), ("role", "admin"), ("team_id", None)]:
        code, body = patch_me(JORDAN, {col: val})
        check(f"an intern cannot change their own {col}", code in (400, 403), (code, str(body)[:100]))
    after = q(f"select sourcing_access, sourcing_send_access, role, team_id from profiles where id='{uid(JORDAN)}'")[0]
    check("...and nothing changed in the database", all(after[k] == before[k] for k in after), (before, after))
    ok = True
    for body in [{"full_name": "Jordan Intern"}, {"phone": "(801) 555-0199"}, {"calendly_link": f"https://calendly.com/r4{TAG}"}, {"personalized_email_template": "Hi"}, {"notifications_enabled": True},
                 {"autodial_enabled": not before["autodial_enabled"]}, {"record_all_calls": not before["record_all_calls"]}, {"timezone": before["timezone"] or "America/Denver"}]:
        code, _ = patch_me(JORDAN, body); ok = ok and code == 200
    check("an intern can still save their own profile (name, phone, calendly, templates, Calls > Advanced switches)", ok)
    q(f"update profiles set phone=null, calendly_link=null, personalized_email_template=null, autodial_enabled={before['autodial_enabled']}, record_all_calls={before['record_all_calls']}, timezone={lit(before['timezone'])} where id='{uid(JORDAN)}'")
    code, _ = api(ADMIN, "PATCH", f"/profiles?id=eq.{uid(JORDAN)}", {"sourcing_access": True})
    check("an admin can still change another person's permission flags", code == 200 and q(f"select sourcing_access s from profiles where id='{uid(JORDAN)}'")[0]["s"] is True)
    api(ADMIN, "PATCH", f"/profiles?id=eq.{uid(JORDAN)}", {"sourcing_access": False})

    # ---- clients: log_shared_client_event / get_client_full_name / get_buyer_*
    mk = lambda who, name, typ: q(f"insert into clients (client_type, full_name, created_by) values ('{typ}', {lit(name)}, '{uid(who)}') returning id")[0]["id"]
    c_jordan = mk(JORDAN, f"R4 Seller {TAG}", "seller"); c_taylor = mk(LEAD_A, f"R4 Buyer A {TAG}", "buyer"); c_jonah = mk(LEAD_B, f"R4 Buyer B {TAG}", "buyer")
    ev = lambda who, other, by: rpc(who, "log_shared_client_event", p_client_id=c_jordan, p_counterpart_client_id=other, p_event_type="client_meeting", p_event_date="2026-12-01T17:00:00Z", p_time="10:00", p_created_by=by, p_category=None, p_timezone="America/Denver")
    code, body = ev(JORDAN, c_jonah, uid(CASEY))
    check("log_shared_client_event: a counterpart in another team is refused", code in (400, 403) and q(f"select count(*) n from client_events where client_id='{c_jonah}' and event_type='client_meeting'")[0]["n"] == 0, (code, str(body)[:120]))
    code, body = ev(JORDAN, c_taylor, uid(CASEY))
    rows = q(f"select created_by from client_events where client_id in ('{c_jordan}', '{c_taylor}') and event_type='client_meeting'")
    check("log_shared_client_event: a counterpart in my team works, and created_by is always the caller (a forged one is ignored)",
          code in (200, 204) and len(rows) == 2 and all(r["created_by"] == uid(JORDAN) for r in rows), (code, body, rows))
    nm = lambda who, c: rpc(who, "get_client_full_name", p_client_id=c)[1]
    check("get_client_full_name: another team's lead and an intern get nothing; own team's lead and an admin get the name",
          nm(LEAD_A, c_jonah) is None and nm(JORDAN, c_taylor) is None and nm(LEAD_A, c_taylor) == f"R4 Buyer A {TAG}" and nm(ADMIN, c_jonah) == f"R4 Buyer B {TAG}")
    bp = lambda who, c: rpc(who, "get_buyer_progress_summary", p_buyer_id=c)
    check("get_buyer_progress_summary: a team lead cannot read another team's buyer", bp(LEAD_A, c_jonah)[0] in (400, 403, 404), bp(LEAD_A, c_jonah))
    check("...but reads their own team's buyer, and an admin reads any", bp(LEAD_A, c_taylor)[0] == 200 and bp(ADMIN, c_jonah)[0] == 200)
    for fn in ("get_buyer_milestone_clients", "get_buyer_outreach_since_signed"):
        check(f"{fn}: scoped the same way", rpc(LEAD_A, fn, p_buyer_id=c_jonah)[0] in (400, 403, 404) and rpc(LEAD_A, fn, p_buyer_id=c_taylor)[0] == 200 and rpc(ADMIN, fn, p_buyer_id=c_jonah)[0] == 200)
    for fn in ("get_buyer_outreach_chart", "get_buyer_contacted_owners"):
        a = dict(p_buyer_id=c_jonah, p_period_start="2026-11-01T00:00:00Z", p_period_end_excl="2026-12-01T00:00:00Z")
        check(f"{fn}: scoped the same way", rpc(LEAD_A, fn, **a)[0] in (400, 403, 404) and rpc(LEAD_A, fn, **{**a, "p_buyer_id": c_taylor})[0] == 200 and rpc(ADMIN, fn, **a)[0] == 200)
    # sequence helpers and the rest of the definer list
    lid_c = make_list(CASEY, [dict(email=f"r4-c-{TAG}@example.com", **COPY)], name=f"TEST-HARD {TAG} r4 casey")
    did = q(f"select id from dials where list_id='{lid_c}' limit 1")[0]["id"]
    q(f"update dials set seq_state='active', sequence='email5' where id='{did}'")
    rpc(JORDAN, "seq_maybe_complete", p_dial_id=did)
    check("seq_maybe_complete: an intern cannot complete another person's dial", q(f"select seq_state s from dials where id='{did}'")[0]["s"] == "active")
    rpc(CASEY, "seq_maybe_complete", p_dial_id=did)
    check("...the owner can (no open tasks)", q(f"select seq_state s from dials where id='{did}'")[0]["s"] == "completed")
    check("seq_pick_sender is not callable by a signed-in user", rpc(JORDAN, "seq_pick_sender", p_owner=uid(CASEY), p_mandate=None)[0] in (401, 403, 404))
    check("match_mailbox_owner: nothing for an intern", rpc(JORDAN, "match_mailbox_owner", p_display_name="Casey Intern", p_email=None)[1] in (None, ""))
    check("person_tz: another team's zone is not returned to an intern (default), own is",
          rpc(JORDAN, "person_tz", p_profile=uid(CASEY))[1] == "America/Denver")
    check("my_team_ids, get_questionnaire_buyer_ids and is_team_lead are closed to anon", all(anon_rpc(f, a)[0] in fails for f, a in [("my_team_ids", {"uid": uid(CASEY)}), ("get_questionnaire_buyer_ids", {}), ("is_team_lead", {})]))
    code, _ = api(JORDAN, "POST", "/dials", {"list_id": lid_c, "created_by": uid(JORDAN), "company_name": "R4 intruder"})
    check("an intern cannot add a dial to another person's list", code in fails, code)
    q(f"delete from dials where list_id='{lid_c}'"); q(f"delete from dial_lists where id='{lid_c}'")
    # search_path pinned on the 19
    pinned = q("select count(*) n from pg_proc where pronamespace='public'::regnamespace and prosecdef and proname in ('is_admin','is_team_lead','is_team_lead_of','log_shared_client_event','get_client_full_name','handle_new_user','get_buyer_progress_summary','update_client_event') and not exists (select 1 from unnest(coalesce(proconfig, '{}')) c where c like 'search_path=%')")[0]["n"]
    check("the definer functions on the advisor's list have a pinned search_path", pinned == 0, pinned)
    # storage
    b = q("select file_size_limit, allowed_mime_types from storage.buckets where id='avatars'")[0]
    check("avatars bucket: images only, 2 MB", b["file_size_limit"] == 2097152 and b["allowed_mime_types"] == ["image/*"], b)
    check("email attachment storage policy: signed-in only, includes the owner's team lead",
          q("select count(*) n from pg_policies where policyname='email_attachments_storage_select' and roles = '{authenticated}' and qual like '%is_team_lead_of(ea.owner_id)%'")[0]["n"] == 1)
    # edge function: schedule-intro-call (a Saturday date, so even a connected Calendly books nothing)
    body = {"client_id": c_jordan, "client_name": "R4", "client_email": f"r4-{TAG}@example.com", "date": "2026-12-05", "time": "10:00", "timezone": "America/Denver"}
    check("schedule-intro-call: the anon key alone is refused", http("POST", URL + "/functions/v1/schedule-intro-call", body, ah)[0] == 401)
    check("schedule-intro-call: another team's lead is refused", fn_user("schedule-intro-call", body, LEAD_B)[0] == 403)
    check("schedule-intro-call: another intern is refused", fn_user("schedule-intro-call", body, CASEY)[0] == 403)
    check("schedule-intro-call: no client / dial named is refused", fn_user("schedule-intro-call", {k: v for k, v in body.items() if k != "client_id"}, JORDAN)[0] == 400)
    code, res = fn_user("schedule-intro-call", body, JORDAN)
    check("schedule-intro-call: the owner passes the check (not connected, or outside bookable hours)", code in (200, 400) and "error" in res, (code, res))
    code, res = fn_user("schedule-intro-call", body, LEAD_A)
    check("schedule-intro-call: the owner's team lead passes the check", code in (200, 400), (code, res))
    code, res = fn_user("schedule-intro-call", body, ADMIN)
    check("schedule-intro-call: an admin passes the check", code in (200, 400), (code, res))
    q(f"delete from client_events where client_id in ('{c_jordan}','{c_taylor}','{c_jonah}')"); q(f"delete from clients where id in ('{c_jordan}','{c_taylor}','{c_jonah}')")
    # sign-up is closed; admin-created accounts and every existing login still work
    code, res = http("POST", URL + "/auth/v1/signup", {"email": f"r4-signup-{TAG}@example.com", "password": "Sup3r-Secret-Pw!"}, ah)
    check("public sign-up is off", code in (400, 403, 422) and "signup" in json.dumps(res).lower(), (code, res))
    code, res = fn_user("admin-create-account", {"full_name": f"R4 Made {TAG}", "phone": "", "email": f"r4-made-{TAG}@example.com", "password": "Made-By-Admin-9z!"}, ADMIN)
    new_id = (res or {}).get("user_id") or (res or {}).get("id") or ((res or {}).get("user") or {}).get("id") if isinstance(res, dict) else None
    new_id = new_id or (q(f"select id from profiles where email='r4-made-{TAG}@example.com'") or [{}])[0].get("id")
    check("admin-create-account still works with sign-up closed (profile row created)", code == 200 and new_id and q(f"select role from profiles where id='{new_id}'")[0]["role"] == "intern", (code, str(res)[:150]))
    c2, r2 = http("POST", URL + "/auth/v1/token?grant_type=password", {"email": f"r4-made-{TAG}@example.com", "password": "Made-By-Admin-9z!"}, {"apikey": ANON})
    check("...and that new account can sign in", c2 == 200 and r2.get("access_token"), (c2, str(r2)[:100]))
    for role, team in [("team_lead", None), ("independent_lead", None), ("admin", None)]:
        code, _ = api(ADMIN, "PATCH", f"/profiles?id=eq.{new_id}", {"role": role})
        check(f"an admin can still set a new account's role to {role}", code == 200 and q(f"select role from profiles where id='{new_id}'")[0]["role"] == role, code)
    check("every role can still sign in", all(login(e) for e in (ADMIN, LEAD_A, LEAD_B, CALEB, JORDAN)))
    if new_id:
        code, res = fn_user("admin-delete-account", {"user_id": new_id}, ADMIN)
        check("admin-delete-account still works", code == 200, (code, str(res)[:150]))
    q(f"delete from profiles where email like 'r4-made-{TAG}%'")

    print("-- 14. round 4: email")
    sbx = q(f"select id from email_accounts where owner_id='{uid(CALEB)}' order by email_address limit 1")[0]["id"]
    def inbound4(frm, subject, body, auto=False, thread=None):
        cols = ["account_id", "message_id", "direction", "from_address", "subject", "body_text", "snippet", "sent_at", "to_addresses", "is_read", "is_auto_reply"]
        vals = [f"'{sbx}'", lit(mid()), "'inbound'", lit(frm), lit(subject), lit(body), lit(body[:150]), "now()", "'[]'", "false", str(auto).lower()]
        if thread: cols.append("thread_id"); vals.append(lit(thread))
        q(f"insert into email_messages ({', '.join(cols)}) values ({', '.join(vals)}) returning id"); 
    def lead(tag, dom=None):
        em = f"r4-{tag}-{TAG}@{dom or f'r4{tag}{TAG}.hardtest.org'}"; seed_mv(em, "ok")
        lid = new_list(CALEB, [dict(email=em, **COPY)]); activate(CALEB, lid, "2027-01-14")
        q(f"update dials set sender_account_id='{sbx}', email_1_message_id='<hard-sent-r4-{tag}>' where list_id='{lid}'")
        return em, lid
    st = lambda em: q(f"select seq_state s from dials where email='{em}'")[0]["s"]
    msg_of = lambda em: q(f"select is_auto_reply a, is_read r from email_messages where from_address={lit(em)} order by created_at desc limit 1")[0]
    def tasks(em): return q(f"select count(*) n from sequence_tasks t join dials d on d.id=t.dial_id where d.email={lit(em)} and t.kind='reply'")[0]["n"]
    check("email_is_auto_reply: body phrases alone never classify (only the subject does)",
          not q("select email_is_auto_reply('a@b.co','Re: your note','I am out of the office until Monday. Automatic reply.') f")[0]["f"]
          and q("select email_is_auto_reply('a@b.co','Automatic reply: your note','x') f")[0]["f"])
    em, _ = lead("ooo-yes")
    inbound4(em, "Re: quick question", "Hi, I'm out of the office this week but yes, I'm interested. Call me Tuesday")
    check("a person who is out of the office but interested is a reply: sequence stops, reply task, unread", st(em) == "replied" and tasks(em) == 1 and msg_of(em) == {"a": False, "r": False}, (st(em), tasks(em), msg_of(em)))
    em, _ = lead("ooo-stop")
    inbound4(em, "Re: quick question", "Not interested. Please stop emailing me. I am currently out of the office until the 10th.")
    check("an out-of-office mention does not hide a stop request: the address is suppressed", q(f"select count(*) n from suppressed_emails where email={lit(em)}")[0]["n"] == 1 and st(em) != "active", st(em))
    em, _ = lead("hdr-stop")
    inbound4(em, "Re: quick question", "Please remove me from your list.", auto=True)
    check("stop wording wins even over an auto-reply header", q(f"select count(*) n from suppressed_emails where email={lit(em)}")[0]["n"] == 1 and msg_of(em)["a"] is False)
    em, _ = lead("hdr-ok")
    inbound4(em, "Re: quick question", "Thanks for your message. I will respond when I return.", auto=True)
    check("a header-flagged auto-reply with plain wording keeps the sequence going, creates no task, and arrives read", st(em) == "active" and tasks(em) == 0 and msg_of(em) == {"a": True, "r": True}, (st(em), msg_of(em)))
    em, _ = lead("subj")
    inbound4(em, "Out of Office: quick question", "I am away.")
    check("an Out of Office subject is an auto-reply", st(em) == "active" and msg_of(em)["a"] is True)
    em, _ = lead("body-only")
    inbound4(em, "Re: quick question", "I am out of the office until Monday, will get back to you.")
    check("body wording alone is a normal reply (it is from the lead's address)", st(em) == "replied" and msg_of(em)["a"] is False, (st(em), msg_of(em)))
    # bounces: a delay is not a failure; a first soft bounce retries once
    em, _ = lead("soft")
    mdn = "mailer-daemon@hardtest-mail.example"
    inbound4(mdn, "Delivery Status Notification (Delay)", f"Final-Recipient: rfc822; {em}\nThe message is delayed. We will keep trying.")
    d = q(f"select seq_state, soft_bounces, bounced_at from dials where email={lit(em)}")[0]
    check("a Delay notice changes nothing", d["seq_state"] == "active" and d["soft_bounces"] == 0 and d["bounced_at"] is None, d)
    inbound4(mdn, "Undelivered Mail Returned to Sender", f"Final-Recipient: rfc822; {em}\n452 4.2.2 mailbox full for {em}")
    d = q(f"select seq_state, soft_bounces, bounce_kind from dials where email={lit(em)}")[0]
    check("a first soft bounce (mailbox full) is noted but the next email still gets a try", d == {"seq_state": "active", "soft_bounces": 1, "bounce_kind": "soft"}, d)
    inbound4(mdn, "Undelivered Mail Returned to Sender", f"Final-Recipient: rfc822; {em}\n452 4.2.2 mailbox full for {em}")
    check("a second soft bounce stops the sequence and now counts toward the bounce guard", q(f"select seq_state s, soft_bounces n from dials where email={lit(em)}")[0] == {"s": "bounced", "n": 2})
    dom = f"sys{TAG}.hardtest.org"
    em, _ = lead("sysmail", dom)
    inbound4(f"no-reply@{dom}", "Your message was quarantined", "A message to your colleague was held by the security gateway.")
    check("system mail (no-reply@) from the lead's company domain is not a reply", st(em) == "active" and tasks(em) == 0, (st(em), tasks(em)))
    inbound4(f"assistant@{dom}", "Re: quick question", "Passing this to him.")
    check("...while a real person at that company still is", st(em) == "replied")
    # bounce window reset on resume
    bx, _ = tmp_box(OWNER, f"rs4-{uuid.uuid4().hex[:5]}.example")
    q(f"update email_accounts set send_paused_reason='Auto-paused: bounce rate 30% (3 of 10 sends bounced)', bounce_check_from='2020-01-01' where id='{bx}'")
    q(f"update email_accounts set send_paused_reason=null where id='{bx}'")
    check("clearing a mailbox pause (any path) restarts its bounce window", q(f"select bounce_check_from > now() - interval '1 minute' f from email_accounts where id='{bx}'")[0]["f"] is True)
    # campaigns screen: list pause shows, resume works; partly launched shows Running and can be paused
    leads = [dict(email=f"r4-camp{i}-{TAG}@example.com", **COPY) for i in range(3)]
    for l in leads: seed_mv(l["email"], "ok")
    lid = new_list(CALEB, leads, name=f"TEST-HARD {TAG} r4 camp"); gate(CALEB, lid)
    camp = lambda: next((c for c in rpc(ADMIN, "admin_campaigns", p_fresh=True)[1] if c["list_id"] == lid), None)
    q(f"update dial_lists set send_paused_reason='Auto-paused: bounce rate 33.3% (3 of 9 sends bounced)' where id='{lid}'")
    c = camp()
    check("Campaigns: a list the bounce guard paused shows Paused with the reason and numbers", c and c["status"] == "paused" and c["bounce_paused"] is True and "3 of 9" in (c["paused_reason"] or ""), c and (c["status"], c["paused_reason"]))
    code, res = rpc(ADMIN, "campaign_resume", p_list=lid)
    row = q(f"select send_paused_reason r, bounce_check_from > now() - interval '1 minute' f from dial_lists where id='{lid}'")[0]
    check("...and Resume clears it and restarts the bounce window", code in (200, 204) and row["r"] is None and row["f"] is True, (code, res, row))
    check("Resume on something that is not paused still says so", rpc(ADMIN, "campaign_resume", p_list=lid)[0] in (400, 409, 500))
    q(f"update dials set seq_state='active', seq_day0='2027-01-14' where id=(select id from dials where list_id='{lid}' order by created_at limit 1)")
    c = camp()
    check("Campaigns: a partly launched campaign shows Running with x of y started", c and c["status"] == "live" and c["counts"]["started"] == 1 and c["counts"]["ready"] == 2, c and (c["status"], c["counts"]))
    code, _ = rpc(ADMIN, "campaign_pause", p_list=lid)
    check("...and can be paused", code in (200, 204) and camp()["status"] == "paused")
    # do not email
    code, res = rpc(ADMIN, "suppress_many", p_text="gmail.com yahoo.com foo.bar john.smith", p_reason=f"r4{TAG}")
    check("suppress_many refuses free-mail domains and made-up domains", code == 200 and res["domains"] == 0 and res["refused"] == ["gmail.com", "yahoo.com"] and set(res["skipped"]) == {"foo.bar", "john.smith"}, (code, res))
    check("...and gmail.com is not suppressed", q("select is_suppressed('anyone@gmail.com') f")[0]["f"] is False)
    cdom = f"r4co{TAG}.hardtest.org"
    q(f"update dials set email='r4-camp1-{TAG}@{cdom}' where list_id='{lid}' and email like 'r4-camp1-%'")
    codep, pv = rpc(ADMIN, "suppress_preview", p_text=f"{cdom} gmail.com")
    check("suppress_preview: counts the leads a company domain will move and lists the refused ones", codep == 200 and pv["domains"] == [{"domain": cdom, "leads": 1}] and pv["refused"] == ["gmail.com"], pv)
    check("suppress_preview / suppress_many are admin only", rpc(JORDAN, "suppress_preview", p_text="x.com")[0] != 200 and rpc(JORDAN, "suppress_many", p_text="x.com")[0] != 200)
    rpc(ADMIN, "suppress_many", p_text=f"r4pct{TAG}@example.com", p_reason=f"r4 100% sure_{TAG}")
    n_all = rpc(ADMIN, "suppression_list", p_search="%", p_limit=5)[1]["total"]; n_lit = rpc(ADMIN, "suppression_list", p_search="100% sure_", p_limit=5)[1]["total"]
    check("suppression search treats % and _ as plain characters", n_all <= 1 and n_lit == 1, (n_all, n_lit))
    check("start_emails takes a per-list lock (two launches at once cannot double count)", q("select pg_get_functiondef('public.start_emails(uuid,integer,uuid[])'::regprocedure) like '%pg_advisory_xact_lock%' f")[0]["f"] is True)
    q(f"delete from suppressed_emails where email like '%{TAG}%' or reason like '%{TAG}%'"); q(f"delete from suppressed_domains where reason like '%{TAG}%' or domain like '%{TAG}%'")
    q(f"delete from email_messages where from_address like '%{TAG}%' or from_address like '%hardtest-mail.example'")
    q(f"delete from email_verifications where email like 'r4-%{TAG}%'")


if __name__ == "__main__":
    ok = True
    try:
        if "round4" in sys.argv: round4()   # just the round-4 section (fast re-run while fixing)
        else: run(); round4()
    except Exception:
        traceback.print_exc(); ok = False
    finally:
        cleanup()
        q("delete from app_secrets where key='mailbox_host_allowlist' and value like '%localhost%'")
        q("insert into app_secrets(key,value) values ('mailbox_host_allowlist','imap.example.com,smtp.example.com') on conflict (key) do update set value=excluded.value")
    print(f"\n{sum(results)}/{len(results)} passed" + ("" if ok else " (run aborted)"))
