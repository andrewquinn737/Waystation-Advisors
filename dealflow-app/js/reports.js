import { loadTeamScopeAccounts, groupsByTeam, teamIdsOf, withoutAi } from "./teamScope.js";
import { supabase } from "./supabaseClient.js";
import { wireAccountsVisiblePopup, getVisibleAccountIds, initDefaultToAll } from "./accountsVisible.js";
import { wirePageHeaderMenu, closeAllPageHeaderMenus } from "./pageHeaderMenu.js";
import { lockPageScroll, unlockPageScroll } from "./modalLock.js";

// ---------------------------------------------------------------------------
// Reports popup (team lead/admin-only) — "View Reports" on Profile.
//
// Outreach report has two independent sections stacked vertically:
//
// 1. "Call by account" — the original per-account KPI table (Targets
//    contacted, Owners talked to, Owners agreed, Intro calls completed), read from
//    report_dial_rollups (keyed by list_id, with buyer_id alongside it —
//    see the required "Buyer" picker on tab creation in js/dials.js) and
//    pre-computed every 15 min by compute_report_rollups(), pruned to the
//    last 12 weeks/months by prune_report_data(). On-screen only — this
//    section is deliberately excluded from the PDF (see renderOptionsMenu).
//
// 2. The buyer-centric section — a lifetime summary table, a period bar
//    chart, a lifetime per-tab breakdown, and deduped business-owner
//    tables, all scoped to whichever ONE buyer is currently selected (it's
//    hidden entirely, and the PDF buttons disappear, unless exactly one
//    buyer is picked). Backed by a handful of buyer-scoped RPCs
//    (get_buyer_progress_summary/get_buyer_outreach_chart/
//    get_buyer_outreach_since_signed/get_buyer_milestone_clients/
//    get_buyer_contacted_owners — see supabase/schema.sql) that read raw
//    tables directly rather than report_dial_rollups, since that table is
//    pruned and can't answer anything "lifetime"/"since signed". This is
//    the section (and the ONLY thing) the PDF export contains.
//
// Team report: reads straight from survey_responses (no rollup needed — it
// already has exactly the right grain, one row per intern per week), pruned
// to the last 3 weeks by the same prune job. Always weekly, no buyer
// filter, no Totals row, always shows every account, no PDF export.
//
// Seller-side only for now (buyer support for the DIALS side, i.e. cold-
// calling actual buyers, may come later — not to be confused with the
// buyer-CLIENT attribution above, which is unrelated) — hardcoded, not a UI
// toggle, at every query in compute_report_rollups() (dial_type/
// client_type = 'seller') and in loadAvailableBuyers() below.
// ---------------------------------------------------------------------------

// v2: Reports used to open with only the viewer selected (an empty table for a team lead, "No accounts selected" for an admin). It now opens on everyone the viewer may see.
const REPORTS_ACCOUNTS_KEY = "waystation_report_accounts_visible_v2";
// Admin accounts are excluded from Outreach/Team reports by default (their
// own outreach numbers aren't the point of these reports, and mixing them
// into "everyone" made per-team totals harder to read at a glance) — this
// toggle brings them back in, independent of the ordinary Accounts visible
// selection (see resolveAccounts below).
const REPORTS_INCLUDE_ADMINS_KEY = "waystation_report_include_admins";
// null represents "no buyer_id" both for rows where a tab was explicitly
// never assigned to a buyer, and for historical rows whose tab/buyer
// attribution predates this tracking existing at all (dial_lists rows are
// hard-deleted, so a deleted tab's rollup rows just keep whatever buyer_id
// was captured at the time — see js/dials.js). Both cases render as the
// same "Not attached to buyer" bucket; there's no need to distinguish them.
const UNATTACHED_BUYER_LABEL = "Not attached to buyer";

// Total progress summary's rows, in display order — key matches
// get_buyer_progress_summary()'s `metric` column exactly.
const SUMMARY_METRIC_LABELS = [
  ["approved_targets", "Approved targets"],
  ["targets_contacted", "Companies contacted"],
  ["owners_talked", "Owners talked to"],
  ["owners_agreed", "Owners agreed to intro call"],
  ["intro_calls_completed", "Intro calls completed (confirmed leads)"],
  ["leads_approved_by_client", "Leads approved by client"],
  ["client_calls_completed", "Client calls completed"],
  ["nda_signed", "NDA signed"],
  ["loi_sent", "LOI sent"],
  ["loi_executed", "LOI executed"],
  ["closed", "Closed"],
];

// "Total outreach since contract signed" table columns, in display order —
// key matches get_buyer_outreach_since_signed()'s columns exactly.
const CHART_METRIC_LABELS = [
  ["approved_targets", "Approved targets"],
  ["targets_contacted", "Companies contacted"],
  ["attempted_contacts", "Attempted contacts"],
  ["intro_call_scheduled", "Accepted intro call"],
  ["callback_interested", "Callback, interested"],
  ["busy_callback", "Busy, call back"],
  ["no_response", "No response, try again"],
  ["unable_to_contact", "Unable to contact"],
  ["not_interested", "Not interested"],
];

// The "Outreach for week/month of ___" bar chart's own bars — a distinct,
// shorter list from labelSet.chart above: no "Approved targets" (it's
// already in the Total progress summary right next to this chart, so
// repeating it here was redundant). Targets contacted leads (leftmost),
// followed by Total number of contacts (renamed from Attempted contacts),
// then the 5 category breakdown bars. Key matches
// get_buyer_outreach_chart()'s columns.
const GRAPH_METRIC_LABELS = [
  ["targets_contacted", "Companies contacted"],
  ["intro_call_scheduled", "Accepted intro call"],
  ["callback_interested", "Callback, interested"],
  ["busy_callback", "Busy, call back"],
  ["no_response", "No response, try again"],
  ["unable_to_contact", "Unable to contact"],
  ["not_interested", "Not interested"],
];

// Set 1 of the deduped business-owner tables (lifetime, from
// get_buyer_milestone_clients()) — key matches that RPC's `milestone_type`
// (a client_events.event_type value) exactly. Display order per spec.
const MILESTONE_TABLE_TITLES = [
  ["close", "Closed"],
  ["due_diligence", "LOI executed"],
  ["loi", "LOI sent"],
  ["nda_financials", "NDA signed"],
  ["client_meeting", "Client calls completed"],
  ["client_approval", "Leads approved by client"],
  ["intro_call", "Intro calls completed (confirmed leads)"],
];

// Set 2 of the deduped business-owner tables (period-scoped, from
// get_buyer_contacted_owners()) — key matches that RPC's `category`
// (a contact_status_at_call value) exactly. " for week/month of ___" is
// appended at render time (see renderBuyerCentricSection).
const CONTACTED_TABLE_TITLES = [
  ["intro_call_scheduled", "Accepted intro call"],
  ["callback_interested", "Callback, interested"],
  ["busy_callback", "Busy, call back"],
  ["no_response", "No response, try again"],
  ["unable_to_contact", "Unable to contact"],
  ["not_interested", "Not interested"],
];

// Label sets for the selected buyer's report. Almost every buyer uses the
// standard lists above; the one buyer on the "questionnaire" tracking flow
// (clients.tracking_flow, see js/clients.js) — and so every seller attached
// to him — gets the questionnaire wording, a "Bid accepted by seller" row
// instead of the client-call/NDA/LOI rows, and the same relabelled owner
// categories. `labelSet` is swapped by fetchBuyerCentricData() before
// anything renders (on screen and in the PDF).
const relabel = (list, key, label) => list.map(([k, l]) => (k === key ? [k, label] : [k, l]));
const STANDARD_LABEL_SET = {
  summary: SUMMARY_METRIC_LABELS,
  chart: CHART_METRIC_LABELS,
  graph: GRAPH_METRIC_LABELS,
  milestone: MILESTONE_TABLE_TITLES,
  contacted: CONTACTED_TABLE_TITLES,
};
const QUESTIONNAIRE_LABEL_SET = {
  summary: [
    ["approved_targets", "Approved targets"],
    ["targets_contacted", "Companies contacted"],
    ["owners_talked", "Owners talked to"],
    ["owners_agreed", "Owners agreed to questionnaire"],
    ["questionnaires_completed", "Questionnaire completed"],
    ["intro_calls_completed", "Intro call completed"],
    ["leads_approved_by_client", "Leads approved by client"],
    ["bid_accepted", "Bid accepted by seller"],
    ["closed", "Closed"],
  ],
  chart: relabel(CHART_METRIC_LABELS, "intro_call_scheduled", "Accepted intro call"),
  graph: relabel(GRAPH_METRIC_LABELS, "intro_call_scheduled", "Accepted intro call"),
  milestone: [
    ["close", "Closed"],
    ["bid_accepted", "Bid accepted by seller"],
    ["client_approval", "Leads approved by client"],
    ["intro_call", "Intro call completed"],
    ["questionnaire", "Questionnaire completed"],
  ],
  contacted: relabel(CONTACTED_TABLE_TITLES, "intro_call_scheduled", "Accepted intro call"),
};
let labelSet = STANDARD_LABEL_SET;

// PDF-only text cleanup (the on-screen table shows the raw values as-is) —
// strips emoji (\p{Extended_Pictographic} is the proper Unicode property for
// this, not an ad-hoc code-point range) and the invisible joiner/variation-
// selector characters emoji sequences use, without touching legitimate
// accented letters in a real name — jsPDF's standard fonts render Á/é/ñ/etc
// fine, just not emoji (those show up as blank boxes). Then title-cases the
// result so every name/company/category reads consistently regardless of
// how it was originally typed in.
function stripForPdf(text) {
  if (!text) return "";
  return String(text)
    .replace(/\p{Extended_Pictographic}/gu, "")
    .replace(/[\u{FE0F}\u{200D}]/gu, "")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sanitizeForPdf(text) {
  const stripped = stripForPdf(text);
  return stripped.replace(/\w\S*/g, (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase());
}

// A bare "YYYY-MM-DD" date (no time/zone, e.g. from a Postgres `date`
// column) — passing that straight to `new Date(...)` parses it as UTC
// midnight, which toLocaleDateString() then renders a day EARLIER for
// every negative-UTC-offset viewer (all of the continental US) once it's
// converted to local time for display. This was the actual cause of a real
// bug: a call logged the afternoon of 8/12 (Mountain time) was showing up
// as 8/11 on screen. Appending a local time component forces the browser
// to parse it as local midnight instead, matching the real calendar day.
function formatDateOnly(dateStr) {
  // No year — the only current caller (dates_contacted) always sits inside
  // a table already scoped to "for week/month of ___", so the year is
  // redundant, and dropping it gives multiple dates a real chance of
  // fitting on one line instead of always wrapping.
  return new Date(`${dateStr}T00:00:00`).toLocaleDateString(undefined, { month: "numeric", day: "numeric" });
}

// "Outreach count" cell content for the period-category tables (SET2) — a
// per-contact-method breakdown instead of one bare total, since a dial can
// now be checked contacted via mobile/company/email independently the same
// day (see js/dials.js's 3 check circles). Mobile and company both bucket
// under "call" (both phone-based); email is its own line. Whichever line(s)
// are actually >0 are the only ones shown — the numbers always sum to the
// dial's total outreach_count for the period, since get_buyer_contacted_owners
// computes calls_count/email_count as a strict partition of every logged
// contact (see that RPC). Joined with "\n" — jspdf-autotable renders that as
// a real line break in the PDF cell, and the on-screen table's matching
// .outreach-count-cell CSS class (white-space: pre-line) does the same in
// the browser, so one format function serves both call sites.
function formatOutreachCountCell(row) {
  const calls = row.calls_count || 0;
  const emails = row.email_count || 0;
  const parts = [];
  if (calls > 0) parts.push(`${calls} call${calls === 1 ? "" : "s"}`);
  if (emails > 0) parts.push(`${emails} email${emails === 1 ? "" : "s"}`);
  return parts.join("\n");
}

function mondayOf(d) {
  const dd = new Date(d);
  const day = dd.getDay(); // 0=Sun..6=Sat
  const diffToMonday = day === 0 ? -6 : 1 - day;
  dd.setDate(dd.getDate() + diffToMonday);
  dd.setHours(0, 0, 0, 0);
  return dd;
}

function firstOfMonth(d) {
  return new Date(d.getFullYear(), d.getMonth(), 1);
}

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

function fmtPeriodLabel(periodStart, type) {
  if (type === "month") {
    return periodStart.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  }
  const end = new Date(periodStart);
  end.setDate(end.getDate() + 6); // Sunday (the week includes the weekend)
  return `Week of ${periodStart.toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ${end.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

// Lowercase "week of .../month of ..." phrase for embedding mid-sentence
// (see the Send PDF share text below) — a separate helper from
// fmtPeriodLabel rather than reusing/reformatting its output, since the two
// shapes genuinely differ: fmtPeriodLabel's week form already reads "Week
// of ..." on its own, but its month form is bare ("August 2026", no "Month
// of" prefix) — trying to patch one string into both grammatical positions
// would be more fragile than just building this one directly.
function periodOfPhrase(periodStart, type) {
  if (type === "month") {
    return `month of ${periodStart.toLocaleDateString(undefined, { month: "long", year: "numeric" })}`;
  }
  const end = new Date(periodStart);
  end.setDate(end.getDate() + 6);
  return `week of ${periodStart.toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ${end.toLocaleDateString(undefined, { month: "short", day: "numeric" })}`;
}

// Inclusive start / exclusive end ISO bounds for a period — used by the
// buyer-centric section's period-scoped RPCs (get_buyer_outreach_chart/
// get_buyer_contacted_owners). The call-by-account table doesn't need this
// at all — it reads pre-aggregated rollup rows keyed by period_type/
// period_start directly.
function periodBoundsISO(periodStart, type) {
  const start = new Date(periodStart);
  const end = new Date(periodStart);
  if (type === "month") end.setMonth(end.getMonth() + 1);
  else end.setDate(end.getDate() + 7);
  return { startISO: start.toISOString(), endISO: end.toISOString() };
}

// Last 12 periods for Outreach (matches the 12-week/12-month retention
// window); last 3 for Team report (matches its own, shorter retention).
function generatePeriodOptions(type, count) {
  const options = [];
  const base = type === "week" ? mondayOf(new Date()) : firstOfMonth(new Date());
  for (let i = 0; i < count; i++) {
    const d = new Date(base);
    if (type === "week") d.setDate(d.getDate() - i * 7);
    else d.setMonth(d.getMonth() - i);
    options.push(d);
  }
  return options;
}

export function wireReportsPopup({ profile, isAdminSync, els, escapeHtml }) {
  // Mirrors the exact admin/team-lead pool logic already used for the
  // app-wide Accounts visible picker (see profile.js/clients.js) — a team
  // lead only ever sees themselves + their own team's interns, never every
  // account and never a peer admin/team-lead sharing their team_id.
  async function getAllAccounts() {
    if (isAdminSync) {
      const { data, error } = await supabase.from("profiles").select("id, full_name, role, team_id").order("full_name", { ascending: true });
      return error ? [] : withoutAi(data);
    }
    return loadTeamScopeAccounts(profile);
  }

  // Admin-only — groups the popup's account list under team section labels
  // (same real teams shown in the Teams popup) so an admin with many
  // accounts can tell them apart at a glance. See accountsVisible.js.
  async function getTeamsForGrouping() {
    const { data, error } = await supabase.from("teams").select("id, name").order("sort_order", { ascending: true });
    return error ? [] : withoutAi(data);
  }

  initDefaultToAll(REPORTS_ACCOUNTS_KEY);

  let includeAdmins = false;
  try {
    includeAdmins = localStorage.getItem(REPORTS_INCLUDE_ADMINS_KEY) === "1";
  } catch {
    // ignore (private browsing / storage disabled)
  }
  function setIncludeAdmins(next) {
    includeAdmins = next;
    try {
      if (next) localStorage.setItem(REPORTS_INCLUDE_ADMINS_KEY, "1");
      else localStorage.removeItem(REPORTS_INCLUDE_ADMINS_KEY);
    } catch {
      // ignore
    }
  }

  let reportType = "outreach"; // "outreach" | "team"
  let periodType = "week"; // "week" | "month"
  let selectedPeriodStart = mondayOf(new Date());
  let selectedBuyerIds = null; // Set of buyer client ids (null member = "Not attached to buyer"), or null = all
  let availableBuyers = []; // [{id, name}] — real buyer clients only; "Not attached to buyer" is handled separately, not part of this list
  let allAccountsCache = null;
  let lastTableData = null; // { columns, rows } — plain arrays, for PDF export (call-by-account table only — never in the PDF, see renderOptionsMenu)
  // Buyer-centric section's own cache — populated once per refresh() by
  // fetchBuyerCentricData() and reused as-is by both renderBuyerCentricSection()
  // (on-screen) and buildReportPdf() (which is the ONLY thing the PDF
  // contains), so the two are always guaranteed to show identical numbers
  // rather than risking two separate fetches drifting apart. null whenever
  // the section isn't currently showing (reportType !== "outreach", or
  // anything other than exactly one buyer selected).
  let buyerCentric = null; // { summary, chart, sinceSigned, milestoneClients, contactedOwners, periodLabel }

  async function resolveAccounts() {
    if (!allAccountsCache) allAccountsCache = await getAllAccounts();
    const visible = getVisibleAccountIds(REPORTS_ACCOUNTS_KEY);
    const picked = !visible ? allAccountsCache : allAccountsCache.filter((a) => visible.has(a.id));
    const pool = picked.length ? picked : allAccountsCache;
    // Admin accounts are stripped out here regardless of what the ordinary
    // Accounts visible selection says (including "Select all") — the only
    // way an admin appears in a report is the dedicated toggle above.
    return includeAdmins ? pool : pool.filter((a) => a.role !== "admin");
  }

  // get_reports_available_buyers() is a SECURITY DEFINER RPC (see
  // supabase/schema.sql) rather than a plain query — it returns the union
  // of buyers owned by the caller's admin/team pool with a confirmed
  // "Contract signed" event (mirrors js/dials.js's
  // loadContractSignedBuyers()) AND any buyer that pool has actually made
  // calls for, even one owned by someone outside the pool entirely (most
  // commonly an admin) — a plain query against `clients` can't see a
  // buyer it doesn't own/lead in the first place, so that second case
  // needs its own server-side scoping. Computed from the caller's own
  // admin/team pool, not the report's currently selected accounts — the
  // options list reflects the whole team's history regardless of how
  // Accounts visible happens to be narrowed right now.
  async function loadAvailableBuyers() {
    const { data, error } = await supabase.rpc("get_reports_available_buyers");
    return error ? [] : withoutAi(data);
  }

  async function fetchOutreachRows(accounts) {
    const accountIds = accounts.map((a) => a.id);
    const periodStartStr = isoDate(selectedPeriodStart);
    const { data } = await supabase
      .from("report_dial_rollups")
      .select("user_id, buyer_id, calls_made, dials_placed, attempted_contacts, owners_talked, owners_agreed_to_intro_call, intro_calls_completed")
      .in("user_id", accountIds)
      .eq("period_type", periodType)
      .eq("period_start", periodStartStr);
    const dialRows = data || [];
    return accounts.map((a) => {
      const myDialRows = dialRows.filter((r) => r.user_id === a.id && (!selectedBuyerIds || selectedBuyerIds.has(r.buyer_id)));
      return {
        name: a.full_name,
        callsMade: myDialRows.reduce((s, r) => s + r.calls_made, 0),
        dialsPlaced: myDialRows.reduce((s, r) => s + (r.dials_placed || 0), 0),
        attemptedContacts: myDialRows.reduce((s, r) => s + r.attempted_contacts, 0),
        ownersTalked: myDialRows.reduce((s, r) => s + r.owners_talked, 0),
        ownersAgreed: myDialRows.reduce((s, r) => s + r.owners_agreed_to_intro_call, 0),
        introCompleted: myDialRows.reduce((s, r) => s + r.intro_calls_completed, 0),
      };
    });
  }

  // Fetches all 5 buyer-centric RPCs in parallel and caches the result on
  // `buyerCentric` — both renderBuyerCentricSection() (on-screen) and
  // buildReportPdf() read from this same cache rather than fetching
  // independently, so the two are guaranteed to always show identical
  // numbers. Only runs for Outreach report with exactly one buyer selected
  // (a multi-select or the "Select all" default has no single buyer to
  // scope any of this to) — sets buyerCentric to null otherwise.
  async function fetchBuyerCentricData(accounts) {
    const shows = reportType === "outreach" && selectedBuyerIds !== null && selectedBuyerIds.size === 1;
    if (!shows) {
      buyerCentric = null;
      return;
    }
    const buyerId = [...selectedBuyerIds][0];
    if (!buyerId) { buyerCentric = null; return; } // the "Not attached to buyer" bucket has no client row to look up
    // Which wording this buyer's report uses (see QUESTIONNAIRE_LABEL_SET).
    // Falls back to the standard set if the lookup fails.
    const { data: flowRow } = await supabase.from("clients").select("tracking_flow").eq("id", buyerId).maybeSingle();
    labelSet = flowRow?.tracking_flow === "questionnaire" ? QUESTIONNAIRE_LABEL_SET : STANDARD_LABEL_SET;
    const { startISO, endISO } = periodBoundsISO(selectedPeriodStart, periodType);
    const [summaryRes, chartRes, sinceSignedRes, milestoneRes, contactedRes] = await Promise.all([
      supabase.rpc("get_buyer_progress_summary", { p_buyer_id: buyerId }),
      supabase.rpc("get_buyer_outreach_chart", { p_buyer_id: buyerId, p_period_start: startISO, p_period_end_excl: endISO }),
      supabase.rpc("get_buyer_outreach_since_signed", { p_buyer_id: buyerId }),
      supabase.rpc("get_buyer_milestone_clients", { p_buyer_id: buyerId }),
      supabase.rpc("get_buyer_contacted_owners", { p_buyer_id: buyerId, p_period_start: startISO, p_period_end_excl: endISO }),
    ]);
    buyerCentric = {
      summary: summaryRes.data || [],
      chart: chartRes.data || [],
      sinceSigned: sinceSignedRes.data || [],
      milestoneClients: milestoneRes.data || [],
      contactedOwners: contactedRes.data || [],
      periodLabel: fmtPeriodLabel(selectedPeriodStart, periodType),
    };
  }

  // Same light-mode hex values as CONTACT_STATUS_PDF_COLORS' `dot` shades
  // in js/dials.js for the 6 category bars, plus the brand navy/gold for the
  // 2 non-category bars — used by both the on-screen SVG chart and the
  // PDF's vector-drawn equivalent (see buildReportPdf).
  const CHART_BAR_COLORS = {
    attempted_contacts: "#15213a",
    targets_contacted: "#c8a45a",
    intro_call_scheduled: "#6fcf8e",
    callback_interested: "#f2d34b",
    busy_callback: "#f2bd52",
    no_response: "#f2a65a",
    unable_to_contact: "#9ca3af",
    not_interested: "#e0776d",
  };

  // Rough word-wrap for an SVG <text> label — no live font metrics
  // available here (unlike jsPDF's splitTextToSize), so lines are packed
  // greedily against an estimated average character width for the given
  // font size, same idea as the PDF chart's wrapping (see drawPdfBarChart).
  function wrapLabelLines(label, maxWidth, fontSize) {
    const maxChars = Math.max(4, Math.floor(maxWidth / (fontSize * 0.55)));
    const words = label.split(" ");
    const lines = [];
    let current = "";
    words.forEach((word) => {
      const next = current ? `${current} ${word}` : word;
      if (next.length > maxChars && current) {
        lines.push(current);
        current = word;
      } else {
        current = next;
      }
    });
    if (current) lines.push(current);
    return lines;
  }

  // Plain inline SVG — no charting library is imported anywhere in this
  // app, and pulling one in for 7 bars would be a heavier CDN/CSP footprint
  // than just drawing rects directly. Labels are drawn horizontally rather
  // than rotated, wrapping onto a second line when they don't fit a slot's
  // width (some are long, e.g. "Callback, interested").
  function buildBarChartSVG(chartRows) {
    const w = 720,
      h = 340,
      axisY = 260,
      chartTop = 20,
      chartLeft = 50,
      chartRight = 700;
    const slotWidth = (chartRight - chartLeft) / labelSet.graph.length;
    const barWidth = Math.min(46, slotWidth - 14);
    const labelFontSize = 10.5;
    const values = labelSet.graph.map(([key]) => chartRows.find((r) => r.metric === key)?.value || 0);
    const maxValue = Math.max(1, ...values);
    const bars = labelSet.graph.map(([key, label], i) => {
      const value = values[i];
      const barHeight = (value / maxValue) * (axisY - chartTop);
      const slotCenter = chartLeft + slotWidth * i + slotWidth / 2;
      const barX = slotCenter - barWidth / 2;
      const barY = axisY - barHeight;
      const labelLines = wrapLabelLines(label, slotWidth - 6, labelFontSize);
      const labelText = labelLines
        .map((line, li) => `<tspan x="${slotCenter.toFixed(1)}" dy="${li === 0 ? 0 : labelFontSize + 1}">${escapeHtml(line)}</tspan>`)
        .join("");
      return `
        <rect x="${barX.toFixed(1)}" y="${barY.toFixed(1)}" width="${barWidth}" height="${Math.max(0, barHeight).toFixed(1)}" fill="${CHART_BAR_COLORS[key]}" rx="2" />
        <text x="${slotCenter.toFixed(1)}" y="${(barY - 6).toFixed(1)}" text-anchor="middle" font-size="12" font-weight="600" fill="#15213a">${value}</text>
        <text x="${slotCenter.toFixed(1)}" y="${axisY + 16}" text-anchor="middle" font-size="${labelFontSize}" fill="#4b5563">${labelText}</text>
      `;
    });
    return `
      <svg viewBox="0 0 ${w} ${h}" xmlns="http://www.w3.org/2000/svg" style="width:100%; height:auto; max-width:640px;">
        <line x1="${chartLeft}" y1="${axisY}" x2="${chartRight}" y2="${axisY}" stroke="#eae3d3" stroke-width="1.5" />
        ${bars.join("")}
      </svg>
    `;
  }

  // Total progress summary — a plain 2-column (label, value) table, totals
  // for the selected buyer's whole lifetime (see get_buyer_progress_summary).
  function buildSummaryTableHTML(summaryRows) {
    const rows = labelSet.summary.map(([key, label]) => {
      const value = summaryRows.find((r) => r.metric === key)?.value ?? 0;
      return `<tr><td>${escapeHtml(label)}</td><td class="num">${value}</td></tr>`;
    }).join("");
    return `<table><tbody>${rows}</tbody></table>`;
  }

  // "Total outreach since contract signed" — one row per tab attached to
  // the buyer (plus a synthetic "Not attributed to a specific tab" row for
  // historical calls with no identifiable tab — see
  // get_buyer_outreach_since_signed), same 8 columns as the bar chart,
  // lifetime instead of period-scoped, with a totals row computed here
  // client-side (not server-side — simpler to just sum what's on screen).
  function buildSinceSignedTableHTML(rows) {
    const totals = labelSet.chart.map(([key]) => rows.reduce((s, r) => s + (r[key] || 0), 0));
    const headCells = ["Tab", ...labelSet.chart.map(([, label]) => label)].map((c) => `<th>${escapeHtml(c)}</th>`).join("");
    const bodyRows = rows
      .map((r) => {
        const cells = labelSet.chart.map(([key]) => `<td class="num">${r[key] || 0}</td>`).join("");
        return `<tr><td>${escapeHtml(r.list_name)}</td>${cells}</tr>`;
      })
      .join("");
    const totalsRow = `<tr class="reports-totals-row"><td>Totals</td>${totals.map((v) => `<td class="num">${v}</td>`).join("")}</tr>`;
    return `
      <div class="reports-contacted-dials-scroll">
        <table>
          <thead><tr>${headCells}</tr></thead>
          <tbody>${totalsRow}${bodyRows}</tbody>
        </table>
      </div>
    `;
  }

  // Shared by both business-owner table sets (see renderBuyerCentricSection)
  // — a plain table of the given rows/columns, only ever called for a
  // non-empty row set (each individual table is omitted entirely, not shown
  // empty, when it has none — see the caller).
  // Per-column CSS hook for the two columns that need something the default
  // auto-width <table> layout doesn't give them on its own: Outreach count
  // needs its "\n"-joined lines respected (see .outreach-count-cell), and
  // Call notes needs a wider minimum so it doesn't get squeezed as cramped
  // as the browser's own column-width algorithm would otherwise leave it
  // once every other column's content is accounted for (see .call-notes-cell
  // in css/style.css). Applied to both header and body cells so the width
  // isn't left depending on which row happens to render first.
  function ownerCellClass(key) {
    if (key === "outreach_count") return "outreach-count-cell";
    if (key === "call_notes") return "call-notes-cell";
    return "";
  }

  function buildOwnerTableHTML(title, rows, columns) {
    const headCells = columns.map((c) => `<th class="${ownerCellClass(c.key)}">${escapeHtml(c.label)}</th>`).join("");
    const bodyRows = rows
      .map(
        (r) =>
          `<tr>${columns
            .map((c) => `<td class="${ownerCellClass(c.key)}">${escapeHtml(c.format ? c.format(r[c.key], r) : r[c.key] ?? "—")}</td>`)
            .join("")}</tr>`
      )
      .join("");
    return `
      <h3>${escapeHtml(title)}</h3>
      <div class="reports-contacted-dials-scroll">
        <table>
          <thead><tr>${headCells}</tr></thead>
          <tbody>${bodyRows}</tbody>
        </table>
      </div>
    `;
  }

  // pdfWidth/pdfHeaderFontSize (used only by addOwnerPdfTable, see below)
  // are what keep the PDF's own column widths fixed and identical across
  // every one of these tables, instead of each table auto-sizing its
  // columns from its own content independently — that's what let something
  // like the Name column land at a different width on different pages
  // depending on what happened to be in it. Website has no spaces to wrap
  // on (a URL is one unbroken token), so left unconstrained it either
  // forced the whole table wider or (with the ellipsize this used to use)
  // truncated the address — now it gets real width and plain linebreak
  // wrapping (the default `overflow` already set in styles below), so the
  // full address is always visible even if that takes 2-3 lines.
  const MONEY_COLUMN = { key: "annual_revenue", label: "Revenue", format: (v) => (v == null ? "—" : `$${Number(v).toLocaleString()}`) };
  // The client's current pipeline status — same 5 labels as the Clients page
  // (CLIENT_STATUSES in js/clients.js). Shown on every milestone table (intro
  // call completed and everything after it) so each company's standing is
  // visible next to its other columns, on screen and in the PDF.
  const CLIENT_STATUS_LABELS = {
    sold: "Sold",
    connected_to_buyer: "Connected to buyer",
    potentially_interested: "Potentially interested",
    not_in_contact: "Not in contact",
    no_longer_interested: "No longer interested",
  };
  const STATUS_COLUMN = {
    key: "pipeline_status",
    label: "Status",
    pdfWidth: 24,
    format: (v) => (v ? CLIENT_STATUS_LABELS[v] || String(v) : "—"),
  };
  const SET1_COLUMNS = [
    { key: "full_name", label: "Name" },
    { key: "company_name", label: "Company name" },
    { key: "website", label: "Website", pdfWidth: 30 },
    { key: "city", label: "City" },
    { key: "state", label: "State" },
    { key: "industry", label: "Industry sector" },
    MONEY_COLUMN,
    { key: "employee_count", label: "Employees" },
    STATUS_COLUMN,
  ];
  const SET2_COLUMNS = [
    { key: "contact_name", label: "Name", pdfWidth: 16 },
    { key: "company_name", label: "Company name", pdfWidth: 22, pdfHeaderFontSize: 6 },
    { key: "website", label: "Website", pdfWidth: 32 },
    { key: "city", label: "City", pdfWidth: 13 },
    { key: "state", label: "State", pdfWidth: 9, pdfHeaderFontSize: 6 },
    { key: "industry", label: "Industry sector", pdfWidth: 16, pdfHeaderFontSize: 6 },
    // pdfBodyFontSize (see the didParseCell hook in addOwnerPdfTable) — free-
    // text call notes read visually denser/heavier than the short structured
    // values in the surrounding columns even at the same 7.5pt base, so this
    // column alone starts smaller to match the rest of the row's formatting.
    { key: "call_notes", label: "Call notes", pdfWidth: 36, pdfBodyFontSize: 6.5 },
    // Every distinct day this dial was contacted in the period, not just
    // the most recent one — a dial reached on more than one day used to
    // silently get split into a separate row under each category it ever
    // landed in (see get_buyer_contacted_owners), each showing only 1 date;
    // now it's one row, every date it was actually contacted. Formatted
    // without the year (redundant — the table itself is already scoped to
    // "for week/month of ___") so multiple dates have a real chance of
    // fitting on one line instead of always wrapping.
    { key: "dates_contacted", label: "Date(s) contacted", pdfWidth: 20, pdfHeaderFontSize: 6, format: (v) => (Array.isArray(v) && v.length ? v.map(formatDateOnly).join(", ") : "—") },
    // Widened from 10 (previously a bare single number) now that the cell
    // holds up to 2 lines — see formatOutreachCountCell. Width taken from
    // industry/call_notes/dates_contacted above (call_notes stays clearly
    // the widest column, per its own earlier requirement).
    { key: "outreach_count", label: "Outreach count", pdfWidth: 18, pdfHeaderFontSize: 6, format: (_v, row) => formatOutreachCountCell(row) },
  ];

  // Outreach report only, and only once exactly one buyer is selected — see
  // fetchBuyerCentricData above.
  function renderBuyerCentricSection() {
    els.reportsBuyerCentricWrap.classList.toggle("hidden", !buyerCentric);
    if (!buyerCentric) {
      els.reportsBuyerCentricWrap.innerHTML = "";
      return;
    }
    const { summary, chart, sinceSigned, milestoneClients, contactedOwners, periodLabel } = buyerCentric;

    const milestoneTablesHTML = labelSet.milestone.map(([type, title]) => {
      const rows = milestoneClients.filter((r) => r.milestone_type === type);
      return rows.length ? buildOwnerTableHTML(title, rows, SET1_COLUMNS) : "";
    })
      .filter(Boolean)
      .join("");
    const contactedTablesHTML = labelSet.contacted.map(([category, title]) => {
      const rows = contactedOwners.filter((r) => r.category === category);
      return rows.length ? buildOwnerTableHTML(`${title} for ${periodLabel}`, rows, SET2_COLUMNS) : "";
    })
      .filter(Boolean)
      .join("");

    els.reportsBuyerCentricWrap.innerHTML = `
      <h3>Total progress summary</h3>
      ${buildSummaryTableHTML(summary)}
      <h3>Outreach for ${periodLabel}</h3>
      ${buildBarChartSVG(chart)}
      <h3>Total outreach since contract signed</h3>
      ${buildSinceSignedTableHTML(sinceSigned)}
      ${milestoneTablesHTML}
      ${contactedTablesHTML}
    `;
  }

  async function fetchTeamRows(accounts) {
    const accountIds = accounts.map((a) => a.id);
    const { data, error } = await supabase
      .from("survey_responses")
      .select("user_id, info_accurate, calls_made_final, owners_talked_final, owners_agreed_final, financial_modeling, questions_concerns")
      .in("user_id", accountIds)
      .eq("period_start", isoDate(selectedPeriodStart));
    const rows = error ? [] : data || [];
    return accounts.map((a) => {
      const r = rows.find((x) => x.user_id === a.id);
      return {
        name: a.full_name,
        submitted: !!r,
        infoAccurate: r?.info_accurate ?? null,
        callsFinal: r?.calls_made_final ?? 0,
        ownersTalkedFinal: r?.owners_talked_final ?? 0,
        ownersAgreedFinal: r?.owners_agreed_final ?? 0,
        financialModeling: r?.financial_modeling ?? null,
        questionsConcerns: r?.questions_concerns || "",
      };
    });
  }

  function renderOutreachTable(rows) {
    const callsLabel = periodType === "month" ? "Companies contacted this month" : "Companies contacted this week";
    // Attempted contacts counts every logged call (repeat attempts on the
    // same target included), unlike Targets contacted's distinct-people
    // count — shown alongside it so it lines up with what interns actually
    // self-report on their weekly survey ("How many calls did you make this
    // week?", the same raw count), instead of that being implicitly
    // compared against the different Targets-contacted number.
    const totals = rows.reduce(
      (acc, r) => ({
        callsMade: acc.callsMade + r.callsMade,
        dialsPlaced: acc.dialsPlaced + r.dialsPlaced,
        attemptedContacts: acc.attemptedContacts + r.attemptedContacts,
        ownersTalked: acc.ownersTalked + r.ownersTalked,
        ownersAgreed: acc.ownersAgreed + r.ownersAgreed,
        introCompleted: acc.introCompleted + r.introCompleted,
      }),
      { callsMade: 0, dialsPlaced: 0, attemptedContacts: 0, ownersTalked: 0, ownersAgreed: 0, introCompleted: 0 }
    );
    if (!rows.length) { lastTableData = { columns: [], rows: [] }; els.reportsTableWrap.innerHTML = `<div class="empty-state">No accounts selected. Choose who to include under Accounts visible.</div>`; return; }
    rows = rows.slice().sort((a, b) => b.callsMade - a.callsMade || b.attemptedContacts - a.attemptedContacts || String(a.name).localeCompare(String(b.name)));
    const columns = ["Account", callsLabel, "Dials placed", "Attempted contacts", "Owners talked to", "Owners agreed to intro call", "Intro calls completed (confirmed leads)"];
    const dataRows = rows.map((r) => [r.name, r.callsMade, r.dialsPlaced, r.attemptedContacts, r.ownersTalked, r.ownersAgreed, r.introCompleted]);
    const totalsRow = ["Totals", totals.callsMade, totals.dialsPlaced, totals.attemptedContacts, totals.ownersTalked, totals.ownersAgreed, totals.introCompleted];
    lastTableData = { columns, rows: [totalsRow, ...dataRows] };

    const bodyHTML = dataRows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(String(c))}</td>`).join("")}</tr>`).join("");
    els.reportsTableWrap.innerHTML = `
      <div class="reports-toolbar"><span class="reports-range-label">${escapeHtml(fmtPeriodLabel(selectedPeriodStart, periodType))} \u00b7 ${rows.length} account${rows.length === 1 ? "" : "s"}</span>
        <span class="reports-toolbar-btns"><button type="button" class="btn secondary small" id="reportsAccountsInlineBtn">Accounts</button><button type="button" class="btn secondary small" id="reportsCsvBtn">Download CSV</button></span></div>
      <table>
        <thead><tr>${columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>
        <tbody>
          <tr class="reports-totals-row">${totalsRow.map((c) => `<td>${escapeHtml(String(c))}</td>`).join("")}</tr>
          ${bodyHTML}
        </tbody>
      </table>
    `;
  }

  // Toolbar above the table: a visible Accounts button (the same picker as the options menu) and a CSV of exactly what is on screen.
  els.reportsTableWrap.addEventListener("click", (e) => {
    if (e.target.closest("#reportsAccountsInlineBtn")) { els.reportsAccountsVisibleBtn.click(); return; }
    if (!e.target.closest("#reportsCsvBtn") || !lastTableData?.columns?.length) return;
    // spreadsheet formula injection: a name like =HYPERLINK(...) must open as text (plain negative numbers stay numbers)
    const q = (v) => { let t = String(v ?? ""); if (/^[=+\-@\t\r]/.test(t) && !/^-?\d+(\.\d+)?$/.test(t)) t = "'" + t; return `"${t.replace(/"/g, '""')}"`; };
    const csv = [lastTableData.columns, ...lastTableData.rows].map((r) => r.map(q).join(",")).join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["\ufeff" + csv], { type: "text/csv" }));
    a.download = `report-${isoDate(selectedPeriodStart)}.csv`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  });

  function renderTeamTable(rows) {
    if (!rows.length) { lastTableData = { columns: [], rows: [] }; els.reportsTableWrap.innerHTML = `<div class="empty-state">No accounts selected. Choose who to include under Accounts visible.</div>`; return; }
    const columns = ["Account", "Info accurate?", "Financial modeling", "Questions/concerns"];
    const dataRows = rows.map((r) => [
      r.name,
      !r.submitted ? "No submission" : r.infoAccurate ? "Yes" : `No — Calls: ${r.callsFinal}, Owners talked: ${r.ownersTalkedFinal}, Agreed: ${r.ownersAgreedFinal}`,
      !r.submitted ? "—" : r.financialModeling ? "Yes" : "No",
      r.questionsConcerns || "—",
    ]);
    lastTableData = { columns, rows: dataRows };
    els.reportsTableWrap.innerHTML = `
      <table>
        <thead><tr>${columns.map((c) => `<th>${escapeHtml(c)}</th>`).join("")}</tr></thead>
        <tbody>${dataRows.map((r) => `<tr>${r.map((c) => `<td>${escapeHtml(String(c))}</td>`).join("")}</tr>`).join("")}</tbody>
      </table>
    `;
  }

  function renderOptionsMenu() {
    els.reportsRangeBtn.classList.toggle("hidden", reportType !== "outreach");
    els.reportsSelectBuyerBtn.classList.toggle("hidden", reportType !== "outreach");
    // Team report has no PDF export at all, and even on the Outreach report
    // the PDF is entirely buyer-centric now (see buildReportPdf) — it needs
    // exactly one buyer selected to have anything to build, so both buttons
    // stay hidden for "Select all" or a multi-select just like they already
    // do for Team report.
    const showsPdfButtons = reportType === "outreach" && selectedBuyerIds !== null && selectedBuyerIds.size === 1;
    els.reportsCreatePdfBtn.classList.toggle("hidden", !showsPdfButtons);
    els.reportsSendPdfBtn.classList.toggle("hidden", !showsPdfButtons);

    const rangeLabel = reportType === "team" ? "week" : periodType;
    els.reportsRangeBtn.querySelector(".menu-item-label").textContent = `Range: ${periodType === "month" ? "Month" : "Week"}`;
    els.reportsSelectPeriodLabel.textContent = `Select ${rangeLabel}`;
  }

  function renderSelectPeriodPopup() {
    const type = reportType === "team" ? "week" : periodType;
    const count = reportType === "team" ? 3 : 12;
    const options = generatePeriodOptions(type, count);
    const selectedStr = isoDate(selectedPeriodStart);
    els.reportsSelectPeriodTitle.textContent = `Select ${type}`;
    els.reportsSelectPeriodBody.innerHTML = `
      <div class="accounts-visible-list">
        ${options
          .map((d) => {
            const v = isoDate(d);
            return `<button type="button" class="accounts-visible-row${v === selectedStr ? " selected" : ""}" data-value="${v}">${escapeHtml(fmtPeriodLabel(d, type))}</button>`;
          })
          .join("")}
      </div>
    `;
    els.reportsSelectPeriodBody.querySelectorAll(".accounts-visible-row[data-value]").forEach((row) => {
      row.addEventListener("click", () => {
        selectedPeriodStart = new Date(`${row.dataset.value}T00:00:00`);
        els.reportsSelectPeriodPopup.classList.add("hidden");
        refresh();
      });
    });
  }

  async function refresh() {
    els.reportsError.classList.add("hidden");
    const accounts = await resolveAccounts();
    if (reportType === "outreach") {
      availableBuyers = await loadAvailableBuyers();
      const rows = await fetchOutreachRows(accounts);
      renderOutreachTable(rows);
    } else {
      const rows = await fetchTeamRows(accounts);
      renderTeamTable(rows);
    }
    await fetchBuyerCentricData(accounts);
    renderBuyerCentricSection();
  }

  // DOM data-attributes can't hold a real `null`, so the "Not attached to
  // buyer" row uses the empty string as its sentinel id in the markup —
  // domIdToBuyerId()/buyerIdToDomId() convert between that and the real
  // `null` used everywhere else (selectedBuyerIds, report_dial_rollups.buyer_id).
  function domIdToBuyerId(domId) {
    return domId === "" ? null : domId;
  }
  function buyerIdToDomId(buyerId) {
    return buyerId === null ? "" : buyerId;
  }

  function renderSelectBuyerPopup() {
    const allOptions = [...availableBuyers, { id: null, full_name: UNATTACHED_BUYER_LABEL }];
    const rowsHTML = allOptions
      .map(
        (b) => `
      <button type="button" class="accounts-visible-row" data-id="${buyerIdToDomId(b.id)}">
        <input type="checkbox" ${!selectedBuyerIds || selectedBuyerIds.has(b.id) ? "checked" : ""} tabindex="-1" />
        ${escapeHtml(b.full_name)}
      </button>`
      )
      .join("");
    els.reportsSelectBuyerBody.innerHTML = `
      <div class="accounts-visible-list">
        <button type="button" class="accounts-visible-row select-all" id="reportsBuyerSelectAllBtn">
          <input type="checkbox" ${!selectedBuyerIds ? "checked" : ""} tabindex="-1" />
          Select all
        </button>
        ${rowsHTML}
      </div>
    `;
    els.reportsSelectBuyerBody.querySelector("#reportsBuyerSelectAllBtn").addEventListener("click", (e) => {
      // renderSelectBuyerPopup() below replaces reportsSelectBuyerBody's
      // innerHTML synchronously, which detaches e.target from the DOM
      // before this click finishes bubbling up to document —
      // pageHeaderMenu.js's outside-click listener then sees a detached
      // target, misreads it as "outside," and closes the whole Reports
      // dropdown (and this popup along with it, since it's registered as an
      // extraCloseEl). Stopping propagation here keeps the click from ever
      // reaching that listener — same fix as accountsVisible.js's identical
      // bug this session.
      e.stopPropagation();
      selectedBuyerIds = selectedBuyerIds === null ? new Set() : null;
      renderSelectBuyerPopup();
      // PDF buttons are gated on "exactly one buyer selected" (see
      // renderOptionsMenu) — without this, picking a single buyer here
      // never actually re-evaluated that, so the buttons stayed stuck at
      // whatever they showed the last time something ELSE (report type,
      // period range) happened to re-render the options menu.
      renderOptionsMenu();
      refresh();
    });
    els.reportsSelectBuyerBody.querySelectorAll(".accounts-visible-row[data-id]").forEach((row) => {
      row.addEventListener("click", (e) => {
        e.stopPropagation(); // see the comment on #reportsBuyerSelectAllBtn's handler above
        const id = domIdToBuyerId(row.dataset.id);
        if (selectedBuyerIds === null) selectedBuyerIds = new Set(allOptions.map((b) => b.id));
        if (selectedBuyerIds.has(id)) selectedBuyerIds.delete(id);
        else selectedBuyerIds.add(id);
        renderSelectBuyerPopup();
        renderOptionsMenu(); // see the comment on #reportsBuyerSelectAllBtn's handler above
        refresh();
      });
    });
  }

  els.reportsBtn.addEventListener("click", () => {
    els.reportsModal.classList.remove("hidden");
    lockPageScroll();
    renderOptionsMenu();
    refresh();
  });
  els.reportsCloseBtn.addEventListener("click", () => {
    els.reportsModal.classList.add("hidden");
    // Not just a classList toggle — closeAllPageHeaderMenus() also clears
    // pageHeaderMenu.js's own open-state tracking and its document-level
    // outside-click listener, which a direct classList.add("hidden") here
    // would silently leave dangling if the options menu happened to still
    // be open.
    closeAllPageHeaderMenus();
    unlockPageScroll();
  });

  // The three sub-popups (Accounts visible, Select buyer, Select period) are
  // registered as extraCloseEl so pageHeaderMenu.js's outside-click
  // detection treats clicks inside them as "inside" the Reports dropdown,
  // not outside it — that's what keeps the dropdown open underneath while
  // one of them is in use, and closing it (via the arrow, or a genuine
  // outside click) also closes whichever of the three happens to be open.
  wirePageHeaderMenu({
    toggleBtn: els.reportsMenuToggle,
    menuEl: els.reportsOptionsMenu,
    extraCloseEl: [els.reportsAccountsVisiblePopup, els.reportsSelectBuyerPopup, els.reportsSelectPeriodPopup],
  });

  els.reportsTypeBtn.addEventListener("click", () => {
    reportType = reportType === "outreach" ? "team" : "outreach";
    els.reportsTypeBtn.dataset.value = reportType;
    els.reportsTypeBtn.textContent = reportType === "outreach" ? "Outreach report" : "Team report";
    periodType = "week";
    selectedPeriodStart = mondayOf(new Date());
    renderOptionsMenu();
    refresh();
  });

  els.reportsRangeBtn.addEventListener("click", () => {
    periodType = periodType === "week" ? "month" : "week";
    selectedPeriodStart = periodType === "week" ? mondayOf(new Date()) : firstOfMonth(new Date());
    renderOptionsMenu();
    refresh();
  });

  els.reportsSelectBuyerBtn.addEventListener("click", () => {
    els.reportsSelectBuyerPopup.classList.remove("hidden");
    renderSelectBuyerPopup();
  });
  els.reportsSelectBuyerClose.addEventListener("click", () => {
    els.reportsSelectBuyerPopup.classList.add("hidden");
  });
  // Clicking the backdrop itself (not the .modal card, and not any child of
  // it) closes the popup exactly like the Done/Close button does — checking
  // e.target === the popup element rather than e.currentTarget is what
  // excludes clicks that bubble up from inside the card.
  els.reportsSelectBuyerPopup.addEventListener("click", (e) => {
    if (e.target === els.reportsSelectBuyerPopup) els.reportsSelectBuyerClose.click();
  });

  els.reportsSelectPeriodBtn.addEventListener("click", () => {
    els.reportsSelectPeriodPopup.classList.remove("hidden");
    renderSelectPeriodPopup();
  });
  els.reportsSelectPeriodClose.addEventListener("click", () => {
    els.reportsSelectPeriodPopup.classList.add("hidden");
  });
  els.reportsSelectPeriodPopup.addEventListener("click", (e) => {
    if (e.target === els.reportsSelectPeriodPopup) els.reportsSelectPeriodClose.click();
  });

  wireAccountsVisiblePopup({
    menuBtn: els.reportsAccountsVisibleBtn,
    popupEl: els.reportsAccountsVisiblePopup,
    bodyEl: els.reportsAccountsVisibleBody,
    closeBtn: els.reportsAccountsVisibleClose,
    myProfileId: profile.id,
    getAllAccounts,
    getTeams: groupsByTeam(profile, isAdminSync) ? getTeamsForGrouping : undefined,
    storageKey: REPORTS_ACCOUNTS_KEY,
    onChange: () => {
      selectedBuyerIds = null; // available buyers depend on which accounts are selected
      renderOptionsMenu(); // re-evaluate PDF button visibility now that selectedBuyerIds changed
      refresh();
    },
    escapeHtml,
  });
  // Same backdrop-click-to-close as the other two popups — programmatically
  // clicking the Done button reuses its own guard (won't close with zero
  // accounts selected) instead of duplicating that logic here.
  els.reportsAccountsVisiblePopup.addEventListener("click", (e) => {
    if (e.target === els.reportsAccountsVisiblePopup) els.reportsAccountsVisibleClose.click();
  });
  els.reportsAccountsVisibleClose.addEventListener("click", () => els.reportsOptionsMenu?.classList.add("hidden")); // the menu does not stay open over the table after Done
  els.reportsIncludeAdminsCheckbox.checked = includeAdmins;
  els.reportsIncludeAdminsCheckbox.addEventListener("change", () => {
    setIncludeAdmins(els.reportsIncludeAdminsCheckbox.checked);
    refresh();
  });

  // Waystation brand palette (css/style.css's :root block / waystationadvisors.com)
  // — the PDF page background stays plain white (confirmed explicitly, not
  // the cream --gold-soft tint the reference logo/marketing site use), with
  // navy for text/headings and gold for header-row fills/accents.
  const PDF_NAVY = [21, 33, 58];
  const PDF_GOLD = [200, 164, 90];
  const PDF_BORDER = [234, 227, 211];
  const PDF_TEXT_GRAY = [75, 85, 99];

  // Where a fresh page's first heading/table starts — needs real clearance
  // below the top-right logo mark (see drawLogoMark), whose own footprint
  // reaches down to roughly y=21. y=20 (the previous value) left only ~3mm,
  // which on some pages looked like the logo touching the table header.
  // Also passed as every doc.autoTable() call's own margin.top: a long
  // table (many rows) can trigger jspdf-autotable's OWN internal page
  // break, continuing onto a fresh page it adds itself — that continuation
  // page ignores wherever `y` happened to be and starts at whatever
  // margin.top the table was given, so without this every autoTable call
  // needed its own explicit margin to keep clearing the logo on any page
  // it might silently spill onto, not just the ones added manually above.
  const PDF_FRESH_PAGE_TOP_Y = 30;

  // Columns whose PDF text should only have emoji/control characters
  // stripped, not title-cased — a URL, free-text call note, or two-letter
  // state code reads wrong in title case (see sanitizeForPdf vs stripForPdf).
  const PDF_NO_TITLE_CASE_KEYS = new Set(["website", "call_notes", "state"]);

  function ownerRowToPdfCells(row, columns) {
    return columns.map((c) => {
      if (c.format) return String(c.format(row[c.key], row));
      const raw = row[c.key];
      if (raw == null || raw === "") return "—";
      return (PDF_NO_TITLE_CASE_KEYS.has(c.key) ? stripForPdf(raw) : sanitizeForPdf(raw)) || "—";
    });
  }

  // Vector-drawn (no canvas/image round-trip) equivalent of
  // buildBarChartSVG's on-screen chart, using jsPDF's own rect/text
  // primitives — same 7 categories/colors, same values. topPad reserves
  // headroom above the tallest possible bar for its value label, so a bar
  // that reaches (or nearly reaches) the top of the chart never collides
  // with the "Outreach for..." heading drawn just above it — the bug this
  // was fixed from had no such reserve, so a tall bar's number sat right on
  // top of that heading. bottomPad reserves room for up to 2 wrapped lines
  // of category label, drawn horizontally (splitTextToSize) rather than
  // rotated diagonally — long labels ("Callback, interested") wrap onto a
  // second line instead of running at an angle.
  function drawPdfBarChart(doc, chartRows, x, y, width, height) {
    const topPad = 10;
    const bottomPad = 18;
    const axisY = y + height - bottomPad;
    const plotHeight = height - topPad - bottomPad;
    const slotWidth = width / labelSet.graph.length;
    const barWidth = Math.min(20, slotWidth - 10);
    const labelMaxWidth = slotWidth - 4;
    const values = labelSet.graph.map(([key]) => chartRows.find((r) => r.metric === key)?.value || 0);
    const maxValue = Math.max(1, ...values);
    doc.setDrawColor(...PDF_BORDER);
    doc.setLineWidth(0.3);
    doc.line(x, axisY, x + width, axisY);
    labelSet.graph.forEach(([key, label], i) => {
      const value = values[i];
      const barHeight = (value / maxValue) * plotHeight;
      const slotCenter = x + slotWidth * i + slotWidth / 2;
      const barX = slotCenter - barWidth / 2;
      const barY = axisY - barHeight;
      doc.setFillColor(...hexToRgb(CHART_BAR_COLORS[key]));
      doc.rect(barX, barY, barWidth, Math.max(0, barHeight), "F");
      doc.setFont("helvetica", "bold");
      doc.setFontSize(7.5);
      doc.setTextColor(...PDF_NAVY);
      doc.text(String(value), slotCenter, barY - 3, { align: "center" });
      doc.setFont("helvetica", "normal");
      doc.setFontSize(6.3);
      doc.setTextColor(...PDF_TEXT_GRAY);
      doc.splitTextToSize(label, labelMaxWidth).forEach((line, li) => {
        doc.text(line, slotCenter, axisY + 7 + li * 3.2, { align: "center" });
      });
    });
  }

  function hexToRgb(hex) {
    const n = parseInt(hex.slice(1), 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  // Vector recreation of the hanging real-estate-sign "WAYSTATION" icon the
  // user sent as a reference image — a post with an arm extending to one
  // side, the gold sign hanging just below the arm's far end on two short
  // chain lines (not fused directly to the arm, per the reference), navy
  // serif caps centered on the sign. Anchored in the top-right corner (was
  // bottom-right) — every heading on every page is drawn at x=14 (the left
  // margin), and this whole mark sits out past x=176, so there's no x-range
  // where the two could ever collide regardless of what page it's on; its
  // own vertical footprint (roughly y=6 to y=21) sits well above where any
  // autoTable body content starts (the earliest is startY=36 on page 1).
  // Drawn on every page after all content is added (doc.setPage() loop so
  // it lands on pages created via addPage() too, not just the first).
  function drawLogoMark(doc) {
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageCount = doc.internal.getNumberOfPages();

    const scale = 0.97; // ~3% smaller overall than the original size
    const postHeight = 13 * scale;
    const postOverhang = 2.5 * scale; // post pokes up past where the arm meets it
    const armOverhang = 3 * scale; // arm pokes out to the left of the post too, not just toward the sign
    const gapPostToSign = 5 * scale; // clearance between the post and the sign's left edge
    const signW = 15.5 * scale;
    const signH = 7 * scale;
    const chainGap = 2.5 * scale;

    const postX = pageWidth - 34;
    const postTopY = 6; // top margin
    const armY = postTopY + postOverhang; // the y level the arm/crossbar sits at
    const postBottomY = armY + postHeight;
    const armStartX = postX - armOverhang;
    const signX = postX + gapPostToSign;
    const armEndX = signX + signW;
    const signY = armY + chainGap;

    for (let p = 1; p <= pageCount; p++) {
      doc.setPage(p);
      doc.setDrawColor(...PDF_NAVY);
      doc.setLineWidth(0.5);
      doc.line(postX, postBottomY, postX, postTopY); // post, extending slightly above the arm
      doc.line(postX - 1.5, postBottomY, postX + 1.5, postBottomY); // small end cap
      doc.line(armStartX, armY, armEndX, armY); // arm, extending slightly past the post on the left
      doc.setLineWidth(0.3);
      doc.line(signX + 2, armY, signX + 2, signY); // chain, left
      doc.line(signX + signW - 2, armY, signX + signW - 2, signY); // chain, right
      doc.setLineWidth(0.4);
      doc.setFillColor(...PDF_GOLD);
      doc.roundedRect(signX, signY, signW, signH, 1, 1, "FD");
      doc.setFont("times", "bold");
      doc.setFontSize(5.3 * scale);
      doc.setTextColor(...PDF_NAVY);
      // Baseline, not visual center, is what jsPDF actually positions text
      // on — a small downward nudge (not the sign's full half-height) is
      // what actually lands it centered rather than toward the bottom.
      doc.text("WAYSTATION", signX + signW / 2, signY + signH / 2 + 0.9 * scale, { align: "center" });
    }
  }

  // Shared by both Create PDF and Send PDF (Outreach report only, and only
  // once exactly one buyer is selected — see renderOptionsMenu) so the exact
  // same document gets either downloaded directly or handed to the share
  // sheet. Entirely the buyer-centric section, reading straight from the
  // buyerCentric cache populated by fetchBuyerCentricData — the "call by
  // account" table is deliberately never in the PDF (see top-of-file comment).
  async function buildReportPdf() {
    // jspdf-autotable's ESM build exports the older plugin-style API
    // (applyPlugin(jsPDF) attaches .autoTable() to the class, rather than a
    // standalone autoTable(doc, opts) function) — verified directly in a
    // browser before shipping this, since it's easy to get the CDN import
    // shape subtly wrong.
    const { jsPDF } = await import("https://cdn.jsdelivr.net/npm/jspdf@2/+esm");
    const { applyPlugin } = await import("https://cdn.jsdelivr.net/npm/jspdf-autotable@3/+esm");
    applyPlugin(jsPDF);

    const buyerId = [...selectedBuyerIds][0];
    const buyerName = availableBuyers.find((b) => b.id === buyerId)?.full_name || "Buyer";
    const { summary, chart, sinceSigned, milestoneClients, contactedOwners, periodLabel } = buyerCentric;

    const doc = new jsPDF();
    // The PDF's own metadata title (shown in the browser/PDF-viewer's tab
    // or window title) — previously set to the underscored filename string
    // instead of anything readable. Distinct from the on-page heading a few
    // lines down, which already reads "Outreach report — {buyer}" with an
    // em dash; this uses a colon to match how it should read as a title.
    const pdfTitle = `Outreach report: ${buyerName}`;
    doc.setProperties({ title: pdfTitle });
    const pageWidth = doc.internal.pageSize.getWidth();

    doc.setFont("helvetica", "bold");
    doc.setFontSize(15);
    doc.setTextColor(...PDF_NAVY);
    doc.text(`Outreach report — ${buyerName}`, 14, 16);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.setTextColor(...PDF_TEXT_GRAY);
    doc.text(periodLabel, 14, 22);

    doc.setFont("helvetica", "bold");
    doc.setFontSize(11);
    doc.setTextColor(...PDF_NAVY);
    doc.text("Total progress summary", 14, 32);
    doc.autoTable({
      startY: 36,
      head: [["Metric", "Total"]],
      body: labelSet.summary.map(([key, label]) => [label, String(summary.find((r) => r.metric === key)?.value ?? 0)]),
      theme: "plain",
      styles: { font: "helvetica", fontSize: 9, cellPadding: 3, lineWidth: 0.1, lineColor: PDF_BORDER, textColor: PDF_NAVY },
      headStyles: { fillColor: PDF_GOLD, textColor: PDF_NAVY, fontStyle: "bold" },
      columnStyles: { 1: { halign: "right" } },
      margin: { top: PDF_FRESH_PAGE_TOP_Y },
    });

    const chartY = doc.lastAutoTable.finalY + 14;
    doc.setFont("helvetica", "bold");
    doc.setFontSize(11);
    doc.setTextColor(...PDF_NAVY);
    doc.text(`Outreach for ${periodLabel}`, 14, chartY);
    drawPdfBarChart(doc, chart, 14, chartY + 6, pageWidth - 28, 78);

    // Page break before "Total outreach since contract signed" + every
    // business-owner table — page 1 is the two summary items, everything
    // else starts page 2 (per spec).
    doc.addPage();
    let y = PDF_FRESH_PAGE_TOP_Y;
    doc.setFont("helvetica", "bold");
    doc.setFontSize(11);
    doc.setTextColor(...PDF_NAVY);
    doc.text("Total outreach since contract signed", 14, y);
    const totals = labelSet.chart.map(([key]) => sinceSigned.reduce((s, r) => s + (r[key] || 0), 0));
    doc.autoTable({
      startY: y + 4,
      head: [["Tab", ...labelSet.chart.map(([, label]) => label)]],
      body: [
        ["Totals", ...totals.map(String)],
        ...sinceSigned.map((r) => [r.list_name, ...labelSet.chart.map(([key]) => String(r[key] || 0))]),
      ],
      theme: "plain",
      styles: { font: "helvetica", fontSize: 7.5, cellPadding: 2.5, lineWidth: 0.1, lineColor: PDF_BORDER, textColor: PDF_NAVY, overflow: "linebreak" },
      headStyles: { fillColor: PDF_GOLD, textColor: PDF_NAVY, fontStyle: "bold", fontSize: 7 },
      didParseCell: (data) => {
        if (data.section === "body" && data.row.index === 0) data.cell.styles.fontStyle = "bold";
      },
      margin: { top: PDF_FRESH_PAGE_TOP_Y },
    });
    // Every business-owner table (starting with "Closed"/"Leads approved by
    // client"/etc.) starts fresh on its own page, never sharing page 2 with
    // "Total outreach since contract signed" even when there'd technically
    // be room left — a hard break here instead of just falling through to
    // addOwnerPdfTable's own y > 250 check, which only ever caught a table
    // that literally didn't fit, not "don't put anything else on this page".
    doc.addPage();
    y = PDF_FRESH_PAGE_TOP_Y;

    // Never shrink a cell's font past this, however long its longest word is
    // — an unreadably tiny cell is worse than one that just looks tight.
    const PDF_CELL_MIN_FONT_SIZE = 4;

    // Each business-owner table is only added if it has ≥1 row (per spec —
    // absent, not shown empty) and starts a fresh page if it wouldn't fit
    // in the remaining space on the current one. `shrinkToFit` (only passed
    // for the period-category/SET2 tables — see the call sites below) makes
    // every body cell except Website check whether its single longest word
    // fits the column's fixed width at the table's normal 7.5pt; if not, the
    // WHOLE cell's font is scaled down (not just the long word) just enough
    // for that word to fit, so a normal-length cell stays at full size while
    // one long word (long company name, long call note token, a full state
    // name like "North Carolina") shrinks itself down instead of overflowing
    // or forcing every row in the table smaller. Website is excluded on
    // purpose — a URL has no spaces to wrap on, and an earlier fix already
    // gave it the width/wrapping treatment it needs (see SET2_COLUMNS).
    const addOwnerPdfTable = (title, rows, columns, shrinkToFit = false) => {
      if (!rows.length) return;
      if (y > 250) {
        doc.addPage();
        y = PDF_FRESH_PAGE_TOP_Y;
      }
      doc.setFont("helvetica", "bold");
      doc.setFontSize(10.5);
      doc.setTextColor(...PDF_NAVY);
      doc.text(title, 14, y);
      // Fixed per-column widths (see SET1_COLUMNS/SET2_COLUMNS' own pdfWidth)
      // are what keep every one of these tables using identical column
      // widths, instead of each one auto-sizing independently from
      // whatever happens to be in its own rows. pdfHeaderFontSize shrinks
      // just that column's header (jspdf-autotable's columnStyles override
      // headStyles per-column) for the handful of labels that don't fit
      // their fixed width at the normal 7pt without wrapping to 2 lines.
      const columnStyles = {};
      columns.forEach((c, idx) => {
        if (c.pdfWidth || c.pdfHeaderFontSize) {
          columnStyles[idx] = {
            ...(c.pdfWidth ? { cellWidth: c.pdfWidth } : {}),
            ...(c.pdfHeaderFontSize ? { fontSize: c.pdfHeaderFontSize } : {}),
          };
        }
      });
      doc.autoTable({
        startY: y + 4,
        head: [columns.map((c) => c.label)],
        body: rows.map((r) => ownerRowToPdfCells(r, columns)),
        theme: "plain",
        styles: { font: "helvetica", fontSize: 7.5, cellPadding: 2.5, lineWidth: 0.1, lineColor: PDF_BORDER, textColor: PDF_NAVY, overflow: "linebreak" },
        headStyles: { fillColor: PDF_GOLD, textColor: PDF_NAVY, fontStyle: "bold", fontSize: 7 },
        columnStyles,
        margin: { top: PDF_FRESH_PAGE_TOP_Y },
        didParseCell: !shrinkToFit
          ? undefined
          : (data) => {
              if (data.section !== "body") return;
              const colDef = columns[data.column.index];
              if (!colDef || colDef.key === "website") return;
              if (colDef.pdfBodyFontSize) data.cell.styles.fontSize = colDef.pdfBodyFontSize;
              const text = String(data.cell.raw ?? "").trim();
              if (!text) return;
              const baseFontSize = data.cell.styles.fontSize;
              const availableWidth = (colDef.pdfWidth || 20) - 5; // 2.5 cellPadding each side
              if (availableWidth <= 0) return;
              doc.setFont("helvetica", "normal");
              // Multi-line cell content (dates_contacted/outreach_count use
              // "\n") is checked one line at a time, not as one long string —
              // a line break is an intentional fit point, not something that
              // should force the whole cell smaller.
              let maxWordWidth = 0;
              text.split("\n").forEach((line) => {
                line.split(/\s+/).filter(Boolean).forEach((word) => {
                  const w = (doc.getStringUnitWidth(word) * baseFontSize) / doc.internal.scaleFactor;
                  if (w > maxWordWidth) maxWordWidth = w;
                });
              });
              if (maxWordWidth > availableWidth) {
                data.cell.styles.fontSize = Math.max(baseFontSize * (availableWidth / maxWordWidth), PDF_CELL_MIN_FONT_SIZE);
              }
            },
      });
      y = doc.lastAutoTable.finalY + 12;
    };

    labelSet.milestone.forEach(([type, title]) => {
      addOwnerPdfTable(title, milestoneClients.filter((r) => r.milestone_type === type), SET1_COLUMNS);
    });
    labelSet.contacted.forEach(([category, title]) => {
      addOwnerPdfTable(`${title} for ${periodLabel}`, contactedOwners.filter((r) => r.category === category), SET2_COLUMNS, true);
    });

    drawLogoMark(doc);

    const filename = `Outreach_report_${buyerName.replace(/\s+/g, "_")}_${periodLabel.replace(/[\s,]+/g, "_")}.pdf`;
    return { doc, filename, pdfTitle };
  }

  // doc.save() used to be called directly here, which downloads straight
  // to disk on desktop with no preview — but on mobile, the exact same
  // call already opens a preview first (mobile browsers intercept a
  // downloaded PDF blob into their built-in viewer before offering to
  // save it) and only THEN lets you save from there. Opening the blob in
  // a new tab via a plain <a target="_blank"> (no download attribute) —
  // rather than window.open(), which browsers are far more likely to
  // block once a click handler has gone through a few awaits first —
  // gets desktop the same "preview, then decide whether to save" flow
  // mobile already had, using every desktop browser's own built-in PDF
  // viewer (complete with its own download button).
  // buyerCentric is populated by fetchBuyerCentricData(), which every OTHER
  // caller (refresh(), fired after report type/period/buyer selection
  // changes — see e.g. the buyer-picker handlers above) kicks off WITHOUT
  // awaiting it, so the PDF buttons can already be visible (renderOptionsMenu
  // only checks reportType/selectedBuyerIds, not whether the fetch finished)
  // before that background fetch actually lands. A click landing in that gap
  // used to just silently no-op — real, confirmed symptom: the first click
  // (sometimes two or three) did nothing, and only a later click, after the
  // background fetch happened to finish on its own, worked. Fetching it here
  // directly if it isn't ready yet — rather than depending on some OTHER
  // in-flight call to eventually populate it — is what makes the very first
  // click always work.
  async function ensureBuyerCentricReady() {
    if (buyerCentric) return;
    await fetchBuyerCentricData(await resolveAccounts());
  }

  els.reportsCreatePdfBtn.addEventListener("click", async () => {
    await ensureBuyerCentricReady();
    if (!buyerCentric) return;
    const { doc, filename } = await buildReportPdf(); // title (pdfTitle) is already set on doc inside buildReportPdf
    const url = URL.createObjectURL(doc.output("blob"));
    const a = document.createElement("a");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoked well after the new tab has had time to load the blob URL,
    // not immediately — revoking too early can blank out the preview.
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });

  // Reuses the exact navigator.share() mechanism the Links "Send" button
  // uses on Profile (see js/profile.js) — but with a file instead of a URL.
  // navigator.share can take { files: [File] } on mobile Safari 15+/Android
  // Chrome, verified directly in a browser before shipping (see the same
  // rigor used for the CDN import shape above). Desktop mostly has no
  // navigator.share at all, and even where it exists, file support is
  // spotty — mailto:/sms: (the existing Links "Send" desktop fallback)
  // literally cannot attach a file at all (a hard platform limitation, not
  // fixable client-side), so the fallback here is a plain download instead
  // of trying to replicate the Text/Email popover.
  els.reportsSendPdfBtn.addEventListener("click", async () => {
    await ensureBuyerCentricReady();
    if (!buyerCentric) return;
    const { doc, filename, pdfTitle } = await buildReportPdf();
    const blob = doc.output("blob");
    const file = new File([blob], filename, { type: "application/pdf" });
    // Pre-filled share text — see periodOfPhrase's own comment for why it's
    // a separate helper from fmtPeriodLabel rather than reformatting that
    // one's output.
    const shareText = `This is our outreach report for the ${periodOfPhrase(selectedPeriodStart, periodType)}.`;
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: pdfTitle, text: shareText });
      } catch {
        // User backed out of the share sheet — not an error.
      }
      return;
    }
    // Desktop (or any browser without file-share support): just download
    // it — there's no way to "automatically send" a file attachment
    // through mailto:/sms: the way the Links "Send" button can with a
    // plain URL, so the person has to attach it themselves afterward.
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });
}
