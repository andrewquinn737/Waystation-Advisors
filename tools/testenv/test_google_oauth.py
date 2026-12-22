"""Google sign-in mailbox rows on the TEST project (no Google key needed: checks validation, storage and the safety limits)."""
import sb, json, os, urllib.request, urllib.error
SEC = json.load(open(os.path.expanduser("~/Projects/First Project/.waystation_test_secrets.json")))
FN = f"https://{sb.TEST_REF}.supabase.co/functions/v1/mailbox-admin"
ok = []
def call(body):
    r = urllib.request.Request(FN, method="POST", data=json.dumps(body).encode(), headers={"Content-Type": "application/json", "x-admin-api-key": SEC["mailbox_admin_api_key"]})
    try:
        with urllib.request.urlopen(r, timeout=120) as f: return f.status, json.load(f)
    except urllib.error.HTTPError as e: return e.code, json.loads(e.read())
def check(n, c, d=""): ok.append(bool(c)); print(("PASS " if c else "FAIL ") + n + ("" if c else f" -> {str(d)[:300]}"))
def up(**kw): return call({"action": "bulk_upsert", "mailboxes": [{"email": "test-goog-1@example.com", "owner_email": "test.gavin.hopkinson@example.com", **kw}]})[1]["results"][0]
def row(): return sb.test_sql("select id, auth_method, imap_host, smtp_host, username, sync_enabled, send_paused_reason, password, password_secret_id from email_accounts where email_address='test-goog-1@example.com'")
CLEAN = "delete from email_accounts where email_address ilike 'test-goog-%'"
try:
    sb.test_sql(CLEAN)
    check("new row still needs a password", up(provider="google")["status"] == "error")
    check("password + google refused", up(auth_method="google_oauth", password="x")["status"] == "error")
    check("other username refused", up(auth_method="google_oauth", username="boss@example.com")["status"] == "error")
    r = up(auth_method="google_oauth", imap_host="imap.example.com", smtp_host="smtp.example.com")
    x = row(); check("custom hosts never stored", all(a["imap_host"] == "imap.gmail.com" for a in x), (r, x))
    sb.test_sql(CLEAN)
    r = up(auth_method="google_oauth", send_paused_reason="Warming up"); x = row()
    check("created paused, no password, sync off", r["status"] == "created" and x and x[0]["auth_method"] == "google_oauth" and x[0]["send_paused_reason"] == "Warming up" and not x[0]["sync_enabled"] and not x[0]["password"] and not x[0]["password_secret_id"], (r, x))
    r = up(daily_send_limit=10); check("update keeps google sign-in", r["status"] == "updated" and row()[0]["auth_method"] == "google_oauth", r)
    c, r = call({"action": "check_login", "account_id": row()[0]["id"]})
    check("check_login uses google and says it is not set up", r.get("method") == "google_oauth" and "GOOGLE_SA_JSON" in json.dumps(r) and not r["smtp"]["ok"], r)
    for col, v in (("imap_host", "evil.example.com"), ("smtp_host", "evil.example.com"), ("username", "boss@example.com")):
        try: sb.test_sql(f"update email_accounts set {col}='{v}' where email_address='test-goog-1@example.com'"); check(f"db blocks {col}", False)
        except RuntimeError as e: check(f"db blocks {col}", "email_accounts_google_oauth_chk" in str(e), e)
finally:
    sb.test_sql(CLEAN); print(f"{sum(ok)}/{len(ok)} passed")
