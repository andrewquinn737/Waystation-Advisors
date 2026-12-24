"""What the suites expect the fixture logins to own on the TEST project (never live). Safe to run again: only adds what is missing.
 - Caleb (test) and Gavin (test) each have one fake mailbox: never read (sync off), its host does not exist, so nothing can be sent from it.
   The domain contains "signal" because interns may only send automatically from those (seq_can_email).
 - Test Admin has one call list with a few fake leads and three fake clients, so the Calls and Clients pages have rows for the browser suites.
Fake data only: example.com addresses, (801) 555-01xx numbers. Run: python3 seed_fixtures.py"""
import json, os
import sb
assert sb.TEST_REF != sb.LIVE_REF
q = sb.test_sql
ACC = json.load(open(os.path.expanduser("~/Projects/First Project/.waystation_test_secrets.json")))["accounts"]
CALEB, GAVIN, ADMIN = "test.caleb.hong@example.com", "test.gavin.hopkinson@example.com", "test.admin@example.com"
for e in (CALEB, GAVIN, ADMIN): sb.guard_pilot(e, ACC[e]["id"])
cal, adm = ACC[CALEB]["id"], ACC[ADMIN]["id"]
BOX, LIST = "fixture.caleb@signal-fixture.test-example.org", "DEMO Admin sheet"

for who, label, box in ((cal, "DEMO Caleb mailbox", BOX), (ACC[GAVIN]["id"], "DEMO Gavin mailbox", BOX.replace("caleb", "gavin"))):
    if q(f"select 1 from email_accounts where email_address='{box}'"): continue
    q(f"""insert into email_accounts (owner_id, label, email_address, imap_host, smtp_host, username, password, mandate, daily_send_limit, source, sync_enabled)
          values ('{who}', '{label}', '{box}', 'x', 'x', 'x', 'x', 'data', 5, 'test', false)""")
# passwords belong in Vault, never in the table (also moves the ones an earlier run left there)
for r in q(f"select id from email_accounts where email_address in ('{BOX}','{BOX.replace('caleb', 'gavin')}') and password is not null"):
    q(f"select set_mailbox_password('{r['id']}', 'Fake-Pass-9z!')")
if not q(f"select 1 from dial_lists where name='{LIST}' and created_by='{adm}' and deleted_at is null"):
    lid = q(f"insert into dial_lists (name, dial_type, status, created_by, mandate) values ('{LIST}', 'seller', 'current', '{adm}', 'ma') returning id")[0]["id"]
    q(f"""insert into dials (list_id, created_by, company_name, full_name, email, company_phone, mobile_phone, city, state, industry, summary, contact_status)
          select '{lid}', '{adm}', 'Demo Company '||g, 'Pat Example '||g, 'demo.admin'||g||'@example.com', '(801) 555-01'||lpad(g::text,2,'0'), '(801) 555-01'||lpad((g+40)::text,2,'0'),
                 'Provo', 'UT', 'Machining', 'A family-run machine shop. Demo record.', 'uncontacted' from generate_series(1,30) g""")
if not q(f"select 1 from clients where full_name='Demo Client 1' and assigned_to='{adm}'"):
    q(f"""insert into clients (client_type, full_name, company_name, city, state, assigned_to, created_by)
          select 'seller', 'Demo Client '||g, 'Demo Client Company '||g, 'Provo', 'UT', '{adm}', '{adm}' from generate_series(1,3) g""")
# a real rep on the test site has the same name; the suites look this login up as "Caleb Hong (test)"
q(f"update profiles set full_name='Caleb Hong (test)' where id='{cal}' and full_name='Caleb Hong'")
print("fixtures ready")
