"""Inbox page (TEST, real Chrome): after the automatic check the list loads a second time only when there is something new.
The inbox check itself is faked in the browser, so no mail server is contacted. Adds one stored email to a fixture mailbox and removes it.
Run: python3 test_inbox_refresh.py"""
import json, time, uuid
from playwright.sync_api import sync_playwright
import browser_regress as br
from test_sequences import q, uid
ME = uid("test.caleb.hong@example.com"); TAG = "TEST-REFRESH " + uuid.uuid4().hex[:8]; res = []
def ok(n, c, x=""): res.append(bool(c)); print("PASS" if c else "FAIL", n, x)
BOX = q(f"select id from email_accounts where owner_id='{ME}' order by created_at limit 1")[0]["id"]
def add(subject, ago="0 seconds"): q(f"insert into email_messages(account_id,thread_id,direction,from_address,from_name,to_addresses,subject,snippet,sent_at,is_read,is_system) values ('{BOX}',gen_random_uuid(),'inbound','nobody@refresh-test.example','Refresh Test','[]','{subject}','hello',now()-interval '{ago}',true,false)")
def visit(p, inserted, during=None):
    lists, badge = [], []
    def seen(r):
        if "/email_messages?" in r.url and "thread_id" in r.url and "limit=100" in r.url: lists.append(r.url)
        if "/email_messages?" in r.url and "is_read=eq.false" in r.url: badge.append(r.url)
    def fake(route):
        if during: during()
        p.wait_for_timeout(1500)
        route.fulfill(status=200, headers={"access-control-allow-origin": "*", "access-control-allow-headers": "*"}, content_type="application/json", body=json.dumps({"ok": True, "results": [{"account_id": BOX, "inserted": inserted}]}))
    p.on("request", seen); p.route("**/functions/v1/email-sync", fake)
    p.goto(br.BASE + "messages.html"); p.wait_for_timeout(9000)
    p.remove_listener("request", seen); p.unroute("**/functions/v1/email-sync")
    return len(lists), len(badge), p.inner_text("body")
try:
    add(TAG + " first", "1 minute")
    with sync_playwright() as pw:
        b = pw.chromium.launch(channel="chrome", headless=True); errs = []; p = br.new_page(b.new_context(), errs); br.login(p, "intern")
        n, u, t = visit(p, 0); ok("nothing new: the list loads once", n == 1 and TAG + " first" in t, n); ok("unread count asked once", u == 1, u)
        n, u, t = visit(p, 1); ok("check brought mail in: the list loads again", n == 2, n)
        n, u, t = visit(p, 0, lambda: add(TAG + " second")); ok("mail stored by the background job meanwhile still shows", n == 2 and TAG + " second" in t, n)
        # Left open and untouched: mail the background check stores shows up by itself, once; and the page has said someone is here.
        lists = []; p.on("request", lambda r: lists.append(r.url) if "/email_messages?" in r.url and "thread_id" in r.url and "limit=100" in r.url else None)
        p.route("**/functions/v1/email-sync", lambda r: r.fulfill(status=200, headers={"access-control-allow-origin": "*", "access-control-allow-headers": "*"}, content_type="application/json", body='{"ok":true,"results":[]}'))
        q(f"delete from user_presence where user_id='{ME}'"); p.evaluate("localStorage.removeItem('ws_presence_at')")
        p.goto(br.BASE + "messages.html"); p.wait_for_timeout(6000); before = len(lists)
        ok("opening a page marks the person as here", q(f"select count(*) n from user_presence where user_id='{ME}' and last_active_at > now() - interval '1 minute'")[0]["n"] == 1)
        add(TAG + " arrived"); t0 = time.time()
        while time.time() - t0 < 45 and TAG + " arrived" not in p.inner_text("body"): p.wait_for_timeout(500)
        ok("new mail shows without touching the page", TAG + " arrived" in p.inner_text("body"), f"{time.time() - t0:.0f}s"); p.wait_for_timeout(32000)
        ok("and the list reloaded once for it", len(lists) - before == 1, len(lists) - before); p.unroute("**/functions/v1/email-sync")
        # The Inbox page doesn't use the mailbox lookup itself, so look at two other pages: the first asks, the second must not.
        asked = []; p.on("request", lambda r: asked.append(r.url) if "/email_accounts?select=id&owner_id" in r.url else None)
        p.goto(br.BASE + "clients.html"); p.wait_for_timeout(4000); first = len(asked)
        p.goto(br.BASE + "profile.html"); p.wait_for_timeout(4000)
        ok("mailbox lookup asked on the first page, not the second", first == 1 and len(asked) == 1, (first, len(asked)))
        keys = p.evaluate("Object.keys(sessionStorage).filter(k => k.startsWith('sc_')).length"); ok("lookups are remembered", keys > 0, keys)
        p.evaluate("document.getElementById('signOutBtn').click()"); p.wait_for_timeout(3000)
        left = p.evaluate("Object.keys(sessionStorage).filter(k => k.startsWith('sc_')).length"); ok("signing out forgets them", left == 0, left)
        b.close()
finally: q(f"delete from email_messages where subject like '{TAG}%'")
print(f"{sum(res)}/{len(res)}"); raise SystemExit(not all(res))
