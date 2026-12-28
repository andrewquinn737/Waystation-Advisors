"""Active/idle inbox refresh (TEST): the owner's presence decides how soon a mailbox is due. Everything runs in one rolled-back
transaction on throwaway timings, so no mailbox is read and nothing is kept. Run: python3 test_active_refresh.py"""
import json, sb
from test_sequences import q, uid
ME = uid("test.caleb.hong@example.com"); res = []
def ok(n, c, x=""): res.append(bool(c)); print("PASS" if c else "FAIL", n, "" if c else x)
BOX = q(f"select id from email_accounts where owner_id='{ME}' order by created_at limit 1")[0]["id"]
def case(age, active, fresh=25, idle=300, owner="null"):
    pres = f"insert into user_presence values ('{ME}', now() - interval '{active}') on conflict (user_id) do update set last_active_at = excluded.last_active_at;" if active else f"delete from user_presence where user_id='{ME}';"
    sql = f"""do $$ declare n int; begin {pres}
      update email_accounts set sync_enabled=true, sync_lease_until=null, last_synced_at=now() - interval '{age}' where id='{BOX}';
      select count(*) into n from claim_email_accounts(1, {owner}, '{BOX}', {fresh}, 60, {idle});
      raise exception 'CLAIMED=%', n; end $$"""
    try: sb.test_sql(sql)
    except Exception as e: return "CLAIMED=1" in (str(e) + str(getattr(e, "body", "")))
    raise SystemExit("the block did not roll back")
ok("on the site: due after 30 seconds", case("30 seconds", "20 seconds"))
ok("on the site: not due after 15 seconds", not case("15 seconds", "20 seconds"))
ok("not on the site: not due after 2 minutes", not case("2 minutes", None))
ok("not on the site: due after 5 minutes", case("301 seconds", None))
ok("left 4 minutes ago: back to the slow pace", not case("2 minutes", "4 minutes"))
ok("opening Messages checks right away, active or not", case("30 seconds", None, 20, 0, f"'{ME}'"))
ok("the previous version of the function's call still works", q(f"select count(*) n from claim_email_accounts(p_limit:=0, p_owner:=null, p_account:=null, p_fresh_seconds:=90, p_lease_seconds:=60)")[0]["n"] == 0)
j = q("select schedule, command ilike '%email_sync_runs_due%' c, command ilike '%x-cron-secret%' s from cron.job where jobname='email-sync-poll'")[0]
ok("the job runs every 30 seconds, only when mailboxes are due", j["schedule"] == "30 seconds" and j["c"] and j["s"], j)
g = q("""select has_function_privilege('authenticated','public.touch_presence()','execute') a, has_function_privilege('anon','public.touch_presence()','execute') b,
 has_function_privilege('authenticated','public.claim_email_accounts(int,uuid,uuid,int,int,int)','execute') c, has_function_privilege('authenticated','public.email_sync_runs_due()','execute') d,
 has_table_privilege('authenticated','public.user_presence','select') e""")[0]
ok("signed-in people can only say 'I'm here'", g == {"a": True, "b": False, "c": False, "d": False, "e": False}, g)
print(f"\n{sum(res)}/{len(res)} passed"); raise SystemExit(0 if all(res) else 1)
