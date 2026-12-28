"""Calls page: when the first list's reply comes back after the second list was tapped, the second list must stay on screen. Needs :5173 + TEST."""
import re, sb
from playwright.sync_api import sync_playwright
from browser_regress import BASE, login, new_page
res = []
def ok(n, c, d=""): res.append(bool(c)); print("PASS" if c else "FAIL", n, "" if c else d)
adm = sb.test_sql("select id from profiles where full_name='Test Admin'")[0]["id"]; ids = {}
def clean(): sb.test_sql("delete from dials where company_name like 'TEST-LS %'"); sb.test_sql("delete from dial_lists where name like 'TEST-LS %'")
try:
    clean()
    for i, k in enumerate("AB"):
        ids[k] = sb.test_sql(f"insert into dial_lists(name,dial_type,status,created_by,mandate,sort_order) values ('TEST-LS {k}','seller','current','{adm}','ma',{903 + i}) returning id")[0]["id"]
        sb.test_sql(f"insert into dials(list_id,created_by,company_name,full_name,mobile_phone) values ('{ids[k]}','{adm}','TEST-LS Co {k}','Rae {k}','(614) 555-010{i}')")
    with sync_playwright() as pw:
        b = pw.chromium.launch(channel="chrome", headless=True); p = new_page(b.new_context(viewport={"width": 1280, "height": 900}, service_workers="block"), []); login(p, "admin")
        def tab(k):
            s = f'.dial-tab[data-id="{ids[k]}"]'
            if not p.query_selector(s) and p.query_selector("#dialTabMoreBtn"): p.click("#dialTabMoreBtn")
            p.click(s)
        p.goto(BASE + "dials.html"); p.wait_for_selector(".dial-tab", timeout=20000); p.wait_for_timeout(4000)
        held = []   # list A's reply is held back until B is on screen
        p.route(re.compile(r"/rest/v1/dials\?select=\*&list_id=eq\." + ids["A"]), lambda r: held.append(r))
        tab("A"); p.wait_for_timeout(1000); tab("B")
        p.wait_for_function("document.querySelector('#dialsTableWrap').innerText.includes('TEST-LS Co B')", timeout=20000)
        ok("the first list's reply was held back", len(held) >= 1, len(held))
        for r in held: r.continue_()
        p.wait_for_timeout(3000); t = p.inner_text("#dialsTableWrap")
        ok("a late reply for the first list does not replace the second", "TEST-LS Co B" in t and "TEST-LS Co A" not in t, t[:200])
        b.close()
finally: clean()
print(f"{sum(res)}/{len(res)} passed"); raise SystemExit(not all(res))
