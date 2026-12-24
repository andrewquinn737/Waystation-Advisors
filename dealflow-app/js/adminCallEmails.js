// Admin > After-call emails: one pair of emails per list, sent from the caller's own mailbox after the 1st and 2nd day a lead's
// mobile was called with no answer. Nothing is sent for a list until its two emails are approved here.
import { supabase } from "./supabaseClient.js";
import { friendlyMessage } from "./netError.js";
import { confirmBox } from "./copyCommon.js";

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const PILL = { on: ["live", "On"], draft: ["ready", "Draft, not sending"], none: ["", "Off"] };
const FIELDS = ["first_name", "company", "city", "state", "sender_name", "sender_first_name"];
const n = (v, one, many) => `${Number(v || 0).toLocaleString()} ${Number(v) === 1 ? one : many}`;
let lists = [], term = "", seq = 0;

export function initCallEmails() {
  $("ceRefresh").onclick = load;
  $("ceSearch").oninput = (e) => { term = e.target.value.trim().toLowerCase(); render(); };
  $("ceList").addEventListener("click", (e) => { const b = e.target.closest("[data-id]"); if (b) openEditor(lists.find((l) => l.list_id === b.dataset.id)); });
  load();
}
async function load() {
  const mine = ++seq;
  if (!lists.length) $("ceList").innerHTML = `<p class="ad-empty">Loading...</p>`;
  const { data, error } = await supabase.rpc("call_email_overview");
  if (mine !== seq) return;
  if (error) { $("ceList").innerHTML = `<p class="ad-empty">Couldn't load the lists. ${esc(friendlyMessage(error))} <button type="button" class="ad-link" id="ceRetry">Retry</button></p>`; $("ceRetry").onclick = load; return; }
  lists = data || [];
  render();
}
function counts(l) {
  const bits = [Number(l.waiting) && `${l.waiting} waiting`, Number(l.sent_1) && `${l.sent_1} first sent`, Number(l.sent_2) && `${l.sent_2} second sent`,
    Number(l.replied) && `${l.replied} replied`, Number(l.bounced) && `${l.bounced} bounced`, Number(l.skipped) && `${l.skipped} not sent`].filter(Boolean);
  return bits.join(" · ");
}
function render() {
  const on = lists.filter((l) => l.state === "on").length;
  $("ceSummary").textContent = lists.length ? `On for ${on} of ${n(lists.length, "list", "lists")}` : "";
  const shown = lists.filter((l) => !term || `${l.list_name} ${l.owner_name}`.toLowerCase().includes(term));
  $("ceList").innerHTML = shown.length ? shown.map((l) => { const [cls, text] = PILL[l.state] || PILL.none; const c = counts(l); return `<div class="sup-row">
      <div class="sup-main"><b>${esc(l.list_name || "(untitled)")}</b> <span class="cp-pill ${cls}">${text}</span>
        <span class="ad-muted">${esc([l.owner_name, n(l.leads, "lead", "leads"), `${Number(l.with_email).toLocaleString()} with an email`].filter(Boolean).join(" · "))}</span>
        ${c ? `<span class="sup-why">${esc(c)}</span>` : ""}</div>
      <button type="button" class="btn secondary small" data-id="${esc(l.list_id)}" aria-label="${l.state === "none" ? "Write" : "Edit"} emails for ${esc(l.list_name || "untitled list")}">${l.state === "none" ? "Write emails" : "Edit"}</button></div>`; }).join("")
    : `<p class="ad-empty">${term ? "No list matches." : "No lists yet."}</p>`;
}

async function openEditor(l) {
  if (!l) return;
  const bd = document.createElement("div");
  bd.className = "ad-sheet-bd";
  bd.innerHTML = `<div class="ad-sheet ce-sheet" role="dialog" aria-modal="true" aria-label="After-call emails"><div class="ad-sheet-main"><h2>${esc(l.list_name || "(untitled)")}</h2>
      <p class="ad-muted">Loading...</p></div></div>`;
  document.body.appendChild(bd);
  const q = (s) => bd.querySelector(s);
  const opened = Date.now();
  let dirty = false, busy = false, timer = null, pseq = 0, state = l.state;
  const close = async () => {
    if (busy) return;
    if (dirty && !(await confirmBox({ title: "Close without saving?", body: "Your changes to these emails will be lost.", yes: "Close without saving", danger: true }))) return;
    clearTimeout(timer); bd.remove(); load();
  };
  bd.addEventListener("click", (e) => { if (e.target === bd && Date.now() - opened > 500) close(); });
  const { data: t, error } = await supabase.from("call_email_templates").select("subject,email_1,email_2,approved_at").eq("list_id", l.list_id).maybeSingle();
  if (!bd.isConnected) return;
  if (error) { q(".ad-sheet-main").innerHTML = `<h2>${esc(l.list_name)}</h2><p class="ad-err">Couldn't load these emails. ${esc(friendlyMessage(error))}</p><div class="ad-row"><button type="button" class="btn secondary" data-x>Close</button></div>`; q("[data-x]").onclick = close; return; }
  state = t ? (t.approved_at ? "on" : "draft") : "none";
  q(".ad-sheet-main").innerHTML = `<h2>${esc(l.list_name || "(untitled)")}</h2>
    <span class="cp-pill" id="cePill"></span>
    <p class="ad-muted">Sent from the caller's own mailbox. The first goes after a day when the lead's mobile was called with no answer, the second after the next such day, unless they reply or their status changes.</p>
    <label class="ad-lbl" for="ceSubj">Subject</label><input id="ceSubj" class="ad-ta" type="text" maxlength="150" />
    <label class="ad-lbl" for="ceE1">Email after the 1st call</label><textarea id="ceE1" class="ad-ta" rows="9"></textarea>
    <label class="ad-lbl" for="ceE2">Email after the 2nd call (same thread)</label><textarea id="ceE2" class="ad-ta" rows="6"></textarea>
    <div class="ce-fields" role="group" aria-label="Insert a field"><span class="ad-muted">Insert:</span>${FIELDS.map((f) => `<button type="button" class="ad-link" data-f="${f}">${f.replace(/_/g, " ")}</button>`).join("")}</div>
    <div class="ad-err" id="ceErr" role="alert"></div>
    <div class="ad-lbl">Preview with real leads</div><div id="cePrev" aria-live="polite"></div>
    <div class="ad-row"><button type="button" class="btn" id="ceOn">Approve and turn on</button><button type="button" class="btn secondary" id="ceSave">Save draft</button>
      <button type="button" class="btn secondary" id="ceOff">Turn off</button><button type="button" class="btn secondary" data-x>Close</button></div>`;
  const F = { s: q("#ceSubj"), a: q("#ceE1"), b: q("#ceE2") };
  F.s.value = t?.subject || ""; F.a.value = t?.email_1 || ""; F.b.value = t?.email_2 || "";
  const vals = () => ({ p_list: l.list_id, p_subject: F.s.value, p_email_1: F.a.value, p_email_2: F.b.value });
  const empty = () => !F.s.value.trim() && !F.a.value.trim() && !F.b.value.trim();
  const paint = () => {
    const [cls, text] = PILL[state]; q("#cePill").className = `cp-pill ${cls}`; q("#cePill").textContent = text;
    q("#ceOff").classList.toggle("hidden", state !== "on");
    q("#ceOn").classList.toggle("hidden", state === "on" && !dirty);
    q("#ceSave").classList.toggle("hidden", !dirty);
    q("#ceSave").textContent = state === "on" ? "Save and pause" : "Save draft";
  };
  const errs = (e) => { q("#ceErr").innerHTML = (e || []).map((x) => `<div>${esc(x)}</div>`).join(""); };
  const preview = async () => {
    const mine = ++pseq;
    if (empty()) { errs([]); q("#cePrev").innerHTML = `<p class="ad-muted">Write the emails to see them filled in.</p>`; return; }
    const { data, error: e } = await supabase.rpc("preview_call_email", vals());
    if (mine !== pseq || !bd.isConnected) return;
    if (e) { q("#cePrev").innerHTML = `<p class="ad-err">Preview not available. ${esc(friendlyMessage(e))}</p>`; return; }
    errs(data.errors);
    q("#cePrev").innerHTML = (data.samples || []).map((x, i) => `<details class="ce-sample"${i ? "" : " open"}><summary>${esc(x.lead || "Lead")}</summary>
        <b>${esc(x.subject)}</b><pre>${esc(x.email_1)}</pre><span class="ad-muted">After the 2nd call</span><pre>${esc(x.email_2)}</pre></details>`).join("")
      || `<p class="ad-muted">No lead on this list has an email address, so nothing would be sent.</p>`;
  };
  let last = F.a;
  for (const el of Object.values(F)) {
    el.addEventListener("focus", () => { last = el; });
    el.addEventListener("input", () => { dirty = true; paint(); clearTimeout(timer); timer = setTimeout(preview, 500); });
  }
  q(".ce-fields").addEventListener("click", (e) => { const b = e.target.closest("[data-f]"); if (!b) return;
    last.setRangeText(`{{${b.dataset.f}}}`, last.selectionStart, last.selectionEnd, "end"); last.focus(); last.dispatchEvent(new Event("input")); });
  // one action at a time; every button is disabled while it runs
  const act = async (fn) => { if (busy) return; busy = true; const bs = bd.querySelectorAll(".ad-row .btn"); bs.forEach((b) => (b.disabled = true));
    try { await fn(); } catch (e) { errs([friendlyMessage(e)]); } finally { busy = false; bs.forEach((b) => (b.disabled = false)); paint(); } };
  const save = async () => {
    const sent = vals();
    const { data, error: e } = await supabase.rpc("save_call_email_template", sent);
    if (e) throw e;
    const now = vals();
    if (now.p_subject === sent.p_subject && now.p_email_1 === sent.p_email_1 && now.p_email_2 === sent.p_email_2) dirty = false;
    return data || [];
  };
  q("#ceSave").onclick = () => act(async () => { const was = dirty; const e = await save(); if (was) state = "draft"; errs(e); });
  q("#ceOn").onclick = () => act(async () => {
    const e = await save(); state = "draft"; errs(e);
    if (e.length) return;
    if (!(await confirmBox({ title: "Turn on after-call emails?", body: `Leads on "${l.list_name}" with a good email address (${Number(l.with_email).toLocaleString()} have one on file, not all checked yet) will be emailed automatically from the caller's mailbox after unanswered mobile calls made from now on. Checking addresses uses verification credits.`, yes: "Turn on" }))) return;
    if (dirty) { errs(["The text changed while saving. Check it and approve again."]); return; }
    const { error: e2 } = await supabase.rpc("approve_call_email_template", { p_list: l.list_id, p_on: true });
    if (e2) throw e2;
    state = "on";
  });
  q("#ceOff").onclick = () => act(async () => {
    const { error: e } = await supabase.rpc("approve_call_email_template", { p_list: l.list_id, p_on: false });
    if (e) throw e;
    state = "draft";
  });
  q("[data-x]").onclick = close;
  paint(); preview(); F.s.focus();
}
