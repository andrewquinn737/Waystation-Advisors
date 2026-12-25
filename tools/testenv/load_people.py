"""20 people on the site at once (TEST). Records the requests a real browser makes when a person opens Profile, Calls, Inbox and Clients, then replays them
as N people (own login, own 400-lead list) for ~45 seconds with short pauses, while they also log calls and read live mail and the inbox check keeps running.
Each one is a much busier user than a real one (a new page every 2-5 seconds). Writes only to its own 'TEST-LOAD people' lists, removed at the end.
Run: python3 load_people.py [people=20] [seconds=45] [nosync = leave out the inbox checks, to see what they cost]
[normal = a new page every 15-30 seconds, like a real person; without it, every 2-5 seconds]"""
import sb, json, sys, time, random, threading, urllib.request, urllib.error, re
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from playwright.sync_api import sync_playwright
from test_sequences import q, uid, login as tok, SEC, URL, ANON
import browser_regress as br
N = int(sys.argv[1]) if len(sys.argv) > 1 else 20; SECS = int(sys.argv[2]) if len(sys.argv) > 2 else 45; NOSYNC = "nosync" in sys.argv; PACE = (15, 30) if "normal" in sys.argv else (2, 5)
PAGES = ["profile", "dials", "messages", "clients"]
def ok_user(e):
    try: sb.guard_pilot(e); return True
    except BaseException: return False
have = {r["id"] for r in q("select id from profiles")}
FIX = [e for e, a in SEC["accounts"].items() if e.endswith("@example.com") and a["id"] in have and ok_user(e)]
PEOPLE = [FIX[i % len(FIX)] for i in range(N)]          # fixture logins only; a few people are the same login in a second browser
LISTS, LEADS = {}, {}
RECORDER = "test.caleb.hong@example.com"
def record():
    out = {}
    with sync_playwright() as pw:
        b = pw.chromium.launch(channel="chrome", headless=True); p = br.new_page(b.new_context(), []); br.login(p, "intern")
        for pg in PAGES:
            got = []
            h = lambda r: got.append((r.method, r.url, r.post_data, r.headers.get("prefer"), r.headers.get("range"))) if URL in r.url and "/auth/" not in r.url and r.method in ("GET", "POST", "HEAD") else None
            p.on("request", h); p.goto(br.BASE + pg + ".html" + (f"?list={LISTS[RECORDER]}" if pg == "dials" else "")); p.wait_for_timeout(5000); p.remove_listener("request", h)
            out[pg] = [g for g in got if g[0] in ("GET", "HEAD") or "/rpc/" in g[1] or g[1].endswith("/email-sync")]
        b.close()
    return out
stats, errors, lock = defaultdict(list), defaultdict(int), threading.Lock()
def call(tag, token, method, url, body=None, prefer=None, rng=None):
    h = {"apikey": ANON, "Authorization": "Bearer " + token, "Content-Type": "application/json", "User-Agent": "Mozilla/5.0"}
    if prefer: h["Prefer"] = prefer
    if rng: h["Range"] = rng
    t = time.time(); d = b""
    try:
        with urllib.request.urlopen(urllib.request.Request(url, method=method, data=body.encode() if body else None, headers=h), timeout=60) as f: d = f.read()
    except urllib.error.HTTPError as e:
        with lock: errors[f"{tag} {e.code} {url.split('?')[0].split('/')[-1]} {e.read()[:90]!r}"] += 1
    except Exception as e:
        with lock: errors[f"{tag} {type(e).__name__} {url.split('?')[0].split('/')[-1]}"] += 1
    with lock: stats[tag].append(time.time() - t)
    return d
def person(i, email, rec, boxes, stop):
    t, me, rid, mine = tok(email), uid(email), uid(RECORDER), LEADS[email]; first = PACE[1] / 2 if PACE[0] > 5 else 3; own = lambda x: (x or "").replace(rid, me).replace(LISTS[RECORDER], LISTS[email]); rnd = random.Random(i); time.sleep(rnd.random() * first)
    with ThreadPoolExecutor(6) as px:     # a browser opens about six requests at a time
        while time.time() < stop:
            pg = rnd.choice(["dials", "dials", "messages", "messages", "profile", "clients"]); t0 = time.time()
            list(px.map(lambda r: call("request", t, r[0], own(r[1]), own(r[2]) or None, r[3], r[4]),
                        [r for r in rec[pg] if not r[1].endswith("email-sync")]))
            with lock: stats["page " + pg].append(time.time() - t0)
            if pg == "messages" and not NOSYNC: px.submit(call, "inbox check (background)", t, "POST", URL + "/functions/v1/email-sync", "{}")
            if pg == "messages": call("read a live mailbox", tok("test.admin@example.com"), "POST", URL + "/functions/v1/email-live", json.dumps(dict(action="list", account_id=rnd.choice(boxes), kind="inbox", offset=0, limit=20)))
            if pg == "dials":
                d = rnd.choice(mine)
                call("log a call", t, "POST", URL + "/rest/v1/calls", json.dumps(dict(user_id=me, mode="native", dial_id=d, list_id=LISTS[email], dial_method="company", to_number=NUM)), "return=minimal")
                call("save an outcome", t, "PATCH", URL + f"/rest/v1/dials?id=eq.{d}", json.dumps({"contact_status": rnd.choice(["no_response", "uncontacted"])}), "return=minimal")
            time.sleep(rnd.uniform(*PACE))
def cleanup():
    q("delete from calls where list_id in (select id from dial_lists where name like 'TEST-LOAD people%')"); q("delete from dial_lists where name like 'TEST-LOAD people%'")
if __name__ == "__main__":
    NUM = q("select test_call_policy_internal()->'allow'->>0 n")[0]["n"]
    boxes = [r["id"] for r in q("select id from email_accounts where imap_host<>'x' order by random() limit 20")]
    cleanup(); conns = []
    try:
        for e in dict.fromkeys(PEOPLE):
            LISTS[e] = q(f"insert into dial_lists(name,dial_type,status,created_by,mandate,sort_order) values ('TEST-LOAD people {e[:12]}','seller','current','{uid(e)}','ma',990) returning id")[0]["id"]
            LEADS[e] = [r["id"] for r in q(f"insert into dials(list_id,created_by,company_name,full_name,company_phone,city,state,industry,summary,contact_status) select '{LISTS[e]}','{uid(e)}','Load Co '||g,'Pat '||g,'(801) 555-0400','Provo','UT','Machining',repeat('A plain summary line for a lead. ',12),'uncontacted' from generate_series(1,400) g returning id")]
        rec = record(); print({k: len(v) for k, v in rec.items()}, "requests per page;", len(PEOPLE), "people,", len(FIX), "logins")
        for e in PEOPLE: tok(e)
        time.sleep(60)   # adding ~8,000 leads is heavy and is not something people do while working: let the server settle first
        stop = time.time() + SECS
        th = [threading.Thread(target=person, args=(i, e, rec, boxes, stop)) for i, e in enumerate(PEOPLE)]
        [x.start() for x in th]
        while time.time() < stop:
            try: conns.append(q("select count(*) n, count(*) filter (where state='active') a, count(*) filter (where wait_event_type='Lock') l from pg_stat_activity")[0])
            except Exception as e: errors["connection check " + str(e)[:80]] += 1
            time.sleep(3)
        [x.join() for x in th]
    finally: cleanup()
    pc = lambda v, p: sorted(v)[min(len(v) - 1, int(len(v) * p))]
    for k, v in sorted(stats.items()): print(f"{k:26} n={len(v):5} median {pc(v,.5):5.2f}s  95% {pc(v,.95):5.2f}s  worst {max(v):5.2f}s")
    print("database connections: most", max(c["n"] for c in conns), "of 60; running at once", max(c["a"] for c in conns), "; waiting on locks", max(c["l"] for c in conns))
    total = sum(len(v) for k, v in stats.items() if not k.startswith("page")); bad = sum(errors.values())
    print(f"{total} requests, {bad} failed"); [print("  ", n, k) for k, n in sorted(errors.items(), key=lambda x: -x[1])[:12]]
    slow = pc(stats["page dials"] + stats["page messages"], .95); passed = bad == 0 and slow < 6
    print("PASS" if passed else "FAIL", f"{len(PEOPLE)} people at once (no failures, 95% of Calls/Inbox pages under 6s: {slow:.1f}s)"); raise SystemExit(not passed)
