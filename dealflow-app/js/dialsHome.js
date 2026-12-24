// Dials home: ONE call sheet sorted by priority.
//   Sheet: priority groups built from my_followups (groups 1-2) and the list's dials (groups 3-11); a company shows once,
//          in the highest group it qualifies for. dials.js owns the list data and the company card; this file owns the sheet.
import { supabase } from "./supabaseClient.js";
import { escapeHtml as esc } from "./clientForm.js";
import { skeletonSheetHtml } from "./placeholders.js";

const TZ = "America/Denver";
const PAGE = 100; // rows rendered per group before "Show more"
const $ = (id) => document.getElementById(id);
const KIND = { call: "Call", call_company: "Call company line", linkedin: "LinkedIn", reply: "Reply" };
const CALL_KINDS = ["call", "call_company"];
const STEP = { call: "Call mobile", call_company: "Call company line", linkedin: "LinkedIn", email: "Email", followup_email: "Follow-up email", reply: "Reply" };
const DO = { call: "Call", call_company: "Call the office", linkedin: "Connect on LinkedIn", reply: "Answer their email" };
const validTz = (z) => { try { new Intl.DateTimeFormat("en-CA", { timeZone: z }); return true; } catch { return false; } };
const localDate = (tz) => new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
const dayDiff = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / 86400000);


// Priority groups, top to bottom. Number + label carry the meaning; colour (css/dialsHome.css) is only a faint 3px stripe.
// n is the internal group id (CSS stripe colour); the number on screen is the position in the list this person sees.
// Busy callbacks share "Callback - Interested"; a finished sequence shares "No Response". "In sequence" (emailing / waiting on a later call step) is shown to everyone, so no company on a tab is ever hidden.
const GROUPS = [
  { n: 1, label: "Overdue Calls" }, { n: 2, label: "Call Today" }, { n: 3, label: "Call Whenever" }, { n: 4, label: "Intro Calls" },
  { n: 5, label: "Callback - Interested" },
  { n: 6, label: "No outcome logged" }, // called, but nobody picked how it went (not part of Autodial's queue); sits with No Response
  { n: 7, label: "No Response" },
  { n: 8, label: "In sequence" }, // emailing or in the 3-step call follow-up; nothing due yet (shows the next step + date)
  { n: 10, label: "Dead Number" }, { n: 11, label: "Not Interested" },
  { n: 9, label: "Finished numbers" }, // no response after the mobile twice + the company line once: gray, at the very bottom
];
const byName = (a, b) => (a.d.company_name || a.d.full_name || "").localeCompare(b.d.company_name || b.d.full_name || "", undefined, { sensitivity: "base" });
const byCallback = (a, b) => (a.d.callback_at ? Date.parse(a.d.callback_at) : Infinity) - (b.d.callback_at ? Date.parse(b.d.callback_at) : Infinity) || byName(a, b);
const byNext = (a, b) => String(a.next?.due_on || "9999").localeCompare(String(b.next?.due_on || "9999")) || byName(a, b);
const SORT = { 1: null, 2: null, 4: byCallback, 5: byCallback, 7: byNext, 8: byNext };
const sameDay = (a, b) => a.toDateString() === b.toDateString();
function callbackText(iso) {
  const d = new Date(iso), now = new Date(), day = 86400000;
  const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }).replace(/\s/g, "").toLowerCase();
  const when = sameDay(d, now) ? "Today" : sameDay(d, new Date(now.getTime() + day)) ? "Tomorrow" : sameDay(d, new Date(now.getTime() - day)) ? "Yesterday"
    : d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  return { text: `${when} ${time}`, missed: d.getTime() < Date.now() - 30 * 60000 };
}

export function initDialsHome({ profile, getList, getDials, openCard, isSheet, isHidden, rowIcons, wireIcons, loadFailed, loadFailedHtml, onChange, goToList }) {
  let tasks = [], taskDials = [], tagIdx = null, followErr = "", firstLoadDone = false, slowLoad = false;
  const isAdmin = profile?.role === "admin";
  const myGroups = GROUPS.filter((g) => !g.adminOnly || isAdmin).map((g, i) => ({ ...g, num: i + 1 }));
  let nextByDial = new Map(); // dial_id -> its next upcoming step (for group 8 "In sequence")
  let emptyText = "You're all caught up.", groups = [], allLists = false, otherCount = 0; // follow-ups from other tabs are hidden unless allLists
  const tz = validTz(profile?.timezone) ? profile.timezone : TZ;
  const wrap = () => $("dialsTableWrap");
  const openState = new Map(), shown = new Map(); // group n -> open? / rows rendered

  // ---- tasks (my_followups) -------------------------------------------------------------------------------------
  const rank = (t) => (t.kind === "reply" ? 0 : 1);
  async function loadFollowups() {
    const { data, error } = await supabase.from("my_followups").select("*").eq("owner_id", profile.id).limit(500);
    if (error) { followErr = "Couldn't load follow-ups."; firstLoadDone = true; if (isSheet()) renderSheet(); return; }
    const fresh = (data || []).filter((t) => KIND[t.kind] && !["done", "skipped"].includes(t.status) && (!t.owner_id || t.owner_id === profile.id))
      .map((t, i) => ({ t, i })).sort((a, b) => rank(a.t) - rank(b.t) || String(a.t.due_on).localeCompare(String(b.t.due_on)) || a.i - b.i).map((x) => x.t);
    const ids = [...new Set(fresh.map((t) => t.dial_id))], rows = [];
    for (let i = 0; i < ids.length; i += 60) {
      const { data: d, error: de } = await supabase.from("dials").select("*").in("id", ids.slice(i, i + 60));
      // The companies behind the tasks could not be read: keep what was loaded before instead of dropping Past due / Due today rows
      // into "In sequence", and say so.
      if (de) { followErr = tasks.length ? "Couldn't refresh follow-ups. Showing the last ones that loaded." : "Couldn't load follow-ups."; firstLoadDone = true; if (isSheet()) renderSheet(); return; }
      rows.push(...(d || []));
    }
    followErr = "";
    const byId = new Map(rows.map((d) => [d.id, d]));
    taskDials = ids.map((id) => byId.get(id)).filter(Boolean);
    // next upcoming step per company in a running sequence (one query; RLS limits rows to what this person may see)
    const { data: up } = await supabase.from("sequence_tasks").select("dial_id, kind, due_on, seq_day")
      .in("status", ["pending", "queued"]).gt("due_on", localDate(tz)).order("due_on").limit(5000);
    nextByDial = new Map();
    for (const u of up || []) if (!nextByDial.has(u.dial_id)) nextByDial.set(u.dial_id, u);
    tasks = fresh.filter((t) => byId.has(t.dial_id));
    firstLoadDone = true;
    tagIdx = null; // the tasks changed: tags are worked out again
    if (isSheet()) renderSheet();
    try { onChange?.(); } catch { /* the page re-draws its list */ }
  }

  // ---- the sheet: which group does a company belong in? ------------------------------------------------------------
  // Active email sequence with nothing due: not shown (it surfaces when a step is due). Appointments (4-6) always show.
  function groupFor(d) {
    const st = d.contact_status || "uncontacted", seq = d.sequence === "email5" || d.sequence === "call3";
    const running = seq && (d.seq_state === "active" || d.seq_state === "awaiting_copy");
    if (st === "intro_call_scheduled") return 4;
    if (st === "callback_interested") return 5;
    if (st === "busy_callback") return 5;
    // "No response, try again" (orange) dials always stay on the sheet, in the No Response list at the bottom, even while a call follow-up
    // still has later steps waiting. (They used to disappear for everyone but admins until their next step was due.)
    if (st === "no_response") return 7;
    if (running) return 8; // in sequence, nothing due today (due steps were already placed in groups 1-2); everyone sees these
    // A sequence that ran its course without reaching the owner (email 5-step or the 3-step call follow-up)
    if (seq && d.seq_state === "completed" && (st === "no_response" || st === "uncontacted")) return 7;
    if (st === "no_response") return 7;
    if (st === "unable_to_contact") return 10;
    if (st === "not_interested") return 11;
    if (st === "uncontacted") return d.last_called_at ? 6 : 3; // called, but no outcome picked yet
    return 3; // any other / unknown status: still listed (never hidden), with the not-called-yet dials
  }
  // ---- tags: where a company is in the sequence ---------------------------------------------------------------------
  // The Dials page is one plain alphabetical sheet; every row carries one of these tags and the sheet is ordered by tag first
  // (Overdue, Call today, Call whenever, ...), then by name. The Powerdialer / Autodial only ever work the first three.
  const TAGS = {
    unlogged: { rank: 5.5, key: "unlogged", label: "No outcome logged" }, // called, nobody picked how it went: sorted just above No Response, never auto-dialed
    overdue: { rank: 1, key: "overdue", label: "Overdue" },
    today: { rank: 2, key: "today", label: "Call today" },
    whenever: { rank: 3, key: "whenever", label: "Call whenever" },
    intro: { rank: 4, key: "intro", label: "Intro call" },
    callback: { rank: 5, key: "callback", label: "Callback" },
    wait: { rank: 6, key: "wait", label: "No need to call" }, // called already; the next round is not due yet (or the sequence is finished)
    done: { rank: 7, key: "done", label: "Calls complete" }, // not interested / unable to contact
    finished: { rank: 8, key: "finished", label: "Finished numbers" }, // no response, every number tried: the bottom of the sheet
  };
  function tasksByDial() {
    if (!tagIdx) { tagIdx = new Map(); for (const t of tasks) (tagIdx.get(t.dial_id) || tagIdx.set(t.dial_id, []).get(t.dial_id)).push(t); }
    return tagIdx;
  }
  const sameLocalDay = (ms) => new Date(ms).toLocaleDateString("en-CA", { timeZone: tz }) === localDate(tz);
  // Finished numbers: no response after the mobile twice and the company line once (only one number on file: that number twice).
  function isFinished(d) {
    if (d.contact_status !== "no_response" || !d._calls) return false;
    const { mob, co } = d._calls, hasM = !!d.mobile_phone, hasC = !!d.company_phone;
    if (hasM && hasC) return mob >= 2 && co >= 1;
    return hasM ? mob >= 2 : hasC ? co >= 2 : false;
  }
  // No Response with nothing scheduled: the next number still owed a call, 2 days after the last call.
  function nextUnscheduled(d) {
    const { mob, co } = d._calls, hasM = !!d.mobile_phone, hasC = !!d.company_phone;
    const kind = hasM && mob < 2 ? "call" : hasC && co < (hasM ? 1 : 2) ? "call_company" : hasM ? "call" : "call_company"; // mobile, mobile, then the office
    const last = d.last_called_at ? Date.parse(d.last_called_at) : NaN;
    const due = isNaN(last) ? localDate(tz) : new Date(last + 2 * 86400000).toLocaleDateString("en-CA", { timeZone: tz });
    return { kind, due_on: due };
  }
  function tagFor(d) {
    const st = d.contact_status || "uncontacted", ts = tasksByDial().get(d.id) || [], today = localDate(tz);
    const callTask = ts.find((t) => CALL_KINDS.includes(t.kind)) || null;
    const base = { callKind: callTask?.kind || null, callable: !ts.length || !!callTask };
    if (st === "uncontacted" && d.last_called_at) return { ...TAGS.unlogged, ...base, label: "Called", sub: "No outcome logged" };
    if (ts.length) {
      const late = ts.some((t) => t.due_on && t.due_on < today);
      const t = { ...(late ? TAGS.overdue : TAGS.today), ...base };
      if (!callTask) t.label = late ? "Overdue" : "Due today"; // a reply / LinkedIn step, not a call
      return t;
    }
    // A callback promised to an owner: missed ones are Overdue, the rest of today's are Call today (with the time).
    if (d.callback_at && ["callback_interested", "busy_callback"].includes(st)) {
      const at = Date.parse(d.callback_at);
      if (!isNaN(at)) {
        if (at <= Date.now()) return { ...TAGS.overdue, ...base, cb: at, sub: callbackText(d.callback_at).text };
        if (sameLocalDay(at)) return { ...TAGS.today, ...base, cb: at, sub: callbackText(d.callback_at).text };
      }
    }
    const g = groupFor(d), next = nextByDial.get(d.id);
    if (g === 4 || g === 5) return { ...(g === 4 ? TAGS.intro : TAGS.callback), ...base, sub: d.callback_at ? callbackText(d.callback_at).text : "" };
    if (g === 7 || g === 8) {
      if (g === 7 && isFinished(d)) return { ...TAGS.finished, ...base, callable: false };
      const step = next || (g === 7 && d._calls ? nextUnscheduled(d) : null);
      if (!step) return { ...TAGS.wait, ...base };
      const label = STEP[step.kind] || "Next step";
      // Due today or earlier: back to the top of the sheet as a call to make now, on the number that is owed.
      if (!next && step.due_on <= localDate(tz)) return { ...TAGS.today, ...base, callKind: step.kind, callable: true, label: "Call today", sub: label };
      const when = new Date(step.due_on + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" });
      return { ...TAGS.wait, ...base, label, sub: when };
    }
    if (g === 10 || g === 11) return { ...TAGS.done, ...base, sub: g === 11 ? "Not interested" : "Unable to contact" };
    return { ...TAGS.whenever, ...base };
  }

  function buildGroups() {
    otherCount = 0;
    const today = localDate(tz), list = getList(), mine = list ? getDials().filter((d) => d.list_id === list.id) : [];
    const cur = new Map(mine.map((d) => [d.id, d])), buckets = new Map(myGroups.map((g) => [g.n, []])), placed = new Set();
    // groups 1-2: one row per company, from its most urgent open task (replies first)
    const per = new Map();
    for (const t of tasks) (per.get(t.dial_id) || per.set(t.dial_id, []).get(t.dial_id)).push(t);
    const dialOf = new Map(taskDials.map((d) => [d.id, d]));
    for (const [id, ts] of per) {
      const d = cur.get(id) || dialOf.get(id); if (!d) continue;
      if (list && !allLists && d.list_id !== list.id) { otherCount++; continue; } // Past due / Due today belong to the tab you are in
      const late = ts.filter((t) => t.due_on && t.due_on < today), pool = late.length ? late : ts;
      const t = pool.slice().sort((a, b) => rank(a) - rank(b) || String(a.due_on).localeCompare(String(b.due_on)))[0];
      buckets.get(late.length ? 1 : 2).push({ d, t, late: late.length ? dayDiff(today, t.due_on) : 0 });
      placed.add(id);
    }
    // A callback promised to an owner: missed ones go to Past due (oldest first), the rest of today's to Due today (by time), ahead of the tasks.
    const nowMs = Date.now(), missed = [], laterToday = [];
    for (const d of mine) {
      if (placed.has(d.id) || (isHidden && isHidden(d)) || !d.callback_at || !["callback_interested", "busy_callback"].includes(d.contact_status)) continue;
      const at = Date.parse(d.callback_at); if (isNaN(at)) continue;
      if (at <= nowMs) missed.push({ d, cb: at, late: Math.max(0, dayDiff(today, new Date(at).toLocaleDateString("en-CA", { timeZone: tz }))) });
      else if (new Date(at).toLocaleDateString("en-CA", { timeZone: tz }) === today) laterToday.push({ d, cb: at });
      else continue;
      placed.add(d.id);
    }
    buckets.get(1).unshift(...missed.sort((a, b) => a.cb - b.cb));
    buckets.get(2).unshift(...laterToday.sort((a, b) => a.cb - b.cb));
    for (const d of mine) {
      if (placed.has(d.id) || (isHidden && isHidden(d))) continue;
      let g = groupFor(d); if (!buckets.has(g)) g = 3; // every company on the tab lands in some list (only the Categories filter hides one)
      buckets.get(g).push(g === 8 || g === 7 ? { d, next: nextByDial.get(d.id) } : { d });
    }
    return myGroups.map((g) => {
      const items = buckets.get(g.n), sort = SORT[g.n] === undefined ? byName : SORT[g.n];
      if (sort) items.sort(sort); // groups 1-2 keep the task order (replies first, then oldest due)
      if (g.n === 3) { const nop = (x) => (!x.d.mobile_phone && !x.d.company_phone ? 1 : 0); items.sort((a, b) => nop(a) - nop(b)); } // companies with no phone number go last (stable)
      return { ...g, items };
    }).filter((g) => g.items.length);
  }

  // ---- render --------------------------------------------------------------------------------------------------
  // Groups 1-3 (past due, due today, not called yet), "No outcome logged" and No Response (the orange list at the bottom) start open.
  const isOpen = (g) => (openState.has(g.n) ? openState.get(g.n) : g.n <= 3 || g.n === 6 || g.n === 7);
  function rowHtml(g, it) {
    const { d, t } = it, who = [d.full_name, [d.city, d.state].filter(Boolean).join(", ")].filter(Boolean).join(" · ");
    const bits = []; // the group header already says which group this is
    if (t) {
      // follow-up: say what to do, plainly, first
      if (t.kind === "reply") {
        // completes itself when an email goes out to them; overdue after 2 business days
        bits.push(`<b class="dh-do">Waiting for your reply</b>`);
        if (it.late) bits.push(`overdue ${it.late} day${it.late === 1 ? "" : "s"}`);
      } else {
        bits.push(`<b class="dh-do">${esc(DO[t.kind] || KIND[t.kind])}</b>`);
        bits.push(it.late ? `${it.late} day${it.late === 1 ? "" : "s"} late` : "today");
      }
    } else if (it.cb) {
      const c = callbackText(new Date(it.cb).toISOString());
      bits.push(`<b class="dh-do">${it.cb <= Date.now() ? "Missed callback" : "Callback"}</b>`);
      bits.push(esc(c.text));
    } else if (g.n === 7 && it.next) {
      const nx = it.next, NEXT = { email: "Email", followup_email: "Follow-up email", ...KIND };
      bits.push(`Next: ${esc(NEXT[nx.kind] || nx.kind)} · ${esc(new Date(nx.due_on + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }))}`);
    } else if (g.n === 8) {
      const nx = it.next, NEXT = { email: "Email", followup_email: "Follow-up email", ...KIND };
      if (d.seq_state === "awaiting_copy") bits.push("First email not sent yet");
      else if (nx) bits.push(`Next: ${esc(NEXT[nx.kind] || nx.kind)} · ${esc(new Date(nx.due_on + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }))}`);
      else bits.push(d.sequence === "call3" ? "Follow-up calls finished" : "Waiting for the first email to send");
    } else if (g.n === 6) {
      bits.push(`<b class="dh-do">Pick how the call went</b>`);
      if (d.last_called_at) bits.push(`called ${esc(new Date(d.last_called_at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }))}`);
    } else if (d.callback_at && [4, 5].includes(g.n)) {
      const c = callbackText(d.callback_at);
      bits.push(`${c.missed ? "Missed · " : ""}${esc(c.text)}`);
    }
    if (g.n === 3 && !d.mobile_phone && !d.company_phone) bits.unshift("No phone number");
    const done = t ? actionHtml(t, d) : "";
    const icons = done || !rowIcons ? "" : rowIcons(d);
    return `<div class="mobile-card clickable-row dh-row dh-g${g.n} dh-st-${esc(d.contact_status || "uncontacted")}" role="button" tabindex="0" data-d="${esc(d.id)}">
      <div class="mc-main"><div class="mc-name">${esc(d.company_name || d.full_name || "(no name)")}</div>
        ${bits.length ? `<div class="dh-meta${t && t.kind === "reply" ? " dh-wrap" : ""}">${bits.join(" · ")}</div>` : ""}
        <div class="mc-sub">${esc(who || "—")}</div></div>
      <div class="dh-side">${done}${icons}</div></div>`;
  }
  // One quiet tonal action per follow-up (same width on every row, so the column lines up); "Done" is a small check to its left.
  // Calls open the company card too, so the outcome is right there.
  const SV = (d, w) => `<svg viewBox="0 0 24 24" width="${w}" height="${w}" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="${d}"/></svg>`;
  const IC = {
    call: SV("M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z", 16),
    link: SV("M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5", 16),
    mail: SV("M4 6h16v12H4zM4 7l8 6 8-6", 16),
    check: SV("M5 12.5l4.5 4.5L19 7.5", 20),
  };
  const WARN = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" d="M12 3 2 21h20L12 3z"/><path stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M12 10v5M12 18v.01"/></svg>`;
  const goLabel = (ic, text) => `${IC[ic]}<span>${text}</span>`;
  function actionHtml(t, d) {
    const first = esc(String(d.full_name || "").trim().split(/\s+/)[0] || "");
    if (t.kind === "call" || t.kind === "call_company") {
      const num = t.kind === "call" ? (d.mobile_phone || d.company_phone) : (d.company_phone || d.mobile_phone);
      const label = t.kind === "call" ? (first ? `Call ${first}` : "Call") : "Call office";
      // Same call path as the company card's phone icon (.contact-action-call, handled in dials.js): in-app call or the phone's
      // dialer, and the contact is recorded for today either way.
      const method = num === d.mobile_phone ? "mobile" : "company";
      return num ? `<button type="button" class="dh-act dh-go contact-action-call" data-dial-id="${esc(d.id)}" data-tel="${esc(num)}" data-method="${method}" aria-label="${label}">${goLabel("call", label)}</button>`
                 : `<button type="button" class="dh-act dh-go" data-open="${esc(d.id)}">${goLabel("call", "Open")}</button>`;
    }
    const doneBtn = `<button type="button" class="dh-act dh-done-btn" data-done="${esc(t.id)}" aria-label="Mark done" title="Mark done">${IC.check}</button>`;
    if (t.kind === "linkedin") {
      const url = d.linkedin || ("https://www.linkedin.com/search/results/people/?keywords=" + encodeURIComponent([d.full_name, d.company_name].filter(Boolean).join(" ")));
      return `${doneBtn}<a class="dh-act dh-go" href="${esc(url)}" target="_blank" rel="noopener" data-stop>${goLabel("link", "LinkedIn")}</a>`;
    }
    if (t.kind === "reply") {
      return `<a class="dh-act dh-go" href="messages.html?from=${encodeURIComponent(d.email || "")}" data-stop>${goLabel("mail", "Reply")}</a>`;
    }
    return doneBtn;
  }
  function bodyHtml(g) {
    const n = Math.min(g.items.length, shown.get(g.n) || PAGE), more = g.items.length - n;
    return g.items.slice(0, n).map((it) => rowHtml(g, it)).join("") +
      (more > 0 ? `<button type="button" class="dh-more" data-more="${g.n}">Show ${Math.min(PAGE, more)} more</button>` : "");
  }
  function sectionHtml(g) {
    const open = isOpen(g);
    return `<section class="dh-grp dh-g${g.n}${open ? " open" : ""}" data-g="${g.n}">
      <button type="button" class="dh-gh" aria-expanded="${open}"><i class="dh-num" aria-label="${g.items.length} leads">${g.items.length}</i><span class="dh-gl">${esc(g.label)}</span><span class="dh-chev" aria-hidden="true"></span></button>
      <div class="dh-gb">${open ? bodyHtml(g) : ""}</div></section>`;
  }
  function mountRows(root) { if (wireIcons) wireIcons(root); }
  const scopeSlot = () => $("dialsScopeSlot");
  function setScope(html) { const el = scopeSlot(); if (el) el.innerHTML = html; }
  function toggleScope() {
    allLists = !allLists; if (allLists) { openState.set(1, true); openState.set(2, true); }
    renderSheet(); if (allLists) wrap().querySelector('[data-g="1"], [data-g="2"]')?.scrollIntoView({ behavior: "smooth", block: "start" });
  }
  // Plain sheet: the header button counts follow-ups due on your OTHER tabs; tapping it opens the tab with the most.
  function otherTabs() {
    const list = getList(), byId = new Map(taskDials.map((d) => [d.id, d])), per = new Map(), seen = new Set();
    for (const t of tasks) {
      const d = byId.get(t.dial_id); if (!d || seen.has(d.id) || (list && d.list_id === list.id)) continue;
      seen.add(d.id); per.set(d.list_id, (per.get(d.list_id) || 0) + 1);
    }
    return { total: seen.size, top: [...per.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null };
  }
  function renderScope() {
    if (loadFailed && loadFailed()) return setScope("");
    const { total } = otherTabs();
    setScope(total ? `<button type="button" class="dh-warn-btn" data-scope aria-label="${total} follow-up${total === 1 ? "" : "s"} due on your other tabs. Open the tab with the most">${WARN}<span>${total}</span></button>` : "");
  }
  scopeSlot()?.addEventListener("click", (e) => {
    if (!e.target.closest("[data-scope]")) return;
    if (!isSheet()) { const { top } = otherTabs(); if (top) goToList?.(top); return; }
    toggleScope();
  });
  function renderSheet(empty) {
    if (typeof empty === "string") emptyText = empty;
    const w = wrap(); if (!w) return;
    // The list itself could not be loaded: this is a Retry state, whatever the follow-ups finish doing later.
    if (loadFailed && loadFailed()) { setScope(""); w.innerHTML = loadFailedHtml(); return; }
    // Until the follow-ups are in, groups 1-2 are unknown: show the skeleton instead of a sheet that then jumps (unless there is no list at all).
    if (!firstLoadDone && !slowLoad && getList()) { w.innerHTML = skeletonSheetHtml(); return; }
    groups = buildGroups();
    const err = followErr ? `<div class="dh-empty">${esc(followErr)} <button type="button" class="dh-link" data-retry>Retry</button></div>` : !firstLoadDone ? `<div class="dh-empty" aria-live="polite">Loading follow-ups...</div>` : "";
    // Follow-ups due in your other lists: a warning icon + the count as one button that brings them onto this sheet (Overdue Calls / Call Today).
    // It lives in the page header, just left of the search icon (#dialsScopeSlot in dials.html), not under the tabs.
    const scope = allLists ? `<button type="button" class="dh-warn-btn dh-warn-off" data-scope aria-label="Show only this list's follow-ups">Only this list</button>`
      : otherCount ? `<button type="button" class="dh-warn-btn" data-scope aria-label="${otherCount} follow-up${otherCount === 1 ? "" : "s"} due in your other lists. Show them">${WARN}<span>${otherCount}</span></button>` : "";
    setScope(scope);
    w.innerHTML = err + (groups.length ? groups.map(sectionHtml).join("") : followErr || !firstLoadDone ? "" : `<div class="dh-empty dh-done">${esc(emptyText)}</div>`);
    mountRows(w);
  }
  // Order of the rows on screen (prev/next in the company card follows it).
  const visibleDials = () => groups.filter(isOpen).flatMap((g) => g.items.slice(0, shown.get(g.n) || PAGE).map((it) => it.d));
  function redrawGroup(n) {
    const g = groups.find((x) => x.n === n), sec = wrap().querySelector(`[data-g="${n}"]`); if (!g || !sec) return;
    sec.outerHTML = sectionHtml(g);
    mountRows(wrap().querySelector(`[data-g="${n}"]`));
  }
  const cardClick = (e) => {
    if (e.target.closest("[data-retry]")) return loadFollowups();
    if (e.target.closest("[data-scope]")) return toggleScope();
    if (e.target.closest("[data-stop], .contact-actions")) return;
    const more = e.target.closest("[data-more]");
    if (more) { const n = +more.dataset.more; shown.set(n, (shown.get(n) || PAGE) + PAGE); return redrawGroup(n); }
    const head = e.target.closest(".dh-gh");
    if (head) { const g = groups.find((x) => x.n === +head.parentElement.dataset.g); openState.set(g.n, !isOpen(g)); return redrawGroup(g.n); }
    const done = e.target.closest("[data-done]");
    if (done) return finishTask(done);
    const call = e.target.closest("[data-open]");
    if (call) return api.openCall(call.dataset.open);
    if (e.target.closest(".contact-action-call")) return; // dials.js places the call, then asks us to open the card
    const row = e.target.closest("[data-d]");
    if (row) { const set = visibleDials(); openCard(set, set.findIndex((d) => d.id === row.dataset.d)); }
  };
  async function finishTask(btn) {
    btn.disabled = true;
    const { error } = await supabase.rpc("complete_sequence_task", { p_task_id: btn.dataset.done, p_outcome: "done", p_note: null, p_skip: false });
    if (error) { btn.disabled = false; followErr = "Couldn't save that: " + error.message; return renderSheet(); }
    tasks = tasks.filter((x) => x.id !== btn.dataset.done); renderSheet();
  }
  // One delegated listener on the wrapper (dials.js re-renders its inner html, never the wrapper itself).
  $("dialsTableWrap").addEventListener("click", (e) => { if (isSheet()) cardClick(e); });
  $("dialsTableWrap").addEventListener("keydown", (e) => { if (isSheet() && (e.key === "Enter" || e.key === " ") && e.target.matches("[data-d]")) { e.preventDefault(); e.target.click(); } });

  // ---- public ---------------------------------------------------------------------------------------------------
  const api = {
    // Open the company card (so the outcome can be logged straight after a call) in the order shown on screen.
    // A company on the sheet may be one whose task was loaded separately (not in the list's own dials array).
    dialById: (id) => taskDials.find((d) => d.id === id) || null,
    openCall(id) { const set = visibleDials(); openCard(set, set.findIndex((x) => x.id === id)); },
    refreshFollowups: loadFollowups,
    renderSheet,
    tagFor,
    isFinished,
    renderScope,
    clearScope: () => setScope(""), // the warning belongs to the call sheet: gone while searching / selecting / listing every company
    // Autodial's running order: the call-ready rows of Past due, Due today and Not called yet, in the order shown on the sheet
    // (plus the No Response list at the bottom when `noResponse` is set, which is what the Powerdialer asks for).
    // `kind` says which number the sequence wants: "call" = the owner's mobile, "call_company" = the office line. A callback
    // later today is skipped until it is due (5-minute grace), and LinkedIn / reply tasks are not calls.
    callQueue({ noResponse = false } = {}) {
      const dueBy = Date.now() + 5 * 60 * 1000, out = [];
      for (const g of buildGroups()) {
        if (g.n > 3 && !(noResponse && g.n === 7)) continue; // the Powerdialer also works the No Response list at the bottom
        for (const it of g.items) {
          if (it.t && !CALL_KINDS.includes(it.t.kind)) continue;
          if (it.cb && it.cb > dueBy) continue;
          if (!it.d.mobile_phone && !it.d.company_phone) continue;
          out.push({ d: it.d, kind: it.t?.kind || "call" });
        }
      }
      return out;
    },
    // The call task still waiting for an outcome on this company (completed when its outcome is saved on the card).
    callTaskFor: (dialId) => tasks.find((t) => t.dial_id === dialId && CALL_KINDS.includes(t.kind)) || null,
    // Every open call task for a company: a 3-step call follow-up can have up to three due at once (one overdue, two today).
    callTasksFor: (dialId) => tasks.filter((t) => t.dial_id === dialId && CALL_KINDS.includes(t.kind)),
    taskDone(id) { tasks = tasks.filter((t) => t.id !== id); tagIdx = null; if (isSheet()) renderSheet(); try { onChange?.(); } catch { /* the page re-draws its list */ } },
  };
  document.addEventListener("visibilitychange", () => { if (!document.hidden) loadFollowups(); });
  loadFollowups();
  setTimeout(() => { if (!firstLoadDone) { slowLoad = true; if (isSheet()) renderSheet(); } }, 3000); // slow follow-ups: show the companies now with a "Loading follow-ups..." line instead of a blank skeleton
  return api;
}
