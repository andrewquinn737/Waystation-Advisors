import { mountClientCalls } from "./clientCalls.js";
import { loadTeamScopeAccounts, groupsByTeam, teamIdsOf, withoutAi } from "./teamScope.js";
import { supabase } from "./supabaseClient.js";
import { requireSession, showError } from "./auth.js";
import {
  escapeHtml,
  stateToCode,
  lookingForLabel,
  defaultClient,
  buildEditableSections,
  wireEditableFormEvents,
  collectFormData,
  getMissingFields,
} from "./clientForm.js";
import { rfContact, contactActionIcons, stopContactActionPropagation, wireQuickSendButtons, locationPinLink, buildPhoneNumbersHTML } from "./contactIcons.js";
import { wirePageHeaderMenu, closeAllPageHeaderMenus as closePageHeaderMenu } from "./pageHeaderMenu.js";
import { lockPageScroll, unlockPageScroll } from "./modalLock.js";
import { buildIntroCallFormHTML, wireIntroCallForm } from "./introCall.js";
import { getClientSide, wireDealSideToggle, allowBrokerSide } from "./dealSide.js";
import { getVisibleAccountIds, wireAccountsVisiblePopup, initDefaultToSelf } from "./accountsVisible.js";
import { wireNotificationsToggle } from "./notifications.js";
import { cacheGet, cacheSet, isNetworkError, showOfflineNotice, hideOfflineNotice } from "./offlineCache.js";
import { timeOptionsHTML, timezoneOptionsHTML, defaultTimezone, zonedTimeToUtcIso, dateStrInZone, nearestCuratedZone } from "./eventTime.js";
import { skeletonListHtml } from "./placeholders.js";
import { wireAdvancedSettingsPopup } from "./advancedSettings.js";
import { showNotice, showToast } from "./notice.js";

const session = await requireSession();
if (!session) throw new Error("redirecting to login");
const { profile } = session;
const isAdmin = profile?.role === "admin";
allowBrokerSide(isAdmin); // brokers are admin-only (see js/dealSide.js)
// Team leads get the settings gear (Sellers/Buyers + Accounts visible) like
// admins do, but Accounts visible only ever lists their own teammates (see
// getAllAccounts below) — everything else gated on isAdmin alone (Contract
// advancement, etc.) stays admin-only; a team lead is otherwise treated like
// an intern.
const isTeamLead = profile?.role === "team_lead";
// First-ever use of the shared Accounts visible setting defaults to "just
// me" instead of "Select all" — a no-op every subsequent load (see
// js/accountsVisible.js).
initDefaultToSelf(profile.id);

const MONTH_NAMES = ["", "January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

// "Categories" pipeline status (see the colored dropdown in
// buildClientViewHTML, and the Categories filter menu further down) — colored
// the same as dials' CONTACT_STATUSES, reusing those same CSS variables for
// every shade except "Sold" (light blue), which has no dials equivalent.
const CLIENT_STATUSES = [
  { value: "sold", label: "Sold", bg: "var(--status-sold-bg)", border: "var(--status-sold-border)", dot: "var(--status-sold-dot)" },
  { value: "connected_to_buyer", label: "Connected to buyer", bg: "var(--status-scheduled-bg)", border: "var(--status-scheduled-border)", dot: "var(--status-scheduled-dot)" },
  { value: "potentially_interested", label: "Potentially interested", bg: "var(--status-callback-bg)", border: "var(--status-callback-border)", dot: "var(--status-callback-dot)" },
  { value: "not_in_contact", label: "Not in contact", bg: "var(--status-no-response-bg)", border: "var(--status-no-response-border)", dot: "var(--status-no-response-dot)" },
  { value: "no_longer_interested", label: "No longer interested", bg: "var(--status-not-interested-bg)", border: "var(--status-not-interested-border)", dot: "var(--status-not-interested-dot)" },
];
// Brokers (admin-only) only ever use two statuses: "Potentially interested"
// (shared with the list above) and "Relationship established" (green, like
// "Connected to buyer").
const RELATIONSHIP_STATUS = {
  value: "relationship_established",
  label: "Relationship established",
  bg: "var(--status-scheduled-bg)",
  border: "var(--status-scheduled-border)",
  dot: "var(--status-scheduled-dot)",
};
const BROKER_STATUSES = [CLIENT_STATUSES.find((st) => st.value === "potentially_interested"), RELATIONSHIP_STATUS];
function statusesFor(clientType) {
  return clientType === "broker" ? BROKER_STATUSES : CLIENT_STATUSES;
}
function clientStatusInfo(value) {
  return CLIENT_STATUSES.find((st) => st.value === value) || (value === RELATIONSHIP_STATUS.value ? RELATIONSHIP_STATUS : CLIENT_STATUSES[3]);
}

// The green "connected_to_buyer" category reads as "In cahoots" while
// viewing Buyer-side clients (a buyer isn't "connected to a buyer" — it's
// connected to a seller they're in cahoots with) — every other status/mode
// keeps its normal label. Used everywhere a status label is displayed
// instead of reading `s.label`/`info.label` directly.
// `side` defaults to the side currently being viewed; the Referrals tab passes
// "buyer" explicitly since it lists buyers while the page itself is on Brokers.
function statusLabel(s, side = getClientSide()) {
  if (s.value === "connected_to_buyer" && side === "buyer") return "In cahoots";
  if (s.value === "sold" && side === "buyer") return "Bought company";
  return s.label;
}

// Which pipeline statuses are currently hidden from the Clients list (toggled
// via the page-header triangle's Categories submenu) — persisted the same way
// as dials' hiddenStatuses. selectedProgressStages is the analogous
// persisted set for the newer "Progress" submenu further down — note it's
// additive (a client shows if its stage is IN this set, or if the set is
// empty) rather than subtractive like hiddenClientStatuses.
const CLIENTS_STORAGE_KEYS = {
  hiddenStatuses: "waystation_clients_hidden_statuses",
  selectedProgressStages: "waystation_clients_selected_progress_stages",
};
const hiddenClientStatuses = new Set();
const selectedProgressStages = new Set();
function loadPersistedClientsState() {
  try {
    const saved = localStorage.getItem(CLIENTS_STORAGE_KEYS.hiddenStatuses);
    if (saved) {
      const arr = JSON.parse(saved);
      if (Array.isArray(arr)) arr.forEach((v) => hiddenClientStatuses.add(v));
    }
  } catch {
    // ignore
  }
  try {
    const savedProgress = localStorage.getItem(CLIENTS_STORAGE_KEYS.selectedProgressStages);
    if (savedProgress) {
      const arr = JSON.parse(savedProgress);
      if (Array.isArray(arr)) arr.forEach((v) => selectedProgressStages.add(v));
    }
  } catch {
    // ignore
  }
}
function persistHiddenClientStatuses() {
  try {
    localStorage.setItem(CLIENTS_STORAGE_KEYS.hiddenStatuses, JSON.stringify([...hiddenClientStatuses]));
  } catch {
    // ignore
  }
}
function persistSelectedProgressStages() {
  try {
    localStorage.setItem(CLIENTS_STORAGE_KEYS.selectedProgressStages, JSON.stringify([...selectedProgressStages]));
  } catch {
    // ignore
  }
}
loadPersistedClientsState();

// Sellers and buyers now run separate Progress-tab milestone lists (Round
// G) — checked off (green check) once a client_events row with the matching
// event_type exists (see buildProgressHTML). Timeline's "+" add-menu offers
// exactly these same options split across Meeting/Contract advancement (see
// meetingSubtypesFor/contractSubtypesFor below), so logging one there is
// what flips its Progress dot.
//
// Seller order: Intro call, Client approval, Client meeting, NDA +
// financials, LOI, Due diligence, Close.
const SELLER_PROGRESS_STEPS = [
  { type: "intro_call", label: "Intro call" },
  { type: "client_approval", label: "Client approval" },
  { type: "client_meeting", label: "Client meeting" },
  { type: "nda_financials", label: "NDA + financials" },
  { type: "loi", label: "LOI" },
  { type: "due_diligence", label: "Due diligence" },
  { type: "close", label: "Close" },
];
// Buyer order: a longer, 8-step process — Intro call, Contract signed,
// Client approval, Client meeting, NDA + financials, LOI, Due diligence,
// Close. (Negotiations was removed as a step — see EVENT_TYPE_LABELS below
// for why it's still a recognized event_type: existing logged Negotiations
// events stay visible on the Timeline, just no longer a Progress-tab step
// or a loggable option going forward. Secured financing was replaced by NDA
// + financials the same way, placed before LOI to match the buyer's real
// order — see the secured_financing label kept below.)
const BUYER_PROGRESS_STEPS = [
  { type: "intro_call", label: "Intro call" },
  { type: "contract_signed", label: "Contract signed" },
  { type: "client_approval", label: "Client approval" },
  { type: "client_meeting", label: "Client meeting" },
  { type: "nda_financials", label: "NDA + financials" },
  { type: "loi", label: "LOI" },
  { type: "due_diligence", label: "Due diligence" },
  { type: "close", label: "Close" },
];

// "Questionnaire" tracking flow (clients.tracking_flow = 'questionnaire') —
// set in the database for ONE buyer only (Arieh Levi) and inherited by every
// seller attached to him (see the clients_tracking_flow trigger); every other
// client keeps the lists above. A seller's flow is Questionnaire (the form
// filled out on the dial — its own "questionnaire" event type) -> Intro call
// (the call booked with the buyer, the normal intro_call event) -> Client
// approval -> Bid accepted by seller (a new shared milestone) -> Close.
const QUESTIONNAIRE_FLOW = "questionnaire";
const QUESTIONNAIRE_SELLER_STEPS = [
  { type: "questionnaire", label: "Questionnaire" },
  { type: "intro_call", label: "Intro call" },
  { type: "client_approval", label: "Client approval" },
  { type: "bid_accepted", label: "Bid accepted by seller" },
  { type: "close", label: "Close" },
];
// Arieh's own list: his own intro call, then (once questionnaires are coming
// back from his sellers) a "Questionnaire" step of his own — a one-sided
// event of its own type (not a mirror of any one seller's intro_call), logged
// under Meeting like the sellers' is.
const QUESTIONNAIRE_BUYER_STEPS = [
  { type: "intro_call", label: "Intro call" },
  { type: "contract_signed", label: "Contract signed" },
  { type: "questionnaire", label: "Questionnaire" },
  { type: "client_approval", label: "Client approval" },
  { type: "bid_accepted", label: "Bid accepted by seller" },
  { type: "close", label: "Close" },
];
function progressStepsFor(clientType, flow) {
  if (flow === QUESTIONNAIRE_FLOW) return clientType === "buyer" ? QUESTIONNAIRE_BUYER_STEPS : QUESTIONNAIRE_SELLER_STEPS;
  return clientType === "buyer" ? BUYER_PROGRESS_STEPS : SELLER_PROGRESS_STEPS;
}

// client_approval, client_meeting, loi, due_diligence, and close are the 5
// milestone names common to BOTH sides' lists above — these are the ones
// that represent a single real-world event shared between a specific buyer
// and a specific seller (a meeting they both attended, an LOI covering both
// of them, etc.), so logging one requires picking the other party (see
// openCounterpartPicker/logSharedClientEvent) and mirrors onto both clients'
// Timelines/Progress at once. Every other milestone (Intro call, NDA +
// financials, Negotiations, Contract signed, Secured financing) only ever
// happens on one side and is logged normally, no counterpart involved.
// ("Negotiations" isn't in the current list on either side (removed as a
// Progress-tab step) but is included here as it's still a valid, one-side
// event_type on any pre-existing logged event.)
const SHARED_EVENT_TYPES = new Set(["client_approval", "client_meeting", "loi", "due_diligence", "close", "bid_accepted"]);

// "general_meeting" and "task" are Timeline-only — they're logged the same
// way as the PROGRESS_STEPS types, but deliberately excluded from either
// list above so they never affect the Progress tab's checkmarks. A given
// event_type string (e.g. "client_approval") always means the same thing on
// both sides, so one combined label map covers every type from either list.
const ALL_PROGRESS_STEPS = [...SELLER_PROGRESS_STEPS, ...BUYER_PROGRESS_STEPS, ...QUESTIONNAIRE_SELLER_STEPS, ...QUESTIONNAIRE_BUYER_STEPS].filter(
  (s, i, arr) => arr.findIndex((s2) => s2.type === s.type) === i
);
const EVENT_TYPE_LABELS = {
  created: "Client created",
  general_meeting: "Meeting",
  task: "Task",
  // Not a current step on either side's Progress-tab list (removed — see
  // BUYER_PROGRESS_STEPS above) and no longer loggable via the Timeline's
  // "+" menu, but kept here so any already-logged Negotiations event still
  // shows a real label on the Timeline instead of falling back to the raw
  // "negotiations" event_type string (see buildTimelineHTML's `|| e.event_type`).
  negotiations: "Negotiations",
  // Replaced by NDA + financials as a buyer step (see BUYER_PROGRESS_STEPS) —
  // kept so any already-logged Secured financing event still has a label.
  secured_financing: "Secured financing",
  ...Object.fromEntries(ALL_PROGRESS_STEPS.map((s) => [s.type, s.label])),
};

// The "Progress" filter's options — "No meetings yet" plus whichever side's
// milestone list is currently showing (see getClientSide()/progressStepsFor).
// A client's filtering "stage" is whichever of these is its FURTHEST
// confirmed milestone (the highest-index entry in ITS OWN side's list with a
// confirmed client_events row, or "no_meetings" if it has none at all) — see
// loadClientProgressStages() / clientProgressStage() and
// renderProgressSubmenu() further down.
function progressStagesFor(clientType) {
  const stages = [{ value: "no_meetings", label: "No meetings yet" }, ...progressStepsFor(clientType).map((s) => ({ value: s.type, label: s.label }))];
  // Questionnaire-flow clients (one buyer and his sellers) fit into the same
  // filter options: sellers get a Questionnaire option just before Intro call,
  // and "Bid accepted by seller" takes the place of "LOI" (see
  // filterStageFor). Labels say so while any such client is loaded; Arieh
  // himself also gets a Questionnaire option of his own.
  if (clients.some((c) => c.client_type === clientType && c.tracking_flow === QUESTIONNAIRE_FLOW)) {
    const relabel = (value, label) => {
      const st = stages.find((s) => s.value === value);
      if (st) st.label = label;
    };
    relabel("loi", "LOI / Bid accepted by seller");
    if (clientType === "seller") {
      const at = stages.findIndex((s) => s.value === "intro_call");
      stages.splice(at, 0, { value: "questionnaire", label: "Questionnaire" });
    }
    if (clientType === "buyer") {
      const at = stages.findIndex((s) => s.value === "client_approval");
      stages.splice(at, 0, { value: "questionnaire", label: "Questionnaire" });
    }
  }
  return stages;
}
const CHECK_SVG = `<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6L9 17l-5-5"/></svg>`;

// Right-side-up triangle shown next to a CONFIRMED event's title (see
// buildTimelineHTML/wireTimelineTab) — toggling it flips it upside down via
// the .expanded CSS class (rotate 180deg) and reveals the connected report
// box underneath. Collapsed = pointing up, expanded = pointing down.
const TRIANGLE_SVG = `<svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor"><path d="M12 5 L20 19 L4 19 Z"/></svg>`;

// Timeline's "+" menu is a 2-level picker: a top-level category, then (for
// Meeting/Contract advancement) a specific sub-type shown as a dropdown in
// the same date/time details popup — see openEventDetailsModal. Which
// sub-types show up under each category now depends on the client's own
// side (see meetingSubtypesFor/contractSubtypesFor) — Intro call always
// keeps the existing Calendly hand-off, and any SHARED_EVENT_TYPES sub-type
// additionally requires picking a counterpart client first (see
// openCounterpartPicker).
const TIMELINE_CATEGORIES = [
  { value: "meeting", label: "Meeting" },
  { value: "contract_advancement", label: "Contract advancement" },
  { value: "task", label: "Task" },
];
const SELLER_MEETING_SUBTYPES = [
  { value: "general_meeting", label: "General" },
  { value: "intro_call", label: "Intro call" },
  { value: "client_meeting", label: "Client meeting" },
];
// .map() to {value, label} below is required — SELLER_PROGRESS_STEPS/
// BUYER_PROGRESS_STEPS entries use a `type` key (not `value`), but the
// subtype <select> this feeds (see openEventDetailsModal) reads `o.value`
// for each <option>'s value attribute. Without this mapping every option's
// value attribute silently comes out as the literal string "undefined"
// (since `o.value` is undefined on a {type, label} object, and template
// literals stringify `undefined` as the text "undefined") — which is
// exactly why every logged Contract advancement event used to show up on
// the Timeline titled "undefined": its event_type was really being saved as
// the 4-character string "undefined", not a valid event type at all.
const SELLER_CONTRACT_SUBTYPES = SELLER_PROGRESS_STEPS.filter((s) => s.type !== "intro_call" && s.type !== "client_meeting").map((s) => ({
  value: s.type,
  label: s.label,
}));
// Negotiations and Client approval used to sit here — reclassified below as
// Contract advancement instead, since that's what they actually are (they
// were never real meetings, same as Contract signed/LOI/etc). Negotiations
// has since been removed as a step/loggable option entirely — see
// BUYER_PROGRESS_STEPS above.
const BUYER_MEETING_SUBTYPES = [
  { value: "general_meeting", label: "General" },
  { value: "intro_call", label: "Intro call" },
  { value: "client_meeting", label: "Client meeting" },
];
const BUYER_CONTRACT_SUBTYPES = BUYER_PROGRESS_STEPS.filter((s) =>
  ["contract_signed", "client_approval", "nda_financials", "loi", "due_diligence", "close"].includes(s.type)
).map((s) => ({ value: s.type, label: s.label }));
// Questionnaire flow (see QUESTIONNAIRE_FLOW): only Questionnaire/Intro call as
// a meeting type, and the flow's own milestones as contract advancement.
const QUESTIONNAIRE_SELLER_MEETING_SUBTYPES = [
  { value: "general_meeting", label: "General" },
  { value: "questionnaire", label: "Questionnaire" },
  { value: "intro_call", label: "Intro call" },
];
const QUESTIONNAIRE_BUYER_MEETING_SUBTYPES = [
  { value: "general_meeting", label: "General" },
  { value: "intro_call", label: "Intro call" },
  { value: "questionnaire", label: "Questionnaire" },
];
const QUESTIONNAIRE_SELLER_CONTRACT_SUBTYPES = QUESTIONNAIRE_SELLER_STEPS.filter((s) => s.type !== "intro_call" && s.type !== "questionnaire").map((s) => ({ value: s.type, label: s.label }));
const QUESTIONNAIRE_BUYER_CONTRACT_SUBTYPES = QUESTIONNAIRE_BUYER_STEPS.filter((s) => s.type !== "intro_call" && s.type !== "questionnaire").map((s) => ({ value: s.type, label: s.label }));
function meetingSubtypesFor(clientType, flow) {
  if (flow === QUESTIONNAIRE_FLOW) return clientType === "buyer" ? QUESTIONNAIRE_BUYER_MEETING_SUBTYPES : QUESTIONNAIRE_SELLER_MEETING_SUBTYPES;
  return clientType === "buyer" ? BUYER_MEETING_SUBTYPES : SELLER_MEETING_SUBTYPES;
}
function contractSubtypesFor(clientType, flow) {
  if (flow === QUESTIONNAIRE_FLOW) return clientType === "buyer" ? QUESTIONNAIRE_BUYER_CONTRACT_SUBTYPES : QUESTIONNAIRE_SELLER_CONTRACT_SUBTYPES;
  return clientType === "buyer" ? BUYER_CONTRACT_SUBTYPES : SELLER_CONTRACT_SUBTYPES;
}

function eventLabelFor(eventType) {
  return EVENT_TYPE_LABELS[eventType] || eventType;
}

// "Buyers visible" (see menuBuyersVisibleBtn wiring further down) gets its
// own independent storageKey — separate from the shared "Accounts visible"
// key (js/accountsVisible.js's own default) so the two selections never
// collide or overwrite each other. Unlike Accounts visible, this one is
// never passed to initDefaultToSelf — it has no reason to default to
// "just me" the first time it's ever touched, so it naturally starts as
// "Select all" (null) until a team lead/admin deliberately narrows it.
const BUYERS_VISIBLE_KEY = "waystation_buyers_visible";

let clients = [];
let currentClient = null; // null while creating a new client
let currentMode = "create"; // 'create' | 'view' | 'edit'
let currentSubTab = "profile"; // 'profile' | 'progress' | 'timeline' | 'referrals' (brokers) — view mode only
// What kind of client the "New client" form is creating (the side being
// viewed, unless a broker's Referrals tab is creating a buyer — see
// startCreateBuyerForBroker) and, in that case, which broker to pre-attach it
// to and which broker's Referrals tab to return to afterwards.
let createClientType = "seller";
let createBrokerId = null;
let returnToBroker = null;
let currentReferrals = []; // buyers attached to the broker currently open
let brokerChoices = []; // [{id, full_name}] for a buyer's "Found through broker" select
let currentClientEvents = []; // client_events rows for currentClient, newest-last

const els = {
  errorBox: document.getElementById("errorBox"),
  pageMenuToggle: document.getElementById("pageMenuToggle"),
  pageHeaderMenu: document.getElementById("pageHeaderMenu"),
  pageSettingsBtn: document.getElementById("pageSettingsBtn"),
  settingsMenu: document.getElementById("settingsMenu"),
  dealSideToggleBtn: document.getElementById("dealSideToggleBtn"),
  dealSideLabel: document.getElementById("dealSideLabel"),
  tableWrap: document.getElementById("tableWrap"),
  search: document.getElementById("search"),
  countBadge: document.getElementById("countBadge"),
  menuAddNewBtn: document.getElementById("menuAddNewBtn"),
  clientModal: document.getElementById("clientModal"),
  clientModalTitle: document.getElementById("clientModalTitle"),
  clientModalSubtitle: document.getElementById("clientModalSubtitle"),
  clientModalBody: document.getElementById("clientModalBody"),
  clientModalClose: document.getElementById("clientModalClose"),
  editProfileBtn: document.getElementById("editProfileBtn"),
  requiredPopup: document.getElementById("requiredPopup"),
  requiredPopupText: document.getElementById("requiredPopupText"),
  requiredPopupOk: document.getElementById("requiredPopupOk"),
  confirmDeleteModal: document.getElementById("confirmDeleteModal"),
  menuCategoriesBtn: document.getElementById("menuCategoriesBtn"),
  categoriesSubmenu: document.getElementById("categoriesSubmenu"),
  menuProgressBtn: document.getElementById("menuProgressBtn"),
  progressSubmenu: document.getElementById("progressSubmenu"),
  menuAccountsVisibleBtn: document.getElementById("menuAccountsVisibleBtn"),
  accountsVisiblePopup: document.getElementById("accountsVisiblePopup"),
  accountsVisibleBody: document.getElementById("accountsVisibleBody"),
  accountsVisibleClose: document.getElementById("accountsVisibleClose"),
  menuBuyersVisibleBtn: document.getElementById("menuBuyersVisibleBtn"),
  buyersVisiblePopup: document.getElementById("buyersVisiblePopup"),
  buyersVisibleBody: document.getElementById("buyersVisibleBody"),
  buyersVisibleClose: document.getElementById("buyersVisibleClose"),
  menuNotificationsBtn: document.getElementById("menuNotificationsBtn"),
  notificationsLabel: document.getElementById("notificationsLabel"),
  menuAdvancedBtn: document.getElementById("menuAdvancedBtn"),
  advancedSettingsPopup: document.getElementById("advancedSettingsPopup"),
  advancedSettingsClose: document.getElementById("advancedSettingsClose"),
  personalizedEmailRow: document.getElementById("personalizedEmailRow"),
  personalizedEmailToggle: document.getElementById("personalizedEmailToggle"),
  recommendedFirstEmailRow: document.getElementById("recommendedFirstEmailRow"),
  recommendedFirstEmailToggle: document.getElementById("recommendedFirstEmailToggle"),
  recommendedSecondEmailRow: document.getElementById("recommendedSecondEmailRow"),
  recommendedSecondEmailToggle: document.getElementById("recommendedSecondEmailToggle"),
  personalizedEmailEditorPopup: document.getElementById("personalizedEmailEditorPopup"),
  personalizedEmailEditorToggle: document.getElementById("personalizedEmailEditorToggle"),
  personalizedEmailSubjectInput: document.getElementById("personalizedEmailSubjectInput"),
  personalizedEmailTextarea: document.getElementById("personalizedEmailTextarea"),
  personalizedEmailTokenCompany: document.getElementById("personalizedEmailTokenCompany"),
  personalizedEmailTokenSeller: document.getElementById("personalizedEmailTokenSeller"),
  personalizedEmailError: document.getElementById("personalizedEmailError"),
  personalizedEmailEditorClose: document.getElementById("personalizedEmailEditorClose"),
  aboutUsEmailRow: document.getElementById("aboutUsEmailRow"),
  aboutUsEmailToggle: document.getElementById("aboutUsEmailToggle"),
  aboutUsEmailEditorPopup: document.getElementById("aboutUsEmailEditorPopup"),
  aboutUsEmailEditorToggle: document.getElementById("aboutUsEmailEditorToggle"),
  aboutUsEmailSubjectInput: document.getElementById("aboutUsEmailSubjectInput"),
  aboutUsEmailTextarea: document.getElementById("aboutUsEmailTextarea"),
  aboutUsEmailTokenCompany: document.getElementById("aboutUsEmailTokenCompany"),
  aboutUsEmailTokenSeller: document.getElementById("aboutUsEmailTokenSeller"),
  aboutUsEmailTokenYourName: document.getElementById("aboutUsEmailTokenYourName"),
  aboutUsEmailError: document.getElementById("aboutUsEmailError"),
  aboutUsEmailEditorClose: document.getElementById("aboutUsEmailEditorClose"),
  personalizedTextingRow: document.getElementById("personalizedTextingRow"),
  personalizedTextingToggle: document.getElementById("personalizedTextingToggle"),
  personalizedTextingEditorPopup: document.getElementById("personalizedTextingEditorPopup"),
  personalizedTextingEditorToggle: document.getElementById("personalizedTextingEditorToggle"),
  personalizedTextingTextarea: document.getElementById("personalizedTextingTextarea"),
  personalizedTextingTokenCompany: document.getElementById("personalizedTextingTokenCompany"),
  personalizedTextingTokenSeller: document.getElementById("personalizedTextingTokenSeller"),
  personalizedTextingError: document.getElementById("personalizedTextingError"),
  personalizedTextingEditorClose: document.getElementById("personalizedTextingEditorClose"),
  clientSubtabs: document.getElementById("clientSubtabs"),
  introCallPopup: document.getElementById("introCallPopup"),
  introCallPopupBody: document.getElementById("introCallPopupBody"),
  introCallPopupClose: document.getElementById("introCallPopupClose"),
  eventDateModal: document.getElementById("eventDateModal"),
  eventDateModalTitle: document.getElementById("eventDateModalTitle"),
  eventDateInput: document.getElementById("eventDateInput"),
  eventTimeWrap: document.getElementById("eventTimeWrap"),
  eventTimeInput: document.getElementById("eventTimeInput"),
  eventTimezoneWrap: document.getElementById("eventTimezoneWrap"),
  eventTimezoneInput: document.getElementById("eventTimezoneInput"),
  eventSubtypeWrap: document.getElementById("eventSubtypeWrap"),
  eventSubtypeSelect: document.getElementById("eventSubtypeSelect"),
  eventTaskWrap: document.getElementById("eventTaskWrap"),
  eventTaskInput: document.getElementById("eventTaskInput"),
  eventDateConfirmBtn: document.getElementById("eventDateConfirmBtn"),
  eventDateCancelBtn: document.getElementById("eventDateCancelBtn"),
  counterpartModal: document.getElementById("counterpartModal"),
  counterpartSearchInput: document.getElementById("counterpartSearchInput"),
  counterpartList: document.getElementById("counterpartList"),
  counterpartConfirmBtn: document.getElementById("counterpartConfirmBtn"),
  counterpartCancelBtn: document.getElementById("counterpartCancelBtn"),
  transferOwnershipModal: document.getElementById("transferOwnershipModal"),
  transferOwnershipSearchInput: document.getElementById("transferOwnershipSearchInput"),
  transferOwnershipList: document.getElementById("transferOwnershipList"),
  transferOwnershipError: document.getElementById("transferOwnershipError"),
  transferOwnershipConfirmBtn: document.getElementById("transferOwnershipConfirmBtn"),
  transferOwnershipCancelBtn: document.getElementById("transferOwnershipCancelBtn"),
  intendedBuyerModal: document.getElementById("intendedBuyerModal"),
  intendedBuyerSearchInput: document.getElementById("intendedBuyerSearchInput"),
  intendedBuyerList: document.getElementById("intendedBuyerList"),
  intendedBuyerConfirmBtn: document.getElementById("intendedBuyerConfirmBtn"),
  intendedBuyerCancelBtn: document.getElementById("intendedBuyerCancelBtn"),
  confirmDeleteTitle: document.getElementById("confirmDeleteTitle"),
  confirmConvertModal: document.getElementById("confirmConvertModal"),
  confirmConvertTitle: document.getElementById("confirmConvertTitle"),
  confirmConvertYesBtn: document.getElementById("confirmConvertYesBtn"),
  confirmConvertNoBtn: document.getElementById("confirmConvertNoBtn"),
  eventReportModal: document.getElementById("eventReportModal"),
  eventReportInput: document.getElementById("eventReportInput"),
  eventReportConfirmBtn: document.getElementById("eventReportConfirmBtn"),
  eventReportCancelBtn: document.getElementById("eventReportCancelBtn"),
  editEventModal: document.getElementById("editEventModal"),
  editEventDateInput: document.getElementById("editEventDateInput"),
  editEventTimeWrap: document.getElementById("editEventTimeWrap"),
  editEventTimeInput: document.getElementById("editEventTimeInput"),
  editEventTimezoneWrap: document.getElementById("editEventTimezoneWrap"),
  editEventTimezoneInput: document.getElementById("editEventTimezoneInput"),
  editEventReportWrap: document.getElementById("editEventReportWrap"),
  editEventReportInput: document.getElementById("editEventReportInput"),
  editEventSaveBtn: document.getElementById("editEventSaveBtn"),
  editEventDeleteBtn: document.getElementById("editEventDeleteBtn"),
  editEventCancelBtn: document.getElementById("editEventCancelBtn"),
};

els.introCallPopupClose.addEventListener("click", () => els.introCallPopup.classList.add("hidden"));

// `title` defaults to the original "Delete this client?" wording so the
// existing client-delete call site (handleDelete) doesn't need to change;
// the Timeline event-delete flow (openEditEventModal) passes its own.
function openConfirmDelete(onConfirm, title) {
  els.confirmDeleteTitle.textContent = title || "Delete this client?";
  els.confirmDeleteModal.classList.remove("hidden");
  const yesBtn = document.getElementById("confirmDeleteYesBtn");
  const noBtn = document.getElementById("confirmDeleteNoBtn");
  const cleanup = () => {
    els.confirmDeleteModal.classList.add("hidden");
    yesBtn.removeEventListener("click", onYes);
    noBtn.removeEventListener("click", onNo);
  };
  const onYes = () => {
    cleanup();
    onConfirm();
  };
  const onNo = () => cleanup();
  yesBtn.addEventListener("click", onYes);
  noBtn.addEventListener("click", onNo);
}

// Same shape as openConfirmDelete above, own modal (own confirm-button
// wording — "Convert" reads oddly on a button that says "Delete").
function openConfirmConvert(onConfirm, title) {
  els.confirmConvertTitle.textContent = title || "Convert this client?";
  els.confirmConvertModal.classList.remove("hidden");
  const yesBtn = els.confirmConvertYesBtn;
  const noBtn = els.confirmConvertNoBtn;
  const cleanup = () => {
    els.confirmConvertModal.classList.add("hidden");
    yesBtn.removeEventListener("click", onYes);
    noBtn.removeEventListener("click", onNo);
  };
  const onYes = () => {
    cleanup();
    onConfirm();
  };
  const onNo = () => cleanup();
  yesBtn.addEventListener("click", onYes);
  noBtn.addEventListener("click", onNo);
}

function monthName(m) {
  return MONTH_NAMES[m] || "";
}
function clientDisplayName(c) {
  return c.full_name || "—";
}
function clientLocation(c) {
  return [c.city, stateToCode(c.state)].filter(Boolean).join(", ") || "—";
}
function clientSecondary(c) {
  return c.company_name || "—";
}
// "Company name, City, State" (or just location if no company) — used in the
// mobile card list's subtitle line.
function clientCompanyAndLocation(c) {
  const loc = clientLocation(c);
  return [c.company_name || "", loc === "—" ? "" : loc].filter(Boolean).join(", ");
}

// ---------------------------------------------------------------------------
// List view
// ---------------------------------------------------------------------------

// Same 4 columns renderTable's real <table> uses (Name/Company/Location/
// Person responsible) — see skeletonListHtml in js/placeholders.js.
const CLIENTS_SKELETON_COLUMN_WIDTHS = ["55%", "60%", "45%", "40%"];

function showClientsLoadFailed() {
  els.tableWrap.innerHTML = `<div class="empty-state" role="alert"><p>Couldn't load your clients. Nothing is lost.</p><button type="button" class="btn secondary" id="clientsRetryBtn">Retry</button></div>`;
  document.getElementById("clientsRetryBtn")?.addEventListener("click", loadClients);
}

async function loadClients() {
  // Shown the instant a fetch starts (see placeholders.js) rather than
  // leaving the previous side's now-stale rows up, or a blank area, while
  // this one loads — replaced by the real render (or an empty-state
  // message, or the offline-cache fallback below) as soon as it resolves.
  els.tableWrap.innerHTML = skeletonListHtml({ columnWidths: CLIENTS_SKELETON_COLUMN_WIDTHS });
  const cacheKey = "clients_" + getClientSide();
  const { data, error } = await supabase
    .from("clients")
    .select("*")
    .eq("client_type", getClientSide())
    .order("created_at", { ascending: false });
  if (error) {
    // A real (non-network) error keeps its original behavior — an inline
    // error message, since falling back to stale data would hide an actual
    // bug (bad RLS, bad query, etc). Only a network-shaped failure (see
    // js/offlineCache.js) falls back to the last successfully loaded list.
    if (!isNetworkError(error)) return showClientsLoadFailed();
    const cached = cacheGet(cacheKey);
    if (!cached) { showClientsLoadFailed(); return hideOfflineNotice(); }
    clients = cached;
    showOfflineNotice(true);
    await loadClientProgressStages();
    await loadSourceDialCompanies();
    renderTable();
    return;
  }
  hideOfflineNotice();
  clients = data || [];
  cacheSet(cacheKey, clients);
  await loadClientProgressStages();
  await loadSourceDialCompanies();
  // The filter's option labels depend on which clients are loaded (see
  // progressStagesFor), so refresh them now that the list has changed.
  renderProgressSubmenu();
  renderTable();
}

// client_id -> furthest confirmed progress milestone (see progressStagesFor
// above), used solely by the "Progress" filter. Recomputed whenever the
// client list itself reloads, plus after any action that can change a
// client_events row's confirmed state (see toggleClientEventConfirmed,
// confirmEventWithReport, deleteClientEvent below) so the filter doesn't go
// stale while you're viewing someone's Timeline. RLS already scopes which
// rows come back (own account, or admin/team-lead viewing a teammate's —
// same as client_events_select_own), so no extra client_id filtering is
// needed here. Each client's furthest-stage index is computed against ITS
// OWN side's step list (seller vs buyer), since the two lists differ.
let clientProgressStages = new Map();
async function loadClientProgressStages() {
  const clientById = new Map(clients.map((c) => [c.id, c]));
  const { data, error } = await supabase
    .from("client_events")
    .select("client_id, event_type")
    .eq("confirmed", true)
    .in("event_type", ALL_PROGRESS_STEPS.map((s) => s.type));
  if (error) return; // best-effort — Progress filter just won't narrow anything down
  const next = new Map();
  const furthest = new Map(); // client_id -> furthest milestone type in its OWN list
  (data || []).forEach((row) => {
    const owner = clientById.get(row.client_id);
    const stepIndex = Object.fromEntries(progressStepsFor(owner?.client_type, owner?.tracking_flow).map((s, i) => [s.type, i]));
    const idx = stepIndex[row.event_type];
    if (idx === undefined) return; // not one of this client's own side's milestones
    const currentType = furthest.get(row.client_id);
    const currentIdx = currentType !== undefined ? stepIndex[currentType] : -1;
    if (idx > currentIdx) furthest.set(row.client_id, row.event_type);
  });
  furthest.forEach((type, clientId) => next.set(clientId, filterStageFor(clientById.get(clientId), type)));
  clientProgressStages = next;
}
// Which Progress-filter option a questionnaire-flow client's milestone counts
// under: "Bid accepted by seller" stands in for LOI; everything else keeps its
// own name (a seller's Questionnaire and Intro call each have their own option).
function filterStageFor(client, type) {
  return client?.tracking_flow === QUESTIONNAIRE_FLOW && type === "bid_accepted" ? "loi" : type;
}
function clientProgressStage(clientId) {
  return clientProgressStages.get(clientId) || "no_meetings";
}

// Search: matches a client's name, business name, phone number(s) (any format:
// "801-555-1234", "(801) 555 1234", "8015551234"), industry — and, so a
// client whose own Company field is empty (e.g. buyers made from a dial, which
// don't copy the dial's company over) can still be found by business name, the
// company on the dial it came from and the name part of its email domain
// (kylew@summitleadpartners.ai -> "summitleadpartners"). Both sides are
// compared with punctuation and spaces stripped, so "summit lead", "Pitts
// Oilfield & Services" and "pitts oilfield services" all still hit.
const searchNorm = (str) => String(str || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
let sourceDialCompanyByClient = new Map(); // client id -> company_name of the dial it came from

async function loadSourceDialCompanies() {
  sourceDialCompanyByClient = new Map();
  const dialIds = [...new Set(clients.map((c) => c.source_dial_id).filter(Boolean))];
  if (!dialIds.length) return;
  const { data } = await supabase.from("dials").select("id, company_name").in("id", dialIds);
  const byDial = new Map((data || []).map((d) => [d.id, d.company_name]));
  clients.forEach((c) => {
    const company = c.source_dial_id && byDial.get(c.source_dial_id);
    if (company) sourceDialCompanyByClient.set(c.id, company);
  });
}

function emailDomainName(email) {
  const domain = String(email || "").split("@")[1] || "";
  const labels = domain.split(".");
  return labels.length > 1 ? labels.slice(0, -1).join("") : domain;
}

function clientSearchMatches(c, q) {
  const needle = searchNorm(q);
  const fields = [clientDisplayName(c), c.company_name, sourceDialCompanyByClient.get(c.id), c.industry, emailDomainName(c.email), c.phone, c.mobile_phone, c.company_phone];
  if (fields.some((f) => (f || "").toLowerCase().includes(q))) return true;
  if (needle && fields.some((f) => searchNorm(f).includes(needle))) return true;
  // Several words: every word just has to appear somewhere in the client's
  // name/business/etc., in any order ("pitts oilfield services" finds "Pitts
  // Oilfield Products & Services, LLC").
  const words = q.split(/\s+/).map(searchNorm).filter(Boolean);
  const haystack = fields.map(searchNorm).join(" ");
  return words.length > 1 && words.every((w) => haystack.includes(w));
}

function renderTable() {
  const q = els.search.value.trim().toLowerCase();
  // Only admins and team leads have these filter buttons; a filter saved in this browser by another login must not hide an intern's rows.
  const canFilter = isAdmin || isTeamLead;
  const visibleAccountIds = canFilter ? getVisibleAccountIds() : null;
  const visibleBuyerIds = canFilter ? getVisibleAccountIds(BUYERS_VISIBLE_KEY) : null;
  const rows = clients.filter(
    (c) =>
      (!q || clientSearchMatches(c, q)) &&
      !hiddenClientStatuses.has(c.pipeline_status || "not_in_contact") &&
      // Admin-only "Accounts visible" filter (now shared across Clients,
      // Dials, and Profile — see js/accountsVisible.js), applied before
      // Categories can hide/show anything further (see
      // renderCategoriesSubmenu). null means no account filter is active
      // (every account's clients pass through).
      (!visibleAccountIds || visibleAccountIds.has(c.created_by)) &&
      // "Progress" filter (see renderProgressSubmenu) — additive rather than
      // subtractive: an empty selectedProgressStages means no filter is
      // active at all (every client passes through), matching none of the 8
      // options being picked yet.
      (getClientSide() === "broker" || selectedProgressStages.size === 0 || selectedProgressStages.has(clientProgressStage(c.id))) &&
      // "Buyers visible" (see menuBuyersVisibleBtn wiring below) — Sellers
      // side only, so this is a no-op on the Buyers side even if a
      // selection is still saved from earlier. null means no filter active
      // (every buyer's sellers pass through). Once narrowed, a seller with
      // no buyer attached (intended_buyer_id null) never matches any
      // specific selection — it isn't "attached to a selected buyer" under
      // any choice — same as the feature's own description.
      (!visibleBuyerIds || getClientSide() !== "seller" || (c.intended_buyer_id && visibleBuyerIds.has(c.intended_buyer_id)))
  );
  // Header line says what is in view: how many of which side, and (admin / team lead) whose accounts.
  const sideWord = { seller: "seller", buyer: "buyer", broker: "broker" }[getClientSide()] || "client";
  const acctWord = !(isAdmin || isTeamLead) ? "" : !visibleAccountIds ? "all accounts" : visibleAccountIds.size === 1 && visibleAccountIds.has(profile.id) ? "my account" : `${visibleAccountIds.size} account${visibleAccountIds.size === 1 ? "" : "s"}`;
  const newLabel = els.menuAddNewBtn.querySelector(".menu-item-label");
  if (newLabel) newLabel.textContent = `New ${sideWord}`;
  els.countBadge.textContent = `${rows.length} ${sideWord}${rows.length === 1 ? "" : "s"}${acctWord ? ` \u00b7 ${acctWord}` : ""}`;

  if (rows.length === 0) {
    const hint = q ? `No ${sideWord}s match "${escapeHtml(els.search.value.trim())}".` : `No ${sideWord}s to show${acctWord && visibleAccountIds ? ". If you expected some, check Accounts visible in the gear menu." : " yet."}`;
    els.tableWrap.innerHTML = `<div class="empty-state">${hint}</div>`;
    return;
  }

  els.tableWrap.innerHTML = `
    <table class="list-table">
      <thead>
        <tr><th>Name</th><th>Company</th><th>Location</th><th>Person responsible</th></tr>
      </thead>
      <tbody>
        ${rows
          .map(
            (c) => `
          <tr class="clickable-row" tabindex="0" data-id="${c.id}" style="background:${clientStatusInfo(c.pipeline_status).bg};">
            <td data-label="Name">${escapeHtml(clientDisplayName(c))}</td>
            <td class="muted" data-label="Company">${escapeHtml(clientSecondary(c))}</td>
            <td class="muted" data-label="Location">${escapeHtml(clientLocation(c))}</td>
            <td class="muted" data-label="Person responsible">${escapeHtml(c.intern_name || "—")}</td>
          </tr>`
          )
          .join("")}
      </tbody>
    </table>

    <!-- Mobile-only simplified card list (shown instead of the table below
         the 720px breakpoint — see css/style.css). No column labels: just
         the name, then company + location, then instant-contact icons. -->
    <div class="mobile-list">
      ${rows
        .map(
          (c) => `
        <div class="mobile-card clickable-row" tabindex="0" role="button" aria-label="Open ${escapeHtml(c.name || c.company_name || "client")}" data-id="${c.id}" style="background:${clientStatusInfo(c.pipeline_status).bg}; border-color:${clientStatusInfo(c.pipeline_status).border};">
          <div class="mc-main">
            <div class="mc-name">${escapeHtml(clientDisplayName(c))}</div>
            <div class="mc-sub">${escapeHtml(clientCompanyAndLocation(c))}</div>
          </div>
          ${contactActionIcons({ phone: c.mobile_phone || c.company_phone, email: c.email })}
        </div>`
        )
        .join("")}
    </div>
  `;

  els.tableWrap.querySelectorAll("[data-id]").forEach((row) => {
    row.addEventListener("click", () => openDetailModal(clients.find((c) => c.id === row.dataset.id)));
    // rows are keyboard-reachable: Enter or Space opens the client (only when the row itself has focus, not a button inside it)
    row.addEventListener("keydown", (e) => {
      if ((e.key === "Enter" || e.key === " ") && e.target === row) { e.preventDefault(); openDetailModal(clients.find((c) => c.id === row.dataset.id)); }
    });
  });
  stopContactActionPropagation(els.tableWrap);
  wireQuickSendButtons(els.tableWrap);
}

els.search.addEventListener("input", renderTable);

// ---------------------------------------------------------------------------
// "Categories" filter — same submenu-of-colored-rectangles pattern as the
// Dials page's Categories button (js/dials.js renderCategoriesSubmenu /
// positionCategoriesSubmenu), just with the 5 client pipeline statuses.
// ---------------------------------------------------------------------------

function renderCategoriesSubmenu() {
  // "Select all" sits above the individual categories as a master toggle —
  // same select-all/deselect-all-on-second-press pattern as the Accounts
  // visible popup's own Select all row (see js/accountsVisible.js). "All
  // selected" here means nothing is currently hidden.
  const sideStatuses = statusesFor(getClientSide());
  const allCategoriesSelected = sideStatuses.every((st) => !hiddenClientStatuses.has(st.value));
  const selectAllHTML = `
      <button type="button" class="category-rect-option select-all-option ${allCategoriesSelected ? "is-selected" : ""}" data-select-all="1">
        <span class="category-rect-swatch progress-check-swatch">${allCategoriesSelected ? CHECK_SVG : ""}</span>Select all
      </button>`;
  els.categoriesSubmenu.innerHTML =
    selectAllHTML +
    sideStatuses.map(
      (s) => `
      <button type="button" class="category-rect-option ${hiddenClientStatuses.has(s.value) ? "is-hidden" : ""}" data-value="${s.value}">
        <span class="category-rect-swatch" style="background:${s.dot}; border-color:${s.border};"></span>${escapeHtml(statusLabel(s))}
      </button>`
    ).join("");
  els.categoriesSubmenu.querySelector("[data-select-all]").addEventListener("click", (e) => {
    e.stopPropagation();
    // Pressing it again once everything is selected hides every category
    // instead of being a no-op; otherwise (partial or none selected) it
    // shows everything, same select-all/deselect-all-on-second-press pattern
    // as Accounts visible's own Select all row.
    if (allCategoriesSelected) {
      sideStatuses.forEach((st) => hiddenClientStatuses.add(st.value));
    } else {
      sideStatuses.forEach((st) => hiddenClientStatuses.delete(st.value));
    }
    persistHiddenClientStatuses();
    renderCategoriesSubmenu();
    renderTable();
  });
  els.categoriesSubmenu.querySelectorAll(".category-rect-option[data-value]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const v = btn.dataset.value;
      if (hiddenClientStatuses.has(v)) hiddenClientStatuses.delete(v);
      else hiddenClientStatuses.add(v);
      persistHiddenClientStatuses();
      renderCategoriesSubmenu();
      renderTable();
    });
  });
}
renderCategoriesSubmenu();

function positionCategoriesSubmenu() {
  const rect = els.menuCategoriesBtn.getBoundingClientRect();
  const submenuWidth = els.categoriesSubmenu.offsetWidth || 190;
  let left = rect.right + 8;
  let top = rect.top;
  els.categoriesSubmenu.style.minWidth = "";
  if (left + submenuWidth > window.innerWidth) {
    left = rect.left - submenuWidth - 8;
    // No room on either side (a phone-width menu): drop it just under the button instead of covering the labels
    // anchored: same left edge and width as the Categories row, so it reads as opening from that item
    if (left < 8) { left = rect.left; top = rect.bottom + 4; els.categoriesSubmenu.style.minWidth = `${Math.min(rect.width, window.innerWidth - 16)}px`; }
  }
  els.categoriesSubmenu.style.left = `${Math.max(8, left)}px`;
  els.categoriesSubmenu.style.top = `${top}px`;
}

els.menuCategoriesBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  const opening = els.categoriesSubmenu.classList.contains("hidden");
  els.progressSubmenu.classList.add("hidden");
  els.categoriesSubmenu.classList.toggle("hidden");
  if (opening) positionCategoriesSubmenu();
});

// ---------------------------------------------------------------------------
// "Progress" filter — a second submenu-of-rectangles button, positioned in
// the page-header menu directly between New client and Categories (see
// menuProgressBtn in clients.html). Same fixed-position escape-the-clip
// pattern as Categories just above, but ADDITIVE rather than subtractive:
// with nothing selected every client shows (no filter active, same as
// Categories' all-visible default); selecting one or more of the options
// (see progressStagesFor — differs by seller/buyer, re-rendered whenever the
// deal-side toggle flips) narrows the list down to clients whose furthest
// confirmed milestone (loadClientProgressStages/clientProgressStage above)
// matches one of the selections. Reuses .category-rect-option's
// rectangle-row styling, with an ".is-selected" checkbox look instead of
// Categories' ".is-hidden" dimming (see css/style.css).
// ---------------------------------------------------------------------------

function renderProgressSubmenu() {
  els.progressSubmenu.innerHTML = progressStagesFor(getClientSide()).map(
    (p) => `
      <button type="button" class="category-rect-option ${selectedProgressStages.has(p.value) ? "is-selected" : ""}" data-value="${p.value}">
        <span class="category-rect-swatch progress-check-swatch">${selectedProgressStages.has(p.value) ? CHECK_SVG : ""}</span>${escapeHtml(p.label)}
      </button>`
  ).join("");
  els.progressSubmenu.querySelectorAll(".category-rect-option").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const v = btn.dataset.value;
      if (selectedProgressStages.has(v)) selectedProgressStages.delete(v);
      else selectedProgressStages.add(v);
      persistSelectedProgressStages();
      renderProgressSubmenu();
      renderTable();
    });
  });
}
renderProgressSubmenu();

// Brokers have no Progress milestones, so the filter is hidden on that side.
function updateProgressBtnVisibility() {
  els.menuProgressBtn.classList.toggle("hidden", getClientSide() === "broker");
  if (getClientSide() === "broker") els.progressSubmenu.classList.add("hidden");
}
updateProgressBtnVisibility();

function positionProgressSubmenu() {
  const rect = els.menuProgressBtn.getBoundingClientRect();
  const submenuWidth = els.progressSubmenu.offsetWidth || 190;
  let left = rect.right + 8;
  if (left + submenuWidth > window.innerWidth) {
    left = rect.left - submenuWidth - 8;
  }
  els.progressSubmenu.style.left = `${Math.max(8, left)}px`;
  els.progressSubmenu.style.top = `${rect.top}px`;
}

els.menuProgressBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  const opening = els.progressSubmenu.classList.contains("hidden");
  els.categoriesSubmenu.classList.add("hidden");
  els.progressSubmenu.classList.toggle("hidden");
  if (opening) positionProgressSubmenu();
});

// ---------------------------------------------------------------------------
// "Accounts visible" filter — a single shared setting across Clients, Dials,
// and Profile (see js/accountsVisible.js), visible to admins and team leads.
// Requires clients_select_own to also allow is_admin()/is_team_lead_of() (see
// supabase/schema.sql) — otherwise the session could never fetch other
// accounts' clients in the first place, filter or no filter. The Categories
// filter above is applied on top of whatever this leaves in (see
// renderTable).
// ---------------------------------------------------------------------------

if (isAdmin || isTeamLead) els.menuAccountsVisibleBtn.classList.remove("hidden");

if (isAdmin || isTeamLead) {
  wireAccountsVisiblePopup({
    menuBtn: els.menuAccountsVisibleBtn,
    popupEl: els.accountsVisiblePopup,
    bodyEl: els.accountsVisibleBody,
    closeBtn: els.accountsVisibleClose,
    closePageHeaderMenu: closePageHeaderMenu,
    myProfileId: profile.id,
    getAllAccounts: async () => {
      // Admins see everyone. A team lead only ever sees themselves plus the
      // interns on their own team (same team_id, role = intern) — never an
      // admin or another team lead who happens to share that team_id, and
      // never every account. Requires clients_select_own to also allow
      // is_team_lead_of() (now intern-only, see supabase/schema.sql),
      // otherwise a team lead's session could never fetch a teammate's
      // clients in the first place, filter or no filter.
      if (isAdmin) {
        const { data, error } = await supabase.from("profiles").select("id, full_name, role, team_id").order("full_name", { ascending: true });
        return error ? [] : withoutAi(data);
      }
      return loadTeamScopeAccounts(profile);
    },
    // Admin-only — groups the popup's account list under team section
    // labels (same real teams shown in the Teams popup) so an admin with
    // many accounts can tell them apart at a glance, rather than one long
    // alphabetical list. Team leads' own pool is already just themselves +
    // their interns, so grouping isn't offered there.
    getTeams: groupsByTeam(profile, isAdmin)
      ? async () => {
          const { data, error } = await supabase.from("teams").select("id, name").order("sort_order", { ascending: true });
          return error ? [] : withoutAi(data);
        }
      : undefined,
    onChange: renderTable,
    escapeHtml,
  });
}

// ---------------------------------------------------------------------------
// "Buyers visible" filter — Sellers side only, admin/team-lead only. Each
// seller client is attached to at most one buyer (clients.intended_buyer_id,
// set via the "Intended buyer" picker on the client's own Profile — see
// openIntendedBuyerPicker), so unlike Accounts visible (which filters by who
// OWNS a client) this filters by who a seller is ATTACHED to. Reuses the
// exact same shared popup component as Accounts visible above, just with its
// own independent storageKey (BUYERS_VISIBLE_KEY) and a buyer-specific
// options list instead of an account list — see renderTable's own filter
// clause for how the selection is actually applied.
// ---------------------------------------------------------------------------

// Shows/hides the triangle menu's "Buyers visible" item — admin/team-lead
// only, and only while viewing Sellers (a seller's intended_buyer_id is the
// whole premise of this filter; it has nothing to filter on the Buyers
// side). Called once up front and again from wireDealSideToggle's callback
// every time the Sellers/Buyers side actually changes.
function updateBuyersVisibleBtnVisibility() {
  els.menuBuyersVisibleBtn.classList.toggle("hidden", !(isAdmin || isTeamLead) || getClientSide() !== "seller");
}
updateBuyersVisibleBtnVisibility();

if (isAdmin || isTeamLead) {
  wireAccountsVisiblePopup({
    menuBtn: els.menuBuyersVisibleBtn,
    popupEl: els.buyersVisiblePopup,
    bodyEl: els.buyersVisibleBody,
    closeBtn: els.buyersVisibleClose,
    closePageHeaderMenu: closePageHeaderMenu,
    myProfileId: profile.id,
    storageKey: BUYERS_VISIBLE_KEY,
    // Derived straight from the currently loaded seller clients' own
    // intended_buyer_id values — the button (and so this popup) is only
    // ever reachable while `clients` holds sellers, so every non-null
    // intended_buyer_id here is exactly the set of buyers actually worth
    // offering as a filter. A plain id lookup on `clients` naturally
    // respects RLS the same way every other query in this file already
    // does, so nothing extra is needed to keep this scoped to buyers the
    // caller can actually see.
    getAllAccounts: async () => {
      const buyerIds = [...new Set(clients.map((c) => c.intended_buyer_id).filter(Boolean))];
      if (!buyerIds.length) return [];
      const { data, error } = await supabase.from("clients").select("id, full_name").in("id", buyerIds).order("full_name", { ascending: true });
      return error ? [] : withoutAi(data);
    },
    onChange: renderTable,
    escapeHtml,
  });
}

// ---------------------------------------------------------------------------
// Field sections — shared between "new client" and the Profile tab
// ---------------------------------------------------------------------------

function rf(label, value) {
  const v = value === null || value === undefined || value === "" ? "" : String(value);
  return `<div class="readonly-field"><div class="rf-label">${escapeHtml(label)}</div><div class="rf-value ${v ? "" : "empty"}">${v ? escapeHtml(v) : "Not provided"}</div></div>`;
}

// Adds an https:// scheme if the stored value doesn't already have one (a
// bare "linkedin.com/in/..." or "www.linkedin.com/..." typed into the field
// isn't a valid href on its own — clicking it would be treated as a relative
// link on this site instead of opening LinkedIn).
function normalizeUrl(value) {
  const v = String(value).trim();
  return /^https?:\/\//i.test(v) ? v : `https://${v}`;
}

// Same shape as rf() but renders the value as an actual clickable link
// (opens in a new tab) instead of plain text — used for LinkedIn so pressing
// it takes you straight to the profile instead of just displaying the URL.
function rfLink(label, value) {
  const v = value === null || value === undefined || value === "" ? "" : String(value);
  const valueHTML = v
    ? `<a href="${escapeHtml(normalizeUrl(v))}" target="_blank" rel="noopener noreferrer">${escapeHtml(v)}</a>`
    : "Not provided";
  return `<div class="readonly-field"><div class="rf-label">${escapeHtml(label)}</div><div class="rf-value ${v ? "" : "empty"}">${valueHTML}</div></div>`;
}

// Location as its own readonly row (above Email), with the map pin next to
// it — same idea as rfContact's icon row, but for the location + pin instead
// of a phone/email + contact icons.
function rfLocation(client) {
  const loc = clientLocation(client);
  const mapsLink = locationPinLink(client.city, client.state, "pin-body-row");
  return `
    <div class="readonly-field">
      <div class="rf-label">Location</div>
      <div class="rf-value-row">
        <div class="rf-value ${loc === "—" ? "empty" : ""}">${loc === "—" ? "Not provided" : escapeHtml(loc)}</div>
        ${mapsLink}
      </div>
    </div>`;
}

// "Categories" pipeline-status dropdown — a colored rectangle button showing
// the current status that reveals a dropdown of all 5 on click, same visual
// component as the dial popup's status dropdown (js/dials.js), reusing its
// .dial-status-* classes directly rather than duplicating that CSS. Sits
// right below the header, above Location (see buildClientViewHTML) — the
// only thing shown in the Profile tab that isn't part of the editable form.
function categoryDropdownHTML(client) {
  const info = clientStatusInfo(client.pipeline_status);
  return `
    <div class="dial-status-dropdown client-status-dropdown">
      <button type="button" class="dial-status-btn" id="clientStatusBtn"
        style="background:${info.bg}; border-color:${info.border};">${escapeHtml(statusLabel(info, client.client_type))}</button>
      <div class="dial-status-menu hidden" id="clientStatusMenu">
        ${statusesFor(client.client_type)
          .map(
            (s) => `
          <button type="button" class="dial-status-option" data-value="${s.value}">
            <span class="dial-status-dot" style="background:${s.dot}; border-color:${s.border};"></span>${escapeHtml(statusLabel(s, client.client_type))}
          </button>`
          )
          .join("")}
      </div>
    </div>`;
}

// Wires the category dropdown's open/close + option clicks — called after
// buildClientViewHTML's markup lands in the DOM (Profile tab only).
function wireCategoryDropdown() {
  const statusBtn = document.getElementById("clientStatusBtn");
  if (!statusBtn) return;
  const statusMenu = document.getElementById("clientStatusMenu");
  statusBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    statusMenu.classList.toggle("hidden");
  });
  document.addEventListener("click", () => statusMenu.classList.add("hidden"), { once: true });
  statusMenu.querySelectorAll(".dial-status-option").forEach((btn) => {
    btn.addEventListener("click", () => updateClientStatus(btn.dataset.value));
  });
}

async function updateClientStatus(newStatus) {
  const { error } = await supabase.from("clients").update({ pipeline_status: newStatus }).eq("id", currentClient.id);
  if (error) return showError(document.getElementById("clientModalError"), error);
  currentClient.pipeline_status = newStatus;
  const idx = clients.findIndex((c) => c.id === currentClient.id);
  if (idx !== -1) clients[idx].pipeline_status = newStatus;
  renderModalBody();
  renderTable();
}

// Flat, non-tabbed read-only view — matches the Dials detail popup's layout
// (see buildDialViewHTML in js/dials.js) instead of the old
// accordion-sections-in-tabs design. Name is only shown once, up in the
// header (see renderModalBody) — company name lives in the header subtitle,
// but location has moved down here (above Email) instead of being in that
// subtitle too.
// "$min - $max" (falling back to just whichever side is actually set, or ""
// if neither is) — the read-only display counterpart to the buyer Notes
// tab's EBITDA range desired min/max inputs (see buildEditableSections in
// js/clientForm.js).
function priceRangeDisplay(client) {
  const hasMin = client.money_to_spend_min != null;
  const hasMax = client.money_to_spend_max != null;
  if (!hasMin && !hasMax) return "";
  const fmt = (v) => `$${Number(v).toLocaleString()}`;
  if (hasMin && hasMax) return `${fmt(client.money_to_spend_min)} - ${fmt(client.money_to_spend_max)}`;
  return fmt(hasMin ? client.money_to_spend_min : client.money_to_spend_max);
}

// "Found through broker" row on a buyer's profile — the broker's name is a
// link into that broker's own profile (admins only; other roles can't see
// broker rows, so for them it's plain text).
function brokerLinkRowHTML(client) {
  const name = client._brokerName;
  const valueHTML = !client.broker_id || !name
    ? "Not found through broker"
    : isAdmin
      ? `<a href="#" id="openBrokerLink" data-broker-id="${client.broker_id}">${escapeHtml(name)}</a>`
      : escapeHtml(name);
  const empty = !client.broker_id || !name;
  return `<div class="readonly-field"><div class="rf-label">Found through broker</div><div class="rf-value ${empty ? "empty" : ""}">${valueHTML}</div></div>`;
}

function wireBrokerLink() {
  const link = document.getElementById("openBrokerLink");
  if (!link) return;
  link.addEventListener("click", async (e) => {
    e.preventDefault();
    const { data } = await supabase.from("clients").select("*").eq("id", link.dataset.brokerId).maybeSingle();
    if (data) await openDetailModal(data, "referrals");
  });
}

function buildClientViewHTML(client) {
  if (client.client_type === "broker") {
    return `
      ${categoryDropdownHTML(client)}
      ${rfLocation(client)}
      ${rfContact("Email", client.email, "email")}
      ${buildPhoneNumbersHTML(client)}
      ${rfLink("LinkedIn", client.linkedin)}
      ${rf("Company", client.company_name)}
      ${rf("Person responsible", client.intern_name)}
      ${rf("Industry", client.industry)}
      ${rf(lookingForLabel("broker"), client.looking_for)}
      ${rf("Other notes", client.other_notes)}
    `;
  }
  const isBuyer = client.client_type === "buyer";
  // founded_month can now be blank while founded_year is set (see
  // clientForm.js's separate month/year selects) — filter(Boolean) avoids a
  // stray leading space in that case instead of assuming both are present.
  const founded = client.founded_year ? [monthName(client.founded_month), client.founded_year].filter(Boolean).join(" ") : "";
  return `
    ${categoryDropdownHTML(client)}
    ${rfLocation(client)}
    ${rfContact("Email", client.email, "email")}
    ${buildPhoneNumbersHTML(client)}
    ${rfLink("LinkedIn", client.linkedin)}
    ${rf("Person responsible", client.intern_name)}
    ${isBuyer ? brokerLinkRowHTML(client) : rf("Intended buyer", client._intendedBuyerName || "None")}
    ${isBuyer ? "" : rf("Industry sector", client.industry)}
    ${isBuyer ? "" : rf("Annual revenue", client.annual_revenue != null ? `$${Number(client.annual_revenue).toLocaleString()}` : "")}
    ${isBuyer ? "" : rf("Employees", client.employee_count)}
    ${isBuyer ? "" : rf("Founded", founded)}
    ${isBuyer ? rf("EBITDA range desired", priceRangeDisplay(client)) : ""}
    ${rf(lookingForLabel(client.client_type), client.looking_for)}
    ${rf("Notes", client.other_notes)}
    ${isBuyer ? rf("Client bio", client.bio) + rf("FAQ", client.faq) : ""}
  `;
}

// ---------------------------------------------------------------------------
// Progress tab — vertical stepper of the client's own side's milestones (see
// progressStepsFor — sellers and buyers now have different lists/orders),
// each checked off green only once a client_events row with the matching
// event_type has actually been confirmed (checked off) on the Timeline tab —
// see the timeline-confirm-btn / toggleClientEventConfirmed. Merely logging
// the event via Timeline's "+" menu is NOT enough on its own; it also has to
// be marked as happened before the Progress dot reflects it.
// ---------------------------------------------------------------------------
function buildProgressHTML(events) {
  const doneTypes = new Set(events.filter((e) => e.confirmed).map((e) => e.event_type));
  const steps = progressStepsFor(currentClient?.client_type, currentClient?.tracking_flow);

  // "Buyers/Sellers met with" — the counterpart names from every CONFIRMED,
  // not-in-the-future Client meeting (see logSharedClientEvent/openCounterpartPicker
  // in the Timeline section above), filling the empty space below the
  // stepper. A seller's clients met with buyers, so its label/list names
  // buyers, and vice versa — each name deep-links straight into that
  // counterpart's own Timeline (see wireProgressMetWith below).
  const metWithLabel = currentClient?.client_type === "seller" ? "Buyers met with" : "Sellers met with";
  const metWithEvents = events.filter(
    (e) => e.event_type === "client_meeting" && e.confirmed && !isFutureDate(e.event_date) && e.details?.counterpart_name && e.details?.counterpart_client_id
  );
  const metWithListHTML = metWithEvents.length
    ? metWithEvents
        .map(
          (e) => `
        <button type="button" class="progress-met-with-chip" data-client-id="${e.details.counterpart_client_id}">
          ${escapeHtml(e.details.counterpart_name)}
        </button>`
        )
        .join("")
    : `<div class="empty-state">None yet.</div>`;

  return `
    <div class="progress-stepper" id="progressStepper">
      ${steps.map((s) => {
        const done = doneTypes.has(s.type);
        return `
          <div class="progress-step ${done ? "done" : ""}">
            <div class="progress-step-dot">${done ? CHECK_SVG : ""}</div>
            <div class="progress-step-label">${escapeHtml(s.label)}</div>
          </div>`;
      }).join("")}
    </div>
    <div class="progress-met-with">
      <h3 class="progress-met-with-title">${escapeHtml(metWithLabel)}</h3>
      <div class="progress-met-with-list">${metWithListHTML}</div>
    </div>
  `;
}

// Deep-links a "Buyers/Sellers met with" chip straight into that counterpart
// client's own Timeline tab (fetched directly, same as the ?client= deep-link
// support near the end of this file, since the counterpart may belong to a
// different account or be the opposite buyer/seller side).
function wireProgressMetWith() {
  document.querySelectorAll(".progress-met-with-chip[data-client-id]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const { data } = await supabase.from("clients").select("*").eq("id", btn.dataset.clientId).maybeSingle();
      if (data) await openDetailModal(data, "timeline");
    });
  });
}

// Replaces the old single full-height rail with short connector segments
// drawn only BETWEEN each pair of adjacent dots (nothing above the first dot
// or below the last one). Positions are measured from the real rendered
// layout (getBoundingClientRect) rather than assumed from CSS math, since
// .progress-step-dot is an absolutely-positioned flex child whose exact
// vertical center depends on flexbox's own alignment math — measuring is far
// more robust than trying to replicate that math here. Called once right
// after the Progress tab's HTML is inserted into the DOM (see
// renderModalBody), inside requestAnimationFrame so layout has settled.
function positionProgressConnectors() {
  const stepper = document.getElementById("progressStepper");
  if (!stepper) return;
  requestAnimationFrame(() => {
    stepper.querySelectorAll(".progress-connector").forEach((el) => el.remove());
    const stepperRect = stepper.getBoundingClientRect();
    const dots = Array.from(stepper.querySelectorAll(".progress-step-dot"));
    for (let i = 0; i < dots.length - 1; i++) {
      const a = dots[i].getBoundingClientRect();
      const b = dots[i + 1].getBoundingClientRect();
      const top = a.bottom - stepperRect.top;
      const height = b.top - a.bottom;
      if (height <= 0) continue;
      const connector = document.createElement("div");
      connector.className = "progress-connector";
      connector.style.top = `${top}px`;
      connector.style.height = `${height}px`;
      connector.style.left = `${a.left - stepperRect.left + a.width / 2}px`;
      stepper.appendChild(connector);
    }
  });
}

// ---------------------------------------------------------------------------
// Timeline tab — vertical event feed + a "+" FAB that logs one of the same 7
// milestones (or opens the shared Schedule Intro Call form for "Intro call"
// specifically, same as the Dials page's flow).
// ---------------------------------------------------------------------------
function timelineEventDateStr(e) {
  const d = new Date(e.event_date);
  const dateStr = d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  // Once a time is chosen, event_date IS the real UTC instant for it (see
  // openEventDetailsModal/js/eventTime.js), so toLocaleTimeString here
  // already shows it correctly converted to whichever device is viewing it
  // — no separate details.time read needed. A bare date with no time shows
  // "No set time" instead of silently implying midnight/noon.
  // The auto-inserted "Client created" row is the exception: its event_date is
  // the exact moment the client was created (see create_client_created_event),
  // so it always shows that real time instead of "No set time".
  if (!e.details?.time && e.event_type !== "created") return e.details?.time_pending ? `${dateStr}, time to be set` : `${dateStr}, No set time`;
  const timeStr = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return `${dateStr}, ${timeStr}`;
}

// What shows on the Timeline row's 2nd line — normally just the type label,
// but a Client meeting names its counterpart (see openCounterpartPicker /
// logSharedClientEvent), a Task shows its own description instead of the
// generic "Task" label, and on a buyer client's Timeline every other shared
// milestone (client_approval, loi, due_diligence, close — see
// SHARED_EVENT_TYPES) names the seller it's attached to, since a buyer can
// have several sellers moving through the same stage at once and the plain
// label alone doesn't say which one this row is about.
function eventTypeDisplay(e) {
  const label = eventLabelFor(e.event_type, currentClient);
  if (e.event_type === "client_meeting" && e.details?.counterpart_name) {
    return `Client meeting with ${e.details.counterpart_name}`;
  }
  if (
    currentClient?.client_type === "buyer" &&
    SHARED_EVENT_TYPES.has(e.event_type) &&
    e.details?.counterpart_name
  ) {
    return `${label}: ${e.details.counterpart_name}`;
  }
  if (e.event_type === "task" && e.details?.task_description) {
    return e.details.task_description;
  }
  return label;
}

// True if the event's calendar date (in the viewer's local timezone) is
// later than today — a future-dated Timeline entry that hasn't happened yet.
// Compared by calendar day, not exact timestamp, since event_date may be
// stamped at noon (manually-chosen dates, see openEventDateModal) or at the
// exact moment of scheduling (Intro call via Calendly) — either way, "today"
// should never count as future.
function isFutureDate(dateStr) {
  const d = new Date(dateStr);
  d.setHours(0, 0, 0, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return d.getTime() > today.getTime();
}

// The actual instant to sort an event by. Now just event_date's own value —
// once a time is chosen it's baked directly into event_date as a real UTC
// instant (see openEventDetailsModal/js/eventTime.js), so same-day events
// already sort by their real chosen time with no extra folding-in needed. A
// bare date with no time still sorts by its noon-anchored placeholder,
// unchanged from before.
// Two events with no time chosen on the same calendar date noon-anchor to
// the exact same event_date instant (see openEventDetailsModal/
// js/eventTime.js), so a plain event_date comparison alone leaves them
// tied — whichever was logged first is treated as having happened earlier
// in the day, so this breaks the tie by created_at. A timed event's
// event_date is already a real, distinct instant (see the timezone
// migration), so this tiebreak only ever actually applies between two
// no-time events.
function compareEventOrder(a, b) {
  const diff = new Date(a.event_date).getTime() - new Date(b.event_date).getTime();
  if (diff !== 0) return diff;
  return new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
}

// event_type strings that only ever mean "contract advancement" on EITHER
// side (never appear in meetingSubtypesFor's lists) — used as a fallback for
// events logged before details.category existed (see logClientEvent/
// logSharedClientEvent). client_approval/client_meeting/loi/due_diligence/
// close are ambiguous without a stored category (meeting on one side's list,
// contract advancement on the other's — see meetingSubtypesFor/
// contractSubtypesFor), so legacy rows of those types default to "meeting"
// below rather than risk hiding an already-written report.
const ADVANCEMENT_ONLY_TYPES = new Set(["nda_financials", "contract_signed", "secured_financing", "bid_accepted"]);
function eventCategory(e) {
  if (e.details?.category) return e.details.category;
  if (ADVANCEMENT_ONLY_TYPES.has(e.event_type)) return "contract_advancement";
  return "meeting";
}
// Reports are only meaningful for meetings that actually happened — a
// contract advancement (or task) is either done or it isn't, nothing to
// write up — so only "meeting"-category events get the write-a-report step
// and the resulting triangle/report box on the Timeline (see
// wireTimelineTab's confirm-button handler and buildTimelineHTML below).
function eventIsMeeting(e) {
  return eventCategory(e) !== "contract_advancement" && e.event_type !== "task" && eventCategory(e) !== "task";
}

function buildTimelineHTML(events) {
  // Newest first — most recent milestone at the top of the feed. Since
  // future-dated events sort above today/past ones, they end up clustered
  // together at the top, letting the divider below sit at a single clean
  // boundary rather than needing to be threaded between scattered items.
  const sorted = [...events].sort((a, b) => compareEventOrder(b, a));
  const futureFlags = sorted.map((e) => isFutureDate(e.event_date));
  const hasFuture = futureFlags.some(Boolean);
  const hasPastOrToday = futureFlags.some((f) => !f);
  // Only meaningful (and only rendered) when both groups exist — see the
  // "only visible when future events exist" requirement. futureFlags is
  // guaranteed future-then-non-future in order (both blocks are internally
  // sorted by date), so the last `true` is exactly the boundary.
  const lastFutureIndex = hasFuture && hasPastOrToday ? futureFlags.lastIndexOf(true) : -1;

  const itemsHTML = sorted
    .map((e, i) => {
      const future = futureFlags[i];
      const isCreated = e.event_type === "created";

      // "Client created" is auto-inserted and gets no controls at all — every
      // other event type was added manually via "+". Of those, all get the
      // edit (pencil) button — which itself now hosts the Delete option, see
      // openEditEventModal — and only today-or-past ones additionally get the
      // confirm-happened circle (future events haven't happened yet, so
      // there's nothing to confirm — see isFutureDate above).
      let actionsHTML = "";
      let triangleHTML = "";
      let reportBoxHTML = "";
      if (!isCreated) {
        const editBtn = `<button type="button" class="timeline-edit-btn" data-event-id="${e.id}" title="Edit event">&#9998;</button>`;
        const confirmBtn = future
          ? ""
          : `${!e.confirmed ? `<span class="tl-confirm-label">Did it happen?</span>` : ""}<button type="button" class="timeline-confirm-btn ${e.confirmed ? "confirmed" : ""}" data-event-id="${e.id}" data-confirmed="${e.confirmed ? "1" : "0"}" title="${e.confirmed ? "Mark as not happened" : "Mark as happened"}" aria-label="${e.confirmed ? "Mark as not happened" : "Mark as happened"}">${e.confirmed ? CHECK_SVG : ""}</button>`;
        actionsHTML = `<div class="timeline-box-actions">${editBtn}${confirmBtn}</div>`;

        // Triangle toggle + connected report box — only exist at all once the
        // event has been checked off (there's no report to show otherwise).
        // Both start collapsed/hidden on every fresh render (see
        // wireTimelineTab, which handles the expand/collapse purely in the
        // DOM afterward, no re-render needed).
        if (e.confirmed && eventIsMeeting(e) && (e.details?.report || e.event_type !== "intro_call")) {
          triangleHTML = `<button type="button" class="timeline-triangle-btn" data-event-id="${e.id}" title="Show report">${TRIANGLE_SVG}</button>`;
          reportBoxHTML = `<div class="timeline-report-box hidden" data-report-for="${e.id}">${escapeHtml(e.details?.report || "(No report written)")}</div>`;
        }
      }

      const beforeDivider = i === lastFutureIndex;
      const itemHTML = `
          <div class="timeline-item${beforeDivider ? " tl-before-divider" : ""}">
            <div class="timeline-dot"></div>
            <div class="timeline-line"></div>
            <div class="timeline-box">
              <div>
                <div class="tl-date">${escapeHtml(timelineEventDateStr(e))}</div>
                <div class="tl-title-row"><span class="tl-type">${escapeHtml(eventTypeDisplay(e))}</span>${triangleHTML}</div>
              </div>
              ${actionsHTML}
            </div>
            ${reportBoxHTML}
          </div>`;
      return beforeDivider ? itemHTML + `<div class="timeline-future-divider"></div>` : itemHTML;
    })
    .join("");

  const listHTML = eventsLoadError
    ? `<div class="empty-state" role="alert"><p>Couldn't load the timeline. Nothing is lost.</p><button type="button" class="btn secondary" id="timelineRetryBtn">Retry</button></div>`
    : sorted.length ? `<div class="timeline-list">${itemsHTML}</div>` : `<div class="empty-state">No events yet.</div>`;

  return `
    ${listHTML}
    <button type="button" class="timeline-add-btn" id="timelineAddBtn" title="Add event">+</button>
    <div class="timeline-add-menu hidden" id="timelineAddMenu">
      ${TIMELINE_CATEGORIES.filter((c) => isAdmin || isTeamLead || c.value !== "contract_advancement")
        .map((c) => `<button type="button" data-category="${c.value}">${escapeHtml(c.label)}</button>`)
        .join("")}
    </div>
  `;
}

function wireTimelineTab() {
  const addBtn = document.getElementById("timelineAddBtn");
  const addMenu = document.getElementById("timelineAddMenu");
  if (!addBtn) return;
  addBtn.setAttribute("aria-label", "Add event");
  document.getElementById("timelineRetryBtn")?.addEventListener("click", async () => { await loadClientEvents(); renderModalBody(); });

  // Closing on an outside click used to be wired with a single one-time
  // document listener registered whenever this function ran (i.e. once per
  // Timeline-tab render) — but that meant the very next click ANYWHERE
  // (scrolling the list, tapping a delete button, etc.), not necessarily
  // opening the menu at all, would silently consume it. After that, no
  // outside-click listener was left registered, so a later "+" open could
  // never be dismissed by clicking away. Fixed by adding/removing the
  // listener exactly when the menu opens/closes instead.
  const closeMenu = () => {
    addMenu.classList.add("hidden");
    document.removeEventListener("click", onOutsideClick);
  };
  const onOutsideClick = (e) => {
    if (addMenu.contains(e.target) || addBtn.contains(e.target)) return;
    closeMenu();
  };
  addBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const opening = addMenu.classList.contains("hidden");
    if (opening) {
      addMenu.classList.remove("hidden");
      document.addEventListener("click", onOutsideClick);
    } else {
      closeMenu();
    }
  });
  addMenu.querySelectorAll("button[data-category]").forEach((btn) => {
    btn.addEventListener("click", () => {
      closeMenu();
      openTimelineAddFlow(btn.dataset.category);
    });
  });

  document.querySelectorAll(".timeline-edit-btn[data-event-id]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openEditEventModal(btn.dataset.eventId);
    });
  });
  // Confirm circle: unconfirmed -> confirmed always goes through the "write a
  // report" popup (prefilled with any report saved from a previous
  // confirm/uncheck cycle, so it can be edited rather than re-typed from
  // scratch — see openEventReportModal). Confirmed -> unconfirmed is a direct
  // toggle with no popup; that's what hides the triangle/report box again
  // (buildTimelineHTML only renders them at all when e.confirmed is true).
  document.querySelectorAll(".timeline-confirm-btn[data-event-id]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const eventId = btn.dataset.eventId;
      if (btn.dataset.confirmed === "1") {
        toggleClientEventConfirmed(eventId, false);
      } else {
        const existing = currentClientEvents.find((ev) => ev.id === eventId);
        // Only meeting-category events (see eventIsMeeting) ask for a
        // report — a contract advancement or task just confirms directly,
        // nothing to write up.
        if (existing && eventIsMeeting(existing)) {
          openEventReportModal(existing?.details?.report || "", (reportText) => confirmEventWithReport(eventId, reportText));
        } else {
          confirmEventWithReport(eventId, null);
        }
      }
    });
  });
  // Triangle expand/collapse — purely a DOM toggle, no data reload, so the
  // confirmed report a user is mid-reading isn't disturbed by anything else
  // happening on the page.
  document.querySelectorAll(".timeline-triangle-btn[data-event-id]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const box = document.querySelector(`.timeline-report-box[data-report-for="${btn.dataset.eventId}"]`);
      btn.classList.toggle("expanded");
      if (box) box.classList.toggle("hidden");
    });
  });
}

// ---------------------------------------------------------------------------
// Timeline "+" flow — after picking a top-level category (Meeting/Contract
// advancement/Task) this shows the date/time/sub-type details popup (options
// depend on the client's own side — see meetingSubtypesFor/contractSubtypesFor),
// then branches by sub-type: Intro call keeps the existing Calendly hand-off;
// any SHARED_EVENT_TYPES sub-type (client_approval, client_meeting, loi,
// due_diligence, close — same 5 names on both sides' lists) additionally
// requires picking a counterpart client before it's logged (on BOTH sides —
// see logSharedClientEvent); every other combination just logs the one
// client_events row directly.
// ---------------------------------------------------------------------------
function openTimelineAddFlow(category) {
  openEventDetailsModal(category, currentClient.client_type, currentClient.tracking_flow, ({ eventDate, time, timezone, subtype, taskDescription }) => {
    const details = time ? { time, timezone } : null;
    if (category === "task") {
      logClientEvent("task", eventDate, { ...(details || {}), task_description: taskDescription }, category);
    } else if (subtype === "intro_call") {
      openTimelineIntroCall(eventDate, time, timezone);
    } else if (SHARED_EVENT_TYPES.has(subtype)) {
      // category ("meeting" or "contract_advancement") is stashed in
      // details.category on both sides' rows (see logSharedClientEvent) so
      // the report feature can be correctly gated to meetings only even for
      // a shared type like client_approval/close/loi/due_diligence, which
      // is a Meeting subtype on one side's list and a Contract advancement
      // subtype on the other's (see meetingSubtypesFor/contractSubtypesFor)
      // — the event_type string alone can't tell you which one it was
      // logged as.
      openCounterpartPicker((counterpart) => logSharedClientEvent(subtype, eventDate, time, timezone, counterpart, category));
    } else {
      logClientEvent(subtype, eventDate, details, category);
    }
  });
}

// ---------------------------------------------------------------------------
// Timeline "+" details step — date (required), time (optional, 30-min
// increments), plus whichever extra control the category needs: Meeting/
// Contract advancement get a sub-type dropdown, Task gets a required
// description field. Same show/confirm/cancel/cleanup shape as
// openConfirmModal-style helpers elsewhere in the app.
// ---------------------------------------------------------------------------
function openEventDetailsModal(category, clientType, flow, onConfirm) {
  const modal = els.eventDateModal;
  const input = els.eventDateInput;
  const timeWrap = els.eventTimeWrap;
  const timeSelect = els.eventTimeInput;
  const tzWrap = els.eventTimezoneWrap;
  const tzSelect = els.eventTimezoneInput;
  const subtypeWrap = els.eventSubtypeWrap;
  const subtypeSelect = els.eventSubtypeSelect;
  const taskWrap = els.eventTaskWrap;
  const taskInput = els.eventTaskInput;
  const confirmBtn = els.eventDateConfirmBtn;
  const cancelBtn = els.eventDateCancelBtn;

  els.eventDateModalTitle.textContent = category === "task" ? "New task" : "Schedule event";

  const today = new Date();
  today.setMinutes(today.getMinutes() - today.getTimezoneOffset());
  input.value = today.toISOString().slice(0, 10);
  timeSelect.innerHTML = timeOptionsHTML();
  timeSelect.value = "";
  tzSelect.innerHTML = timezoneOptionsHTML(defaultTimezone());
  // Time/timezone only make sense for a Meeting — a Contract advancement or
  // Task either happened or it didn't, no specific time-of-day to log (same
  // reasoning as the report step being meeting-only, see eventIsMeeting).
  const isMeeting = category === "meeting";
  timeWrap.classList.toggle("hidden", !isMeeting);
  tzWrap.classList.toggle("hidden", !isMeeting);

  const showSubtype = category === "meeting" || category === "contract_advancement";
  subtypeWrap.classList.toggle("hidden", !showSubtype);
  const subtypeOptions = category === "meeting" ? meetingSubtypesFor(clientType, flow) : contractSubtypesFor(clientType, flow);
  if (showSubtype) {
    subtypeSelect.innerHTML = subtypeOptions.map((o) => `<option value="${o.value}">${escapeHtml(o.label)}</option>`).join("");
    subtypeSelect.value = subtypeOptions[0].value;
  }
  const isTask = category === "task";
  taskWrap.classList.toggle("hidden", !isTask);
  taskInput.value = "";

  modal.classList.remove("hidden");

  const cleanup = () => {
    modal.classList.add("hidden");
    confirmBtn.removeEventListener("click", onConfirmClick);
    cancelBtn.removeEventListener("click", onCancelClick);
  };
  const onConfirmClick = () => {
    const val = input.value;
    if (!val) return;
    if (isTask && !taskInput.value.trim()) {
      els.requiredPopupText.textContent = "Please enter a description for the task.";
      els.requiredPopup.classList.remove("hidden");
      return;
    }
    const time = isMeeting ? timeSelect.value || null : null;
    const timezone = time ? tzSelect.value : null;
    const subtype = showSubtype ? subtypeSelect.value : null;
    const taskDescription = isTask ? taskInput.value.trim() : null;
    cleanup();
    // When a time was chosen, event_date becomes the real UTC instant for
    // that wall-clock time in the chosen zone (see js/eventTime.js) — every
    // viewer's own device then shows it correctly converted automatically,
    // with no further timezone math needed downstream (Timeline, Upcoming
    // events, push notifications all just format event_date directly). A
    // bare date with no time keeps the old noon-UTC-relative anchor, so the
    // date can never accidentally roll back a day in a timezone behind UTC.
    const eventDate = time ? zonedTimeToUtcIso(val, time, timezone) : new Date(`${val}T12:00:00`).toISOString();
    onConfirm({ eventDate, time, timezone, subtype, taskDescription });
  };
  const onCancelClick = () => cleanup();
  confirmBtn.addEventListener("click", onConfirmClick);
  cancelBtn.addEventListener("click", onCancelClick);
}

// ---------------------------------------------------------------------------
// "Who's the meeting with?" step — shown for any SHARED_EVENT_TYPES milestone
// (client_approval, client_meeting, loi, due_diligence, close — see
// openTimelineAddFlow), not just Client meeting. Lists every ELIGIBLE
// opposite-side client to log a shared event against — eligibility is
// gated by a different confirmed milestone depending on which direction
// you're picking in, since a seller and a buyer don't share a progress
// list: picking a BUYER counterpart (from a seller client) requires a
// confirmed Contract signed — buyer-only, the clearest "this buyer is
// real" signal; picking a SELLER counterpart (from a buyer client)
// requires a confirmed Client approval instead, since sellers have no
// Contract signed step at all (see SELLER_PROGRESS_STEPS). Scoped the same
// admin/team-lead-pool way as everywhere else in the app (admin = every
// account, team lead/intern = everyone sharing their team_id) — unlike most
// of those pools, this one deliberately includes the team lead's own
// clients even when the acting user is an intern, so an intern can log a
// shared event against a buyer/seller their team lead brought in, not just
// their own. Searchable, requires picking exactly one before Continue is
// enabled.
// ---------------------------------------------------------------------------
function counterpartDisplayName(c) {
  // Always the person's own name, never their company name — even for a
  // seller-side counterpart, which elsewhere in the app is often shown by
  // company name. Whoever's actually attending the meeting should be
  // pickable/identifiable by their own name (counterpartSearchText below
  // still matches on both, so searching a company name still works too).
  return clientDisplayName(c);
}

// Search matches against BOTH the person's name and the company name,
// regardless of which one counterpartDisplayName happens to show for that
// row — a seller is displayed by company name when it has one, but someone
// typing the actual contact's name (e.g. "Curtis Pittman") expects that to
// find "Pitts Oilfield Products & Services, LLC" too. Previously the search
// filter matched only against counterpartDisplayName's return value, so
// typing a seller's real name never matched anything when that seller also
// had a company name on file — this fixes that.
function counterpartSearchText(c) {
  return [clientDisplayName(c), c.company_name].filter(Boolean).join(" ").toLowerCase();
}

async function openCounterpartPicker(onSelect) {
  const isSeller = currentClient.client_type !== "buyer";
  const counterpartType = isSeller ? "buyer" : "seller";
  const gateEventType = counterpartType === "buyer" ? "contract_signed" : "client_approval";

  // get_eligible_counterparts() is a SECURITY DEFINER RPC (see
  // supabase/schema.sql) rather than a plain query against `clients` — the
  // regular clients_select_own RLS policy only lets an intern see clients
  // they created themselves, not a teammate's or their own team lead's,
  // which is correct everywhere else but too narrow for this picker. The
  // RPC does its own admin/team-scoped visibility check server-side instead.
  const { data, error } = await supabase.rpc("get_eligible_counterparts", {
    p_client_type: counterpartType,
    p_gate_event_type: gateEventType,
  });
  let options = error ? [] : data || [];

  const modal = els.counterpartModal;
  const searchInput = els.counterpartSearchInput;
  const listEl = els.counterpartList;
  const confirmBtn = els.counterpartConfirmBtn;
  const cancelBtn = els.counterpartCancelBtn;

  let selectedId = null;

  function render() {
    const q = searchInput.value.trim().toLowerCase();
    const filtered = options.filter((c) => counterpartSearchText(c).includes(q));
    listEl.innerHTML = filtered.length
      ? filtered
          .map(
            (c) => `
        <button type="button" class="accounts-visible-row ${c.id === selectedId ? "selected" : ""}" data-id="${c.id}">
          ${escapeHtml(counterpartDisplayName(c))}
        </button>`
          )
          .join("")
      : `<div class="accounts-visible-empty">No matches.</div>`;
    listEl.querySelectorAll("[data-id]").forEach((row) => {
      row.addEventListener("click", () => {
        selectedId = row.dataset.id;
        confirmBtn.disabled = false;
        render();
      });
    });
  }

  searchInput.value = "";
  selectedId = null;
  confirmBtn.disabled = true;
  render();
  modal.classList.remove("hidden");

  const cleanup = () => {
    modal.classList.add("hidden");
    searchInput.removeEventListener("input", onSearchInput);
    confirmBtn.removeEventListener("click", onConfirmClick);
    cancelBtn.removeEventListener("click", onCancelClick);
  };
  const onSearchInput = () => render();
  const onConfirmClick = () => {
    const chosen = options.find((c) => c.id === selectedId);
    cleanup();
    if (chosen) onSelect(chosen);
  };
  const onCancelClick = () => cleanup();
  searchInput.addEventListener("input", onSearchInput);
  confirmBtn.addEventListener("click", onConfirmClick);
  cancelBtn.addEventListener("click", onCancelClick);
}

// ---------------------------------------------------------------------------
// "Person responsible" click-to-transfer — only wired in edit mode (see
// renderModalBody), since a brand-new client being created has no id yet to
// transfer. Lists team leads and admins only (transfer_client_ownership()
// enforces the same target restriction server-side); the current owner is
// excluded from the list, same as dial-tab transfer excludes the tab's
// current owner from its own target list.
// ---------------------------------------------------------------------------
function wireTransferOwnershipClick() {
  const input = document.getElementById("f_intern_name");
  if (!input) return;
  input.addEventListener("click", () => openTransferOwnershipPicker());
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openTransferOwnershipPicker(); } });
}

async function openTransferOwnershipPicker() {
  const { data, error: loadError } = await supabase
    .from("profiles")
    .select("id, full_name, role, team_id")
    .in("role", ["team_lead", "admin"])
    .neq("id", currentClient.created_by)
    .order("full_name", { ascending: true });
  // same rule as transfer_client_ownership(): an admin, or a team lead on your own team (an admin can hand it to anyone)
  const myTeams = new Set(teamIdsOf(profile));
  const options = loadError ? [] : (data || []).filter((p) => isAdmin || p.role === "admin" || (p.team_id && myTeams.has(p.team_id)));

  const modal = els.transferOwnershipModal;
  const searchInput = els.transferOwnershipSearchInput;
  const listEl = els.transferOwnershipList;
  const errEl = els.transferOwnershipError;
  const confirmBtn = els.transferOwnershipConfirmBtn;
  const cancelBtn = els.transferOwnershipCancelBtn;

  let selectedId = null;

  function render() {
    const q = searchInput.value.trim().toLowerCase();
    const filtered = options.filter((p) => (p.full_name || "").toLowerCase().includes(q));
    listEl.innerHTML = filtered.length
      ? filtered
          .map(
            (p) => `
        <button type="button" class="accounts-visible-row ${p.id === selectedId ? "selected" : ""}" data-id="${p.id}">
          ${escapeHtml(p.full_name)}
        </button>`
          )
          .join("")
      : `<div class="accounts-visible-empty">No matches.</div>`;
    listEl.querySelectorAll("[data-id]").forEach((row) => {
      row.addEventListener("click", () => {
        selectedId = row.dataset.id;
        confirmBtn.disabled = false;
        render();
      });
    });
  }

  searchInput.value = "";
  selectedId = null;
  confirmBtn.disabled = true;
  errEl.classList.add("hidden");
  render();
  modal.classList.remove("hidden");

  const cleanup = () => {
    modal.classList.add("hidden");
    searchInput.removeEventListener("input", onSearchInput);
    confirmBtn.removeEventListener("click", onConfirmClick);
    cancelBtn.removeEventListener("click", onCancelClick);
  };
  const onSearchInput = () => render();
  const onConfirmClick = async () => {
    if (!selectedId) return;
    confirmBtn.disabled = true;
    const { error } = await supabase.rpc("transfer_client_ownership", {
      p_client_id: currentClient.id,
      p_new_owner: selectedId,
    });
    if (error) {
      errEl.textContent = error.message || String(error);
      errEl.classList.remove("hidden");
      confirmBtn.disabled = false;
      return;
    }
    cleanup();
    // The client just left this account's ownership (unless is_admin() kept
    // it visible) — closing the modal and reloading the list is simplest,
    // same as how a transferred dial tab disappears from the transferring
    // account's own Dials page right after (see completeTransfer in
    // js/dials.js).
    closeModal();
    await loadClients();
  };
  const onCancelClick = () => cleanup();
  searchInput.addEventListener("input", onSearchInput);
  confirmBtn.addEventListener("click", onConfirmClick);
  cancelBtn.addEventListener("click", onCancelClick);
}

// ---------------------------------------------------------------------------
// "Intended buyer" click-to-pick — only wired in edit mode, seller clients
// only (see personalAndContactSectionsHTML in js/clientForm.js). Unlike
// Person responsible above, this is a REGULAR form field, not an immediate
// action: picking a buyer here only updates the hidden #f_intended_buyer_id
// input and its readonly display sibling locally — the actual
// clients.intended_buyer_id write happens through the normal Save button
// alongside every other field (see collectFormData in js/clientForm.js),
// so Cancel correctly discards a pick same as it would any other edit.
// ---------------------------------------------------------------------------
function wireIntendedBuyerClick() {
  const input = document.getElementById("f_intended_buyer_display");
  if (!input) return; // not rendered at all for buyer clients
  input.addEventListener("click", () => openIntendedBuyerPicker());
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openIntendedBuyerPicker(); } });
}

// Same team-scoped-owned + confirmed-Contract-signed pool as
// loadContractSignedBuyers() in js/dials.js (reimplemented here rather than
// imported — this file and dials.js don't share helpers across modules,
// same as CONTACT_STATUS_LABELS being kept separate in js/reports.js).
async function loadIntendedBuyerOptions() {
  let ownerIds = null;
  if (!isAdmin) {
    if (teamIdsOf(profile).length) {
      const { data: teamProfiles } = await supabase.from("profiles").select("id").in("team_id", teamIdsOf(profile)).or(`role.in.(intern,independent_lead),id.eq.${profile.id}`);
      ownerIds = (teamProfiles || []).map((p) => p.id);
    } else {
      ownerIds = [profile.id];
    }
  }
  let query = supabase.from("clients").select("id, full_name").eq("client_type", "buyer").order("full_name", { ascending: true });
  if (ownerIds) query = query.in("created_by", ownerIds);
  const { data: buyers, error } = await query;
  if (error || !buyers?.length) return [];
  const { data: events } = await supabase
    .from("client_events")
    .select("client_id")
    .eq("event_type", "contract_signed")
    .eq("confirmed", true)
    .in(
      "client_id",
      buyers.map((b) => b.id)
    );
  const signedIds = new Set((events || []).map((e) => e.client_id));
  return buyers.filter((b) => signedIds.has(b.id));
}

async function openIntendedBuyerPicker() {
  const options = [{ id: "", full_name: "None" }, ...(await loadIntendedBuyerOptions())];

  const modal = els.intendedBuyerModal;
  const searchInput = els.intendedBuyerSearchInput;
  const listEl = els.intendedBuyerList;
  const confirmBtn = els.intendedBuyerConfirmBtn;
  const cancelBtn = els.intendedBuyerCancelBtn;

  const displayInput = document.getElementById("f_intended_buyer_display");
  const idInput = document.getElementById("f_intended_buyer_id");
  let selectedId = idInput.value || "";

  function render() {
    const q = searchInput.value.trim().toLowerCase();
    const filtered = options.filter((b) => b.full_name.toLowerCase().includes(q));
    listEl.innerHTML = filtered.length
      ? filtered
          .map(
            (b) => `
        <button type="button" class="accounts-visible-row ${b.id === selectedId ? "selected" : ""}" data-id="${b.id}">
          ${escapeHtml(b.full_name)}
        </button>`
          )
          .join("")
      : `<div class="accounts-visible-empty">No matches.</div>`;
    listEl.querySelectorAll("[data-id]").forEach((row) => {
      row.addEventListener("click", () => {
        selectedId = row.dataset.id;
        render();
      });
    });
  }

  searchInput.value = "";
  render();
  modal.classList.remove("hidden");

  const cleanup = () => {
    modal.classList.add("hidden");
    searchInput.removeEventListener("input", onSearchInput);
    confirmBtn.removeEventListener("click", onConfirmClick);
    cancelBtn.removeEventListener("click", onCancelClick);
  };
  const onSearchInput = () => render();
  const onConfirmClick = () => {
    const chosen = options.find((b) => b.id === selectedId);
    idInput.value = selectedId;
    displayInput.value = chosen ? chosen.full_name : "None";
    cleanup();
  };
  const onCancelClick = () => cleanup();
  searchInput.addEventListener("input", onSearchInput);
  confirmBtn.addEventListener("click", onConfirmClick);
  cancelBtn.addEventListener("click", onCancelClick);
}

// ---------------------------------------------------------------------------
// Referrals tab (brokers only) — one colored box per buyer attached to this
// broker (clients.broker_id), showing the buyer's name and their current
// status the way it reads on the Buyers side ("In cahoots", etc.). Tapping a
// box opens that buyer's own profile. The "+" in the bottom-left corner adds
// a buyer: either connect one that already exists in the app, or create a
// brand-new one already attached to this broker.
// ---------------------------------------------------------------------------
function buildReferralsHTML(referrals) {
  const boxes = referrals.length
    ? referrals
        .map((b) => {
          const info = clientStatusInfo(b.pipeline_status);
          const loc = clientLocation(b);
          return `
      <button type="button" class="referral-box" data-client-id="${b.id}" style="background:${info.bg}; border-color:${info.border};">
        <span class="referral-box-main">
          <span class="referral-box-name">${escapeHtml(clientDisplayName(b))}</span>
          ${loc === "—" ? "" : `<span class="referral-box-sub">${escapeHtml(loc)}</span>`}
        </span>
        <span class="referral-box-status">${escapeHtml(statusLabel(info, "buyer"))}</span>
      </button>`;
        })
        .join("")
    : `<div class="empty-state">No buyers attached to this broker yet.</div>`;
  return `
    <div class="referral-list">${boxes}</div>
    <button type="button" class="referral-add-btn" id="referralAddBtn" title="Add buyer">+</button>
  `;
}

function wireReferralsTab() {
  els.clientModalBody.querySelectorAll(".referral-box[data-client-id]").forEach((box) => {
    box.addEventListener("click", () => {
      const buyer = currentReferrals.find((b) => b.id === box.dataset.clientId);
      if (buyer) openDetailModal(buyer, "profile");
    });
  });
  document.getElementById("referralAddBtn").addEventListener("click", showAddBuyerChoice);
}

let addBuyerModalEl = null;
function ensureAddBuyerModal() {
  if (addBuyerModalEl) return addBuyerModalEl;
  addBuyerModalEl = document.createElement("div");
  addBuyerModalEl.className = "modal-backdrop hidden";
  addBuyerModalEl.id = "addBuyerModal";
  addBuyerModalEl.style.zIndex = "200"; // above the full-screen client view
  addBuyerModalEl.innerHTML = `
    <div class="modal">
      <h2 id="addBuyerTitle">Add buyer</h2>
      <div id="addBuyerBody"></div>
      <div class="form-actions"><button type="button" class="btn secondary" id="addBuyerCancel">Cancel</button></div>
    </div>`;
  document.body.appendChild(addBuyerModalEl);
  addBuyerModalEl.addEventListener("click", (e) => {
    if (e.target === addBuyerModalEl) closeAddBuyerModal();
  });
  addBuyerModalEl.querySelector("#addBuyerCancel").addEventListener("click", closeAddBuyerModal);
  return addBuyerModalEl;
}
function closeAddBuyerModal() {
  if (addBuyerModalEl) addBuyerModalEl.classList.add("hidden");
}

function showAddBuyerChoice() {
  const modal = ensureAddBuyerModal();
  modal.querySelector("#addBuyerTitle").textContent = "Add buyer";
  const body = modal.querySelector("#addBuyerBody");
  body.innerHTML = `
    <div class="advanced-settings-list">
      <button type="button" class="advanced-settings-row" id="addBuyerExistingBtn"><span class="advanced-settings-row-label">Connect an existing buyer</span></button>
      <button type="button" class="advanced-settings-row" id="addBuyerNewBtn"><span class="advanced-settings-row-label">Create a new buyer</span></button>
    </div>`;
  body.querySelector("#addBuyerExistingBtn").addEventListener("click", showConnectBuyerPicker);
  body.querySelector("#addBuyerNewBtn").addEventListener("click", () => {
    closeAddBuyerModal();
    startCreateBuyerForBroker();
  });
  modal.classList.remove("hidden");
}

async function showConnectBuyerPicker() {
  const modal = ensureAddBuyerModal();
  modal.querySelector("#addBuyerTitle").textContent = "Connect an existing buyer";
  const body = modal.querySelector("#addBuyerBody");
  body.innerHTML = `<div class="empty-state">Loading…</div>`;
  const [{ data: buyers, error }] = await Promise.all([
    supabase.from("clients").select("id, full_name, city, state, broker_id").eq("client_type", "buyer").order("full_name", { ascending: true }),
    loadBrokerChoices(),
  ]);
  if (error) {
    body.innerHTML = `<div class="error-msg">${escapeHtml(error.message)}</div>`;
    return;
  }
  const brokerName = new Map(brokerChoices.map((b) => [b.id, b.full_name]));
  const options = (buyers || []).filter((b) => b.broker_id !== currentClient.id);
  body.innerHTML = `
    <div id="connectBuyerError" class="error-msg hidden"></div>
    <input type="search" id="connectBuyerSearch" placeholder="Search buyers..." />
    <p class="help-text">Each buyer can only be attached to one broker — connecting one that already has a broker moves it here.</p>
    <div id="connectBuyerList" style="max-height:50vh; overflow-y:auto;"></div>`;
  const listEl = body.querySelector("#connectBuyerList");
  const render = () => {
    const q = body.querySelector("#connectBuyerSearch").value.trim().toLowerCase();
    const shown = options.filter((b) => !q || (b.full_name || "").toLowerCase().includes(q));
    listEl.innerHTML = shown.length
      ? shown
          .map((b) => {
            const loc = [b.city, b.state].filter(Boolean).join(", ");
            const withBroker = b.broker_id ? `Currently with ${brokerName.get(b.broker_id) || "another broker"}` : "";
            return `<button type="button" class="advanced-settings-row" data-buyer-id="${b.id}" style="flex-direction:column; align-items:flex-start;">
              <span class="advanced-settings-row-label">${escapeHtml(b.full_name || "—")}</span>
              <span class="help-text" style="margin:0;">${escapeHtml([loc, withBroker].filter(Boolean).join(" · "))}</span>
            </button>`;
          })
          .join("")
      : `<div class="empty-state">No buyers to connect.</div>`;
    listEl.querySelectorAll("[data-buyer-id]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const { error: updErr } = await supabase.from("clients").update({ broker_id: currentClient.id }).eq("id", btn.dataset.buyerId);
        if (updErr) {
          const errEl = body.querySelector("#connectBuyerError");
          errEl.textContent = updErr.message;
          errEl.classList.remove("hidden");
          return;
        }
        closeAddBuyerModal();
        await loadReferrals();
        renderModalBody();
      });
    });
  };
  body.querySelector("#connectBuyerSearch").addEventListener("input", render);
  render();
}

async function loadClientEvents() {
  if (!currentClient) {
    currentClientEvents = [];
    return;
  }
  const { data, error } = await supabase.from("client_events").select("*").eq("client_id", currentClient.id).order("event_date", { ascending: true });
  // a failed load is an error to show (with Retry), never an empty timeline
  eventsLoadError = error || null;
  currentClientEvents = error ? [] : data || [];
}
let eventsLoadError = null;

async function logClientEvent(eventType, eventDate, details = null, category = null) {
  const payload = { client_id: currentClient.id, event_type: eventType, created_by: profile.id };
  if (eventDate) payload.event_date = eventDate;
  const mergedDetails = category ? { ...(details || {}), category } : details;
  if (mergedDetails) payload.details = mergedDetails;
  const { error } = await supabase.from("client_events").insert(payload);
  if (error) return showError(document.getElementById("clientModalError"), error);
  await loadClientEvents();
  renderModalBody();
}

// Any SHARED_EVENT_TYPES milestone (client_approval, client_meeting, loi,
// due_diligence, close) is mirrored onto a SECOND client's Timeline too (the
// counterpart picked in openCounterpartPicker) — it appears checked under
// Progress for both once each side confirms its own copy, per spec. A plain
// insert can't do the counterpart's half when that client belongs to a
// different account (client_events_insert_own is still strictly
// own-client-only, same as everywhere else in this file — see
// supabase/schema.sql), so this calls the log_shared_client_event()
// security-definer function instead, which checks the caller actually owns
// `currentClient` and then inserts both sides.
async function logSharedClientEvent(eventType, eventDate, time, timezone, counterpart, category = null) {
  const { error } = await supabase.rpc("log_shared_client_event", {
    p_client_id: currentClient.id,
    p_counterpart_client_id: counterpart.id,
    p_event_type: eventType,
    p_event_date: eventDate,
    p_time: time || null,
    p_timezone: timezone || null,
    p_created_by: profile.id,
    p_category: category,
  });
  if (error) return showError(document.getElementById("clientModalError"), error);
  await loadClientEvents();
  renderModalBody();
}

// Uses the delete_client_event() security-definer RPC (rather than a plain
// table delete) so that if this event is one half of a shared buyer/seller
// milestone (has a paired_event_id), its counterpart row on the OTHER
// client's timeline is deleted too — see this file's top-of-session comment
// on shared events being conceptually ONE event, not two independent copies.
async function deleteClientEvent(eventId) {
  const { error } = await supabase.rpc("delete_client_event", { p_event_id: eventId });
  if (error) return showError(document.getElementById("clientModalError"), error);
  await loadClientEvents();
  await loadClientProgressStages(); // see toggleClientEventConfirmed's comment above
  renderModalBody();
}

// Toggles the "confirm this happened" circle — only ever called for
// today-or-past events (future ones never render the control at all, see
// buildTimelineHTML). This is what the Progress tab's checkmarks are
// actually keyed off of (see buildProgressHTML's doneTypes) — merely logging
// an event via Timeline's "+" menu is NOT enough on its own to check a
// Progress dot; it also has to be confirmed here first. Used directly for
// un-confirming (no popup needed); confirming FOR THE FIRST TIME goes through
// confirmEventWithReport instead, since that also needs to save the report
// text written in openEventReportModal.
async function toggleClientEventConfirmed(eventId, newValue) {
  const { error } = await supabase.rpc("set_client_event_confirmed", { p_event_id: eventId, p_confirmed: newValue });
  if (error) return showError(document.getElementById("clientModalError"), error);
  await loadClientEvents();
  // Un/confirming a PROGRESS_STEPS event can change this client's Progress
  // filter stage (see clientProgressStage) — refresh the map now so the list
  // is already correct once you close back out, rather than only on the
  // next full loadClients().
  await loadClientProgressStages();
  renderModalBody();
}

// ---------------------------------------------------------------------------
// "Write a report" popup — shown when the confirm circle is pressed on an
// unconfirmed event (see wireTimelineTab). `existingReport` prefills it with
// whatever was last saved, so re-confirming after an uncheck lets you edit
// the old report rather than starting over.
// ---------------------------------------------------------------------------
function openEventReportModal(existingReport, onConfirm) {
  const modal = els.eventReportModal;
  const input = els.eventReportInput;
  const confirmBtn = els.eventReportConfirmBtn;
  const cancelBtn = els.eventReportCancelBtn;

  input.value = existingReport || "";
  modal.classList.remove("hidden");

  const cleanup = () => {
    modal.classList.add("hidden");
    confirmBtn.removeEventListener("click", onConfirmClick);
    cancelBtn.removeEventListener("click", onCancelClick);
  };
  const onConfirmClick = () => {
    const text = input.value.trim();
    cleanup();
    onConfirm(text);
  };
  const onCancelClick = () => cleanup();
  confirmBtn.addEventListener("click", onConfirmClick);
  cancelBtn.addEventListener("click", onCancelClick);
}

// Progress steps must be confirmed in order — checked here rather than at
// log time, since scheduling/logging a LATER step ahead of an earlier one is
// still fine (e.g. pre-scheduling a Client meeting before Client approval is
// actually confirmed); it's specifically marking one as having ACTUALLY
// happened out of order that's the problem, and confirming (see
// confirmEventWithReport below) is the one and only place a step transitions
// to "completed" and flips its Progress checkmark. This is what stops a real
// bug found in production from happening again: a client's Client meeting
// had been confirmed with no confirmed Client approval before it (fixed with
// a one-time data backfill — Rex Dodd, 8/2026). Only PROGRESS_STEPS types
// are gated (general_meeting/task aren't part of any progress list, and the
// very first step in a side's list has no prior to check); non-gated types
// and an already-satisfied chain both return null. `currentClientEvents` is
// this client's own confirmed history, so a shared event (client_approval,
// client_meeting, etc.) is checked against THIS side's own progress list —
// exactly matching how Progress checkmarks are already computed per-client.
function firstUnconfirmedPriorStepLabel(eventType) {
  const steps = progressStepsFor(currentClient.client_type, currentClient.tracking_flow);
  const idx = steps.findIndex((s) => s.type === eventType);
  if (idx <= 0) return null;
  const confirmedTypes = new Set(currentClientEvents.filter((e) => e.confirmed).map((e) => e.event_type));
  for (let i = 0; i < idx; i++) {
    if (!confirmedTypes.has(steps[i].type)) return steps[i].label;
  }
  return null;
}

// Marks an event confirmed AND saves its report text in one update — the
// report lives in the existing `details` jsonb column (details.report) right
// alongside details.time/etc, so the other keys already on the event are
// preserved rather than clobbered by a full-column replace.
async function confirmEventWithReport(eventId, reportText) {
  const event = currentClientEvents.find((e) => e.id === eventId);
  const blockedBy = event ? firstUnconfirmedPriorStepLabel(event.event_type) : null;
  if (blockedBy) {
    return showError(document.getElementById("clientModalError"), new Error(`Confirm "${blockedBy}" first — steps must be completed in order.`));
  }
  const { error } = await supabase.rpc("set_client_event_confirmed", {
    p_event_id: eventId,
    p_confirmed: true,
    p_report: reportText ?? null,
  });
  if (error) return showError(document.getElementById("clientModalError"), error);
  await loadClientEvents();
  await loadClientProgressStages(); // see toggleClientEventConfirmed's comment above
  renderModalBody();
}

// ---------------------------------------------------------------------------
// Edit-event popup — replaces the old standalone delete ("x") button. Always
// lets you change the date/time; the report field only appears if the event
// is currently confirmed (nothing to edit otherwise — see the "but only edit
// the report if you've checked the event" requirement). Also hosts Delete.
// ---------------------------------------------------------------------------
function openEditEventModal(eventId) {
  const e = currentClientEvents.find((ev) => ev.id === eventId);
  if (!e) return;

  const modal = els.editEventModal;
  const dateInput = els.editEventDateInput;
  const timeWrap = els.editEventTimeWrap;
  const timeSelect = els.editEventTimeInput;
  const tzWrap = els.editEventTimezoneWrap;
  const tzSelect = els.editEventTimezoneInput;
  const reportWrap = els.editEventReportWrap;
  const reportInput = els.editEventReportInput;
  const saveBtn = els.editEventSaveBtn;
  const deleteBtn = els.editEventDeleteBtn;
  const cancelBtn = els.editEventCancelBtn;

  const isMeeting = eventIsMeeting(e);

  // Prefilled in the zone this event was originally scheduled in (falling
  // back to this device's own zone for an older row with no details.timezone
  // stored yet) rather than the editor's own device zone — so reopening an
  // event for editing shows the date/time the creator actually picked even
  // when the editor is in a different timezone.
  const existingTz = (() => { const z = e.details?.timezone; try { if (z) { new Intl.DateTimeFormat("en-US", { timeZone: z }); return z; } } catch { /* not a real zone */ } return defaultTimezone(); })();
  dateInput.value = dateStrInZone(e.event_date, existingTz);
  timeSelect.innerHTML = timeOptionsHTML();
  timeSelect.value = e.details?.time || "";
  // The stored zone might not be one of the 24 curated options shown below
  // (e.g. a zone picked before this list existed) — map it to whichever
  // curated zone currently shares its offset so the dropdown still opens
  // with the right one highlighted, instead of none matching at all.
  tzSelect.innerHTML = timezoneOptionsHTML(nearestCuratedZone(existingTz));
  // Time/timezone only make sense for a Meeting — same reasoning as the
  // report step below being meeting-only.
  timeWrap.classList.toggle("hidden", !isMeeting);
  tzWrap.classList.toggle("hidden", !isMeeting);

  reportWrap.classList.toggle("hidden", !e.confirmed || !isMeeting);
  reportInput.value = e.details?.report || "";

  modal.classList.remove("hidden");

  const cleanup = () => {
    modal.classList.add("hidden");
    saveBtn.removeEventListener("click", onSaveClick);
    deleteBtn.removeEventListener("click", onDeleteClick);
    cancelBtn.removeEventListener("click", onCancelClick);
  };
  const onSaveClick = async () => {
    const val = dateInput.value;
    if (!val) return;
    cleanup();
    const time = isMeeting ? timeSelect.value || null : null;
    const timezone = time ? tzSelect.value : null;
    // Same real-instant-when-timed approach as openEventDetailsModal; a bare
    // date with no time keeps the old noon-UTC-relative anchor.
    const eventDate = time ? zonedTimeToUtcIso(val, time, timezone) : new Date(`${val}T12:00:00`).toISOString();
    // update_client_event() RPC mirrors date/time/timezone/report onto the
    // paired event on the counterpart's timeline too, if this is a shared
    // event (see log_shared_client_event / paired_event_id).
    const { error } = await supabase.rpc("update_client_event", {
      p_event_id: eventId,
      p_event_date: eventDate,
      p_time: time,
      p_timezone: timezone,
      p_report: e.confirmed && isMeeting ? reportInput.value.trim() : null,
    });
    if (error) return showError(document.getElementById("clientModalError"), error);
    await loadClientEvents();
    renderModalBody();
  };
  const onDeleteClick = () => {
    cleanup();
    openConfirmDelete(() => deleteClientEvent(eventId), "Delete this event?");
  };
  const onCancelClick = () => cleanup();
  saveBtn.addEventListener("click", onSaveClick);
  deleteBtn.addEventListener("click", onDeleteClick);
  cancelBtn.addEventListener("click", onCancelClick);
}

// Same shared "Schedule Intro Call" form the Dials page uses (js/introCall.js)
// — here the client already exists, so it's passed directly as `client`
// (Dials instead passes `prefill`, since its client doesn't exist yet — see
// handleScheduleIntroCallFromDial in js/dials.js). eventDate/time are
// whatever was chosen in openEventDetailsModal.
// Inline choice inside the intro-call popup. Resolves "move", "add", or null (cancel).
function askMoveOrAddIntro(pending, newWhen) {
  return new Promise((resolve) => {
    const fmt = (d) => new Date(d).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    const box = document.createElement("div");
    box.className = "intro-choice";
    box.innerHTML = `<p class="help-text" style="font-size:14px;color:var(--text)">This client already has an intro call on <b>${escapeHtml(fmt(pending.event_date))}</b>. What should happen with ${escapeHtml(fmt(newWhen))}?</p>
      <div class="form-actions"><button type="button" class="btn secondary" data-c="move">Move the ${escapeHtml(fmt(pending.event_date))} call to ${escapeHtml(fmt(newWhen))}</button><button type="button" class="btn secondary" data-c="add">Add a second intro call</button><button type="button" class="btn secondary" data-c="cancel">Cancel</button></div>`;
    // Only the question is on screen while it is asked: the Calendly buttons and the footer Close are hidden, so there is one Cancel.
    const others = [...els.introCallPopupBody.children].filter((x) => !x.classList.contains("hidden"));
    others.forEach((x) => x.classList.add("hidden"));
    els.introCallPopupClose?.classList.add("hidden");
    els.introCallPopupBody.appendChild(box);
    box.addEventListener("click", (e) => {
      const c = e.target.closest("[data-c]")?.dataset.c;
      if (!c) return;
      box.remove();
      others.forEach((x) => x.classList.remove("hidden"));
      els.introCallPopupClose?.classList.remove("hidden");
      resolve(c === "cancel" ? null : c);
    });
  });
}

// Books the intro call for an existing client at the chosen time (shared by the Calendly chooser and the direct path below).
async function scheduleTimelineIntro(client, eventDate, time, timezone, info) {
  // A pending intro call already exists: never overwrite it silently. Ask: move it to this time, or add a second one.
  const { data: pend } = await supabase.from("client_events").select("id, event_date, created_at").eq("client_id", client.id)
    .eq("event_type", "intro_call").eq("confirmed", false).limit(50);
  // The one a "move" changes: the nearest upcoming pending call, else the latest created (same rule as set_intro_call_time).
  const now = Date.now(), up = (pend || []).filter((x) => Date.parse(x.event_date) >= now).sort((x, y) => Date.parse(x.event_date) - Date.parse(y.event_date));
  const target = up[0] || (pend || []).slice().sort((x, y) => Date.parse(y.created_at) - Date.parse(x.created_at))[0];
  const when = eventDate || new Date().toISOString(), via = info?.skipped ? "manual" : "calendly_link";
  const errEl = els.introCallPopupBody.querySelector("#introCallError");
  // "move" = the same single entry point as Dials (updates the pending event); "add" = a second, separate intro call.
  // The database writes the one-per-client "Intro calls" credit and notifies the team. The popup shows success only if this worked;
  // after a failure the Move / Add choice comes back so nothing has to be reopened.
  for (;;) {
    let mode = "move";
    if (target) {
      els.introCallPopup.classList.remove("hidden"); // the question needs the popup even when the Calendly step was skipped
      mode = await askMoveOrAddIntro(target, when);
      if (!mode) { els.introCallPopup.classList.add("hidden"); return { cancelled: true }; }
    }
    const common = { p_client_id: client.id, p_event_date: when, p_time: time || null, p_timezone: time ? timezone : null, p_via: via, p_past_ok: true };
    const { error: introErr } = await supabase.rpc(mode === "add" ? "add_intro_call" : "set_intro_call_time", mode === "add" ? common : { ...common, p_dial_id: null });
    if (!introErr) break;
    if (!target) return { error: introErr };
    if (errEl) { errEl.textContent = introErr.message || String(introErr); errEl.classList.remove("hidden"); }
  }
  errEl?.classList.add("hidden");
  await loadClientEvents();
  renderModalBody();
  setTimeout(() => els.introCallPopup.classList.add("hidden"), 1500); // success text shows first (see wireIntroCallForm)
}

function openTimelineIntroCall(eventDate, time, timezone) {
  // The date and time were just entered: do not ask for them again in a Calendly step. Without a time, the chooser still opens.
  if (time) {
    els.introCallPopupBody.innerHTML = "";
    scheduleTimelineIntro(currentClient, eventDate, time, timezone, { skipped: true }).then((r) => {
      if (r?.error) showError(document.getElementById("clientModalError"), r.error);
      showToast(r?.cancelled ? "No intro call was added." : r?.error ? "The intro call was not saved." : "Intro call added.");
    });
    return;
  }
  els.introCallPopupBody.innerHTML = buildIntroCallFormHTML({ allowSkip: true });
  els.introCallPopup.classList.remove("hidden");
  wireIntroCallForm(els.introCallPopupBody, {
    client: currentClient,
    profile,
    onScheduled: (client, info) => scheduleTimelineIntro(client, eventDate, time, timezone, info),
  });
}


// ---------------------------------------------------------------------------
// Profile / Progress / Timeline sub-tabs — only shown in view mode (creating
// or editing a client always shows the plain editable form instead).
// ---------------------------------------------------------------------------
function renderSubtabsBar() {
  const show = currentMode === "view" && !!currentClient;
  els.clientSubtabs.classList.toggle("hidden", !show);
  if (!show) return;
  // Brokers get Profile + Referrals; sellers and buyers get Profile +
  // Progress + Timeline.
  const tabsForClient =
    currentClient.client_type === "broker"
      ? ["profile", "referrals"]
      : ["profile", "progress", "timeline"];
  els.clientSubtabs.querySelectorAll("button").forEach((btn) => {
    btn.classList.toggle("hidden", !tabsForClient.includes(btn.dataset.tab));
    btn.classList.toggle("active", btn.dataset.tab === currentSubTab);
  });
}

els.clientSubtabs.querySelectorAll("button").forEach((btn) => {
  btn.addEventListener("click", () => {
    currentSubTab = btn.dataset.tab;
    renderModalBody();
  });
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function clearFieldErrors() {
  els.clientModalBody.querySelectorAll(".field-required-msg").forEach((el) => el.classList.add("hidden"));
}

function validateAndCollect() {
  // Which side's fields actually exist in the form right now (see
  // buildEditableSections/collectFormData in js/clientForm.js) — the active
  // deal-side toggle while creating a brand-new client (currentClient is
  // still null then), or the existing client's own client_type while
  // editing. Editing must never let this drift to whatever getClientSide()
  // happens to be at save time — a client's side is fixed at creation.
  const clientType = currentMode === "create" ? createClientType : currentClient.client_type;
  const data = collectFormData(els.clientModalBody, clientType);
  clearFieldErrors();
  const { missing, popupLabels } = getMissingFields(data);
  if (missing.length) {
    missing.forEach((key) => {
      const el = els.clientModalBody.querySelector(`.field-required-msg[data-field="${key}"]`);
      if (el) { el.classList.remove("hidden"); el.closest(".accordion-section")?.classList.add("open"); }   // show the section the missing field is in
    });
    // after OK, land on the first missing field
    const firstMissing = els.clientModalBody.querySelector(".field-required-msg:not(.hidden)");
    const focusAfterOk = () => { els.requiredPopupOk.removeEventListener("click", focusAfterOk); const f = firstMissing?.closest(".form-group, .form-row, div")?.querySelector("input, select, textarea"); firstMissing?.scrollIntoView?.({ block: "center" }); f?.focus(); };
    els.requiredPopupOk.addEventListener("click", focusAfterOk);
    els.requiredPopupText.textContent = `Please fill out the missing information. The following is required: ${popupLabels.join(", ")}.`;
    els.requiredPopup.classList.remove("hidden");
    return null;
  }
  return data;
}

els.requiredPopupOk.addEventListener("click", () => els.requiredPopup.classList.add("hidden"));

// ---------------------------------------------------------------------------
// Modal rendering / mode switching
// ---------------------------------------------------------------------------

function renderModalBody() {
  // Edit icon lives in the header (left of the x), not beside "Personal
  // information" — only shown in view mode, and only on the Profile tab
  // (editing doesn't apply to Progress/Timeline, which are event-driven).
  els.editProfileBtn.classList.toggle("hidden", currentMode !== "view" || currentSubTab !== "profile");
  renderSubtabsBar();

  if (currentMode === "create") {
    els.clientModalTitle.textContent = `New ${createClientType || "client"}`;
    els.clientModalSubtitle.classList.add("hidden");
    els.clientModalBody.innerHTML = `
      <div id="clientModalError" class="error-msg hidden"></div>
      ${buildEditableSections(defaultClient(profile, { client_type: createClientType, broker_id: createBrokerId }), { brokers: brokerChoices })}
      <div class="form-actions">
        <button type="button" class="btn" id="saveClientBtn">Save</button>
        <button type="button" class="btn secondary" id="cancelClientBtn">Cancel</button>
      </div>
    `;
    wireEditableFormEvents(els.clientModalBody);
    document.getElementById("saveClientBtn").addEventListener("click", handleCreateSave);
    document.getElementById("cancelClientBtn").addEventListener("click", cancelCreate);
    return;
  }

  els.clientModalTitle.textContent = clientDisplayName(currentClient);
  // Subtitle is just the company name now — location used to live here too,
  // but it's moved down into the body as its own field, above Email (see
  // rfLocation/buildClientViewHTML), with the map pin next to it there.
  const subtitle = currentClient.company_name || "";
  els.clientModalSubtitle.textContent = subtitle;
  els.clientModalSubtitle.classList.toggle("hidden", !subtitle);

  // Edit mode always edits the Profile fields regardless of which sub-tab was
  // last active (the subtabs bar is hidden during edit anyway — see
  // renderSubtabsBar). Otherwise, show whichever of Profile/Progress/Timeline
  // is currently selected.
  let bodyHTML;
  if (currentMode === "edit") {
    bodyHTML = buildEditableSections(currentClient, { brokers: brokerChoices });
  } else if (currentSubTab === "referrals") {
    bodyHTML = buildReferralsHTML(currentReferrals);
  } else if (currentSubTab === "progress") {
    bodyHTML = buildProgressHTML(currentClientEvents);
  } else if (currentSubTab === "timeline") {
    bodyHTML = buildTimelineHTML(currentClientEvents);
  } else {
    bodyHTML = buildClientViewHTML(currentClient);
  }

  // Convert to Buyer/Seller — admin/team-lead only, and only while the
  // Timeline has nothing logged yet besides the auto-inserted "created"
  // entry (every() is vacuously true for an empty array too), so there's
  // never any seller-only/buyer-only event history left stranded on the
  // other side after switching.
  const canConvertType = (isAdmin || isTeamLead) && currentClient.client_type !== "broker" && currentClientEvents.every((e) => e.event_type === "created");

  els.clientModalBody.innerHTML = `
    <div id="clientModalError" class="error-msg hidden"></div>
    ${bodyHTML}
    ${
      currentMode === "edit"
        ? `<div class="form-actions client-edit-actions${canConvertType ? " has-convert" : ""}">
        <button type="button" class="btn" id="saveClientBtn">Save</button>
        <button type="button" class="btn secondary" id="cancelClientBtn">Cancel</button>
        ${
          canConvertType
            ? `<button type="button" class="btn secondary" id="convertClientTypeBtn">Convert to ${currentClient.client_type === "buyer" ? "Seller" : "Buyer"}</button>`
            : ""
        }
        <button type="button" class="btn danger" id="deleteClientBtn">Delete</button>
      </div>`
        : ""
    }
  `;
  if (currentMode === "edit") {
    wireEditableFormEvents(els.clientModalBody);
    wireTransferOwnershipClick();
    wireIntendedBuyerClick();
    document.getElementById("saveClientBtn").addEventListener("click", handleEditSave);
    document.getElementById("cancelClientBtn").addEventListener("click", () => {
      currentMode = "view";
      renderModalBody();
    });
    const delBtn = document.getElementById("deleteClientBtn");
    if (delBtn) delBtn.addEventListener("click", handleDelete);
    const convertBtn = document.getElementById("convertClientTypeBtn");
    if (convertBtn) {
      convertBtn.addEventListener("click", () => {
        const newType = currentClient.client_type === "buyer" ? "seller" : "buyer";
        openConfirmConvert(() => convertClientType(newType), `Convert this client to a ${newType}?`);
      });
    }
  } else if (currentSubTab === "referrals") {
    wireReferralsTab();
  } else if (currentSubTab === "timeline") {
    wireTimelineTab();
    mountClientCalls(currentClient, els.clientModalBody);
  } else if (currentSubTab === "progress") {
    positionProgressConnectors();
    wireProgressMetWith();
  } else if (currentSubTab === "profile") {
    wireCategoryDropdown();
    wireBrokerLink();
    stopContactActionPropagation(els.clientModalBody);
  wireQuickSendButtons(els.clientModalBody);
  }
}

async function handleCreateSave() {
  const data = validateAndCollect();
  if (!data) return;
  data.assigned_to = profile.id;
  // client_type is already set correctly on `data` — validateAndCollect
  // passes getClientSide() through to collectFormData() for create mode (see
  // js/clientForm.js), so no separate override is needed here anymore.
  const { error } = await supabase.from("clients").insert(data);
  if (error) return showError(document.getElementById("clientModalError"), error);
  // A buyer created from a broker's Referrals tab goes straight back to
  // that tab (now listing the new buyer) instead of closing everything.
  if (returnToBroker) {
    const broker = returnToBroker;
    returnToBroker = null;
    await openDetailModal(broker, "referrals");
    return;
  }
  closeModal();
  await loadClients();
}

// Cancel on the "New client" form — closes it, unless it was opened from a
// broker's Referrals tab, in which case it goes back to that tab.
async function cancelCreate() {
  if (returnToBroker) {
    const broker = returnToBroker;
    returnToBroker = null;
    await openDetailModal(broker, "referrals");
    return;
  }
  closeModal();
}

async function handleEditSave() {
  const data = validateAndCollect();
  if (!data) return;
  const { error } = await supabase.from("clients").update(data).eq("id", currentClient.id);
  if (error) return showError(document.getElementById("clientModalError"), error);
  Object.assign(currentClient, data);
  // Re-resolve in case intended_buyer_id just changed — _intendedBuyerName
  // is a separate stashed display name, not part of `data`, so without this
  // the view we're about to render right below would still show whichever
  // buyer was intended BEFORE this save.
  await resolveIntendedBuyerName(currentClient);
  await resolveBrokerName(currentClient);
  currentMode = "view";
  renderModalBody();
  await loadClients();
}

function handleDelete() {
  openConfirmDelete(async () => {
    // count: "exact" so an RLS-blocked delete (permission denied but no
    // Postgres error — the delete just matches 0 rows) is caught explicitly
    // instead of silently closing the modal as if it worked. Real bug found
    // in production: clients_delete_own was missing the same team-lead
    // clause clients_update_own already had, so a team lead deleting an
    // intern's client saw the modal close with the client still there on
    // the next load, no error shown anywhere.
    const { error, count } = await supabase.from("clients").delete({ count: "exact" }).eq("id", currentClient.id);
    if (error) return showError(document.getElementById("clientModalError"), error);
    if (!count) return showError(document.getElementById("clientModalError"), new Error("You don't have permission to delete this client."));
    closeModal();
    await loadClients();
  });
}

// Only reachable via convertClientTypeBtn, which is itself only rendered
// when canConvertType is true (admin/team-lead, no logged Timeline events
// yet — see renderModalBody). Nulls out whichever side-specific fields don't
// apply to the new side, same as collectFormData's own null-out logic in
// js/clientForm.js, so the record is never left with stale seller-only or
// buyer-only data hanging around with no field left in the UI to show or
// edit it. looking_for is deliberately left untouched either direction —
// it's a shared field on both sides, just relabeled per side (see
// lookingForLabel in js/clientForm.js).
async function convertClientType(newType) {
  const data = { client_type: newType };
  if (newType === "buyer") {
    data.company_name = null;
    data.industry = null;
    data.annual_revenue = null;
    data.employee_count = null;
    data.founded_year = null;
    data.founded_month = null;
  } else {
    data.money_to_spend_min = null;
    data.money_to_spend_max = null;
    data.broker_id = null; // only buyers carry a broker link
  }
  const { error } = await supabase.from("clients").update(data).eq("id", currentClient.id);
  if (error) return showError(document.getElementById("clientModalError"), error);
  Object.assign(currentClient, data);
  const idx = clients.findIndex((c) => c.id === currentClient.id);
  if (idx !== -1) Object.assign(clients[idx], data);
  renderModalBody();
  await loadClients();
}

async function loadBrokerChoices() {
  const { data } = await supabase.from("clients").select("id, full_name").eq("client_type", "broker").order("full_name", { ascending: true });
  brokerChoices = data || [];
}

async function openCreateModal() {
  currentClient = null;
  currentMode = "create";
  currentSubTab = "profile";
  createClientType = getClientSide();
  createBrokerId = null;
  returnToBroker = null;
  if (createClientType === "buyer") await loadBrokerChoices();
  els.clientModal.classList.remove("hidden");
  lockPageScroll();
  renderModalBody();
}

// From a broker's Referrals tab: "Create a new buyer" — opens the normal New
// client form as a buyer with this broker already chosen under "Found
// through broker"; saving or cancelling returns to the broker's Referrals.
async function startCreateBuyerForBroker() {
  returnToBroker = currentClient;
  createClientType = "buyer";
  createBrokerId = currentClient.id;
  await loadBrokerChoices();
  currentClient = null;
  currentMode = "create";
  currentSubTab = "profile";
  renderModalBody();
}

// Resolves clients.intended_buyer_id (a bare FK) into a display name,
// stashed on the client object (client._intendedBuyerName) — shared by both
// the read-only Profile view (openDetailModal, below) and edit mode
// (editProfileBtn's click handler) so "Intended buyer" shows correctly as
// soon as a seller client's Profile is opened, not only once you'd already
// clicked into Edit. get_client_full_name() RPC rather than a plain query —
// an admin can set intended_buyer_id to any buyer, not just ones a given
// team owns, so a team lead viewing this same client later could otherwise
// be blocked by clients_select_own RLS from even seeing that buyer's name.
async function resolveIntendedBuyerName(client) {
  if (client.client_type === "seller" && client.intended_buyer_id) {
    const { data } = await supabase.rpc("get_client_full_name", { p_client_id: client.intended_buyer_id });
    client._intendedBuyerName = data || null;
  }
}

// Same idea as resolveIntendedBuyerName, for a buyer's "Found through
// broker" row (see brokerLinkRowHTML) — the RPC is security definer, so the
// name resolves even for roles that can't read broker rows directly.
async function resolveBrokerName(client) {
  client._brokerName = null;
  if (client.client_type === "buyer" && client.broker_id) {
    const { data } = await supabase.rpc("get_client_full_name", { p_client_id: client.broker_id });
    client._brokerName = data || null;
  }
}

// Buyers attached to the broker currently open (clients.broker_id).
async function loadReferrals() {
  if (!currentClient || currentClient.client_type !== "broker") {
    currentReferrals = [];
    return;
  }
  const { data } = await supabase
    .from("clients")
    .select("*")
    .eq("client_type", "buyer")
    .eq("broker_id", currentClient.id)
    .order("full_name", { ascending: true });
  currentReferrals = data || [];
}

async function openDetailModal(client, initialSubTab = "profile") {
  currentClient = client;
  currentMode = "view";
  // Brokers only have Profile + Referrals; everyone else only Profile/
  // Progress/Timeline — a deep link (or an earlier selection) for the wrong
  // kind falls back to Profile.
  const isBroker = client.client_type === "broker";
  currentSubTab = isBroker ? (initialSubTab === "referrals" ? "referrals" : "profile") : initialSubTab === "referrals" ? "profile" : initialSubTab;
  els.clientModal.classList.remove("hidden");
  lockPageScroll();
  await Promise.all([isBroker ? Promise.resolve() : loadClientEvents(), resolveIntendedBuyerName(currentClient), resolveBrokerName(currentClient), loadReferrals()]);
  if (isBroker) currentClientEvents = [];
  renderModalBody();
}

function closeModal() {
  els.clientModal.classList.add("hidden");
  unlockPageScroll();
  // Loaded inside Profile's "Upcoming events" overlay iframe (see
  // openUpcomingEventOverlay in js/profile.js) rather than as its own page —
  // in that context there's no underlying Clients list worth revealing
  // inside the iframe, so closing the client here should dismiss the whole
  // overlay and drop you back on Profile instead.
  if (window.parent !== window) window.parent.postMessage("closeClientOverlay", "*");
}

// Replaces the old bottom-right "+" FAB — same create-client flow, now a
// regular menu item in the triangle dropdown (see menuAddNewBtn in
// clients.html), positioned directly above Categories.
els.menuAddNewBtn.addEventListener("click", () => {
  closePageHeaderMenu();
  openCreateModal();
});
els.clientModalClose.addEventListener("click", closeModal);
wirePageHeaderMenu({ toggleBtn: els.pageMenuToggle, menuEl: els.pageHeaderMenu, extraCloseEl: [els.categoriesSubmenu, els.progressSubmenu] });

// Settings gear popover — used to be hidden entirely for interns since it
// only ever held the admin/team-lead-only Sellers/Buyers + Accounts visible
// controls (see js/dealSide.js). It now also holds a Notifications on/off
// toggle (see js/notifications.js) that every role gets, so the gear button
// and its menu are always shown/wired; only Sellers/Buyers and Accounts
// visible stay individually gated to admin/team lead.
wirePageHeaderMenu({ toggleBtn: els.pageSettingsBtn, menuEl: els.settingsMenu });
if (isAdmin || isTeamLead) {
  els.dealSideToggleBtn.classList.remove("hidden");
  wireDealSideToggle(els.dealSideToggleBtn, els.dealSideLabel, async () => {
    updateProgressBtnVisibility();
    els.settingsMenu.classList.add("hidden");
    els.pageSettingsBtn.classList.remove("open");
    // Refreshes the green category's label ("Connected to buyer" <->
    // "In cahoots" — see statusLabel()) immediately on toggle, not just
    // after a full reload.
    renderCategoriesSubmenu();
    // Sellers and buyers have different Progress milestone lists (see
    // progressStagesFor) — any selections made under one side's options
    // wouldn't mean anything under the other's, so clear them on toggle.
    selectedProgressStages.clear();
    persistSelectedProgressStages();
    renderProgressSubmenu();
    // "Buyers visible" (see menuBuyersVisibleBtn) only ever applies to
    // Sellers — re-evaluate its visibility now that the side just changed.
    updateBuyersVisibleBtnVisibility();
    await loadClients();
    renderTable();
  }, { allowBroker: isAdmin });
}
// Notifications on/off — everyone gets this, unlike Sellers/Buyers/Accounts
// visible above.
wireNotificationsToggle(els.menuNotificationsBtn, els.notificationsLabel, profile);
// "Advanced" settings (email templates, texting, recommended emails) — shared
// wiring, see js/advancedSettings.js. Note: Clients' own instant-Email
// icons don't apply Personalized email (only Dials' do — see that module's
// top-of-file comment); this page still gets the full settings UI so the
// preference is editable from anywhere.
wireAdvancedSettingsPopup({ profile, els, closePageHeaderMenu });
els.editProfileBtn.addEventListener("click", async () => {
  // See resolveIntendedBuyerName's own comment — already resolved once when
  // the Profile view first opened, but redone here too in case it changed
  // since (e.g. an admin edited it elsewhere) while this same modal was
  // still open. clientForm.js's HTML builder is a plain synchronous string
  // template with nowhere to await a lookup of its own, so it has to be
  // fetched and stashed on the client object before entering edit mode.
  await resolveIntendedBuyerName(currentClient);
  if (currentClient.client_type === "buyer") await loadBrokerChoices();
  currentMode = "edit";
  renderModalBody();
});

await loadClients();

// ---------------------------------------------------------------------------
// Deep-link support: ?client=<id>&tab=timeline opens straight into that
// client's Timeline tab — used by Profile's Upcoming events list (see
// loadUpcomingEvents() in js/profile.js) and the Progress tab's "Buyers/
// Sellers met with" names (see buildProgressHTML). Fetches the target client
// directly (rather than looking it up in the client_type-filtered `clients`
// array above) since the linked client may be the opposite buyer/seller side
// from whatever's currently toggled in Sellers/Buyers.
// ---------------------------------------------------------------------------
const deepLinkParams = new URLSearchParams(window.location.search);
const deepLinkClientId = deepLinkParams.get("client");
if (deepLinkClientId) {
  const { data: deepLinkClient } = await supabase.from("clients").select("*").eq("id", deepLinkClientId).maybeSingle();
  if (deepLinkClient) {
    await openDetailModal(deepLinkClient, deepLinkParams.get("tab") === "timeline" ? "timeline" : "profile");
  }
  // Clean the URL so refreshing, or closing the modal, doesn't reopen the
  // same client again.
  window.history.replaceState({}, "", "clients.html");
}
