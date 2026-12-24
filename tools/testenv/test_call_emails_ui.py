"""After-call emails on the screens (real Chrome, http://localhost:5173 + TEST): the admin tab (write, preview, lint, approve, edit clears the approval,
turn off), who may do it, who may read the results, and the status line on the lead card. Uses its own TEST-CE list and removes it.
Run: python3 test_call_emails_ui.py"""
import os, sb
from playwright.sync_api import sync_playwright
from browser_regress import BASE, login, new_page
from test_sequences import q, uid, api, rpc, CALEB, GAVIN, LEAD_A, ADMIN
results = []
def check(name, cond, detail=""):
    results.append(bool(cond)); print(("PASS " if cond else "FAIL ") + name + ("" if cond else f"  -> {str(detail)[:300]}"))
def cleanup(): q("delete from dial_lists where name like 'TEST-CE %'")
SUBJ = "machining work in {{city}}"
E1 = ("Hi {{first_name}},\n\nI tried your cell about {{company}} and wanted to follow up by email. I work with a buyer looking for a machining business in {{state}}, "
      "and he plans to keep the team and the name.\n\nWould you be open to a short call this week?\n\nThanks,\n{{sender_first_name}}")
E2 = "Hi {{first_name}},\n\nI tried you by phone again and wanted to follow up on my note. Would you be open to a short call?\n\nThanks,\n{{sender_first_name}}"
tpl = lambda: (q(f"select subject, email_1, approved_at from call_email_templates where list_id='{lid}'") or [{}])[0]
cleanup()
lid = q(f"insert into dial_lists(name,dial_type,status,created_by,mandate,sort_order) values ('TEST-CE list','seller','current','{uid(CALEB)}','ma',950) returning id")[0]["id"]
try:
    d1, d2 = [q(f"""insert into dials(list_id,created_by,company_name,full_name,email,mobile_phone,city,state,industry,contact_status)
        values ('{lid}','{uid(CALEB)}','ACE FAB {k} LLC','RAE {k}','ce{k.lower()}@testce.example','(801) 555-03{i}0','Provo','UT','Machining','no_response') returning id""")[0]["id"] for i, k in enumerate(["ONE", "TWO"])]
    # ---- permissions
    for who, label in ((CALEB, "intern"), (LEAD_A, "team lead")):
        check(f"{label} can't save, approve, preview or list templates", all(rpc(who, f, **a)[0] != 200 for f, a in (
            ("save_call_email_template", dict(p_list=lid, p_subject=SUBJ, p_email_1=E1, p_email_2=E2)), ("approve_call_email_template", dict(p_list=lid, p_on=True)),
            ("preview_call_email", dict(p_list=lid, p_subject=SUBJ, p_email_1=E1, p_email_2=E2)), ("call_email_overview", {}))))
    s, r = api(ADMIN, "POST", "/call_email_templates", {"list_id": lid, "subject": "x", "email_1": "x", "email_2": "x", "approved_at": "2026-01-01"})
    check("an approval can't be written straight into the table, even by an admin", s != 200 and s != 201 or not r, (s, r))
    with sync_playwright() as pw:
        b = pw.chromium.launch(channel="chrome", headless=True)
        ctx = b.new_context(viewport={"width": 1280, "height": 900}); errs = []; p = new_page(ctx, errs); login(p, "admin")
        p.goto(BASE + "admin.html#callemails"); p.wait_for_selector("#ceList .sup-row", timeout=20000)
        p.fill("#ceSearch", "TEST-CE"); row = p.locator("#ceList .sup-row"); check("admin tab lists the list, off by default", row.count() == 1 and "Off" in row.inner_text(), row.all_inner_texts())
        row.locator("button").click(); p.wait_for_selector("#ceE1")
        p.fill("#ceSubj", "opportunity \u2014 {{nope}}"); p.fill("#ceE1", "Hi"); p.fill("#ceE2", "Hi"); p.wait_for_function("document.querySelector('#ceErr').innerText.length > 0", timeout=8000)
        check("bad text explains what is wrong", "nope" in p.inner_text("#ceErr"), p.inner_text("#ceErr"))
        p.click("#ceOn"); p.wait_for_timeout(1500)
        check("bad text can't be approved", not p.locator(".cr-modal-bd").count() and tpl().get("approved_at") is None)
        p.fill("#ceSubj", SUBJ); p.fill("#ceE1", E1); p.fill("#ceE2", E2); p.wait_for_function("document.querySelector('.ce-sample pre')?.innerText.startsWith('Hi Rae')", timeout=8000)
        check("good text: no errors, preview filled in with a real lead", p.inner_text("#ceErr") == "" and "Ace Fab" in p.inner_text("#cePrev") and "{{" not in p.inner_text("#cePrev"), (p.inner_text("#ceErr"), p.inner_text("#cePrev")[:200]))
        p.screenshot(path=os.environ.get("TMPDIR","/tmp")+"/ce_editor.png")
        p.click("#ceOn"); p.wait_for_selector(".cr-modal-bd [data-y]"); check("asks before turning on; not approved yet", tpl().get("approved_at") is None)
        p.click(".cr-modal-bd [data-y]"); p.wait_for_function("document.querySelector('#cePill').innerText === 'On'", timeout=8000)
        check("approved in the database", tpl().get("approved_at") is not None)
        p.focus("#ceSubj"); p.keyboard.press("End"); p.keyboard.type(" area"); p.click("#ceSave"); p.wait_for_function("document.querySelector('#cePill').innerText.startsWith('Draft')", timeout=8000)
        check("editing approved text pauses it until approved again", tpl().get("approved_at") is None and tpl()["subject"].endswith("area"), tpl())
        p.click("#ceOn"); p.wait_for_selector(".cr-modal-bd [data-y]"); p.click(".cr-modal-bd [data-y]"); p.wait_for_function("document.querySelector('#cePill').innerText === 'On'", timeout=8000)
        # ---- a real call row made by the caller creates the waiting email; the card shows it
        q(f"""insert into email_verifications(email,result,checked_at,source) values ('ceone@testce.example','ok',now(),'test') on conflict (email) do update set result='ok', checked_at=now()""")
        p.fill("#ceE1", E1 + " "); p.keyboard.press("Escape"); p.wait_for_timeout(500)
        check("Esc with unsaved changes asks first", p.locator(".cr-modal-bd").count() == 1, p.locator(".cr-modal-bd").count())
        p.click(".cr-modal-bd [data-y]"); p.wait_for_timeout(1200); check("then closes", p.locator(".ad-sheet-bd").count() == 0)
        check("list shows On", "On" in p.locator("#ceList .sup-row .cp-pill").inner_text())
        p.set_viewport_size({"width": 375, "height": 812}); p.wait_for_timeout(300); p.locator("#ceList .sup-row button").click(); p.wait_for_selector("#ceE1"); p.wait_for_timeout(800)
        p.screenshot(path=os.environ.get("TMPDIR","/tmp")+"/ce_editor_375.png")
        check("editor fits a phone (no sideways scroll)", p.evaluate("document.documentElement.scrollWidth <= 376 && document.querySelector('.ce-sheet').scrollWidth <= document.querySelector('.ce-sheet').clientWidth"))
        check("no page errors on the admin screen", not errs, errs[:4]); ctx.close()
        q(f"""insert into call_emails(dial_id,list_id,caller_id,step,status,reason,call_day,due_at,expires_at) values
              ('{d1}','{lid}','{uid(CALEB)}',1,'waiting',null,current_date,now()+interval '2 days',now()+interval '5 days'),
              ('{d2}','{lid}','{uid(CALEB)}',1,'skipped','No first name on file',current_date,now(),now()+interval '5 days')""")
        check("the caller can read the status of his own lead", len(api(CALEB, "GET", f"/call_emails?dial_id=eq.{d1}&select=status")[1] or []) == 1)
        check("another intern can't", (api(GAVIN, "GET", f"/call_emails?dial_id=eq.{d1}&select=status")[1] or []) == [])
        check("the caller can't change it", (api(CALEB, "PATCH", f"/call_emails?dial_id=eq.{d1}", {"status": "sent"})[1] or []) == [] or q(f"select status from call_emails where dial_id='{d1}'")[0]["status"] == "waiting")
        ctx = b.new_context(viewport={"width": 1280, "height": 900}); errs = []; p = new_page(ctx, errs); login(p, "intern")
        for d, want in ((d1, "1st after-call email waiting to send"), (d2, "No first name on file")):
            p.goto(BASE + f"dials.html?dial={d}"); 
            try: p.wait_for_selector("#callEmailStatus:not(.hidden)", timeout=15000); txt = p.inner_text("#callEmailStatus")
            except Exception as e: txt = str(e)[:150] + p.url
            check(f"lead card says: {want}", want in txt, txt)
        p.screenshot(path=os.environ.get("TMPDIR","/tmp")+"/ce_card.png")
        p.goto(BASE + "admin.html#callemails"); p.wait_for_timeout(2500); check("an intern doesn't see the admin tab", not p.locator("#ceList .sup-row").count())
        check("no page errors on the lead card", not [e for e in errs if "admin" not in e], errs[:4]); b.close()
finally:
    cleanup(); q("delete from email_verifications where email='ceone@testce.example'")
print(f"{sum(results)}/{len(results)} passed"); raise SystemExit(0 if all(results) else 1)
