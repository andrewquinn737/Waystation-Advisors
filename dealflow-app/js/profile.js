import { loadTeamScopeAccounts, groupsByTeam, teamIdsOf, withoutAi } from "./teamScope.js";
import { loadTodaysCallbacks } from "./callbackBanners.js";
import { toE164 } from "./phoneUtil.js";
import { supabase } from "./supabaseClient.js";
import { requireSession, showError, signOut } from "./auth.js";
import { mountEmailList, unmountEmailList } from "./profileEmails.js";
import { wirePageHeaderMenu, closeAllPageHeaderMenus as closePageHeaderMenu } from "./pageHeaderMenu.js";
import { contactActionIcons, stopContactActionPropagation } from "./contactIcons.js";
import { lockPageScroll, unlockPageScroll } from "./modalLock.js";
import { getDealSide, wireDealSideToggle } from "./dealSide.js";
import { getVisibleAccountIds, wireAccountsVisiblePopup, initDefaultToSelf } from "./accountsVisible.js";
import { wireNotificationsToggle } from "./notifications.js";
import { cacheGet, cacheSet, isNetworkError, showOfflineNotice, hideOfflineNotice } from "./offlineCache.js";
import { getMainAdmin } from "./mainAdmin.js";
import { wireReportsPopup } from "./reports.js";
import { wireAdvancedSettingsPopup } from "./advancedSettings.js";
import { wireDeletedTabsPopup } from "./deletedTabs.js";

const session = await requireSession();
if (!session) throw new Error("redirecting to login");
const { profile } = session;

// Synchronous admin check (unlike the Teams popup's own `isAdmin`, further
// below, which is only known after loadTeams()'s async fetch) — same
// `profile?.role === "admin"` idiom as js/clients.js and js/dials.js, used to
// gate the settings gear (Sellers/Buyers + Accounts visible), which now shows
// on Profile too (see wiring near the bottom of this file).
const isAdminSync = profile?.role === "admin";
// Team leads also get the settings gear (Sellers/Buyers + Accounts visible),
// but Accounts visible only ever lists their own teammates, never every
// account — see the getAllAccounts callback near the bottom of this file.
// Everything else gated on isAdminSync (nothing else is) stays admin-only.
const isTeamLeadSync = profile?.role === "team_lead";
// First-ever use of the shared Accounts visible setting defaults to "just
// me" instead of "Select all" — a no-op every subsequent load (see
// js/accountsVisible.js).
initDefaultToSelf(profile.id);

// The admin account listed the longest — see js/mainAdmin.js. Resolved once
// up front (same timing as the sync role checks above) since both the Teams
// popup highlight and the Calendly-link section need it and neither should
// have to wait on its own separate fetch later.
const mainAdmin = await getMainAdmin();
const mainAdminId = mainAdmin?.id || null;

const els = {
  errorBox: document.getElementById("errorBox"),
  pageMenuToggle: document.getElementById("pageMenuToggle"),
  pageHeaderMenu: document.getElementById("pageHeaderMenu"),
  pageSettingsBtn: document.getElementById("pageSettingsBtn"),
  settingsMenu: document.getElementById("settingsMenu"),
  dealSideToggleBtn: document.getElementById("dealSideToggleBtn"),
  dealSideLabel: document.getElementById("dealSideLabel"),
  menuAccountsVisibleBtn: document.getElementById("menuAccountsVisibleBtn"),
  accountsVisiblePopup: document.getElementById("accountsVisiblePopup"),
  accountsVisibleBody: document.getElementById("accountsVisibleBody"),
  accountsVisibleClose: document.getElementById("accountsVisibleClose"),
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
  menuEditProfileBtn: document.getElementById("menuEditProfileBtn"),
  menuCallsViewBtn: document.getElementById("menuCallsViewBtn"),
  upcomingEventsSection: document.getElementById("upcomingEventsSection"),
  upcomingEventsBox: document.getElementById("upcomingEventsBox"),
  introResultsSection: document.getElementById("introResultsSection"),
  introResultsBox: document.getElementById("introResultsBox"),
  introResultsCount: document.getElementById("introResultsCount"),
  callbacksTodayCount: document.getElementById("callbacksTodayCount"),
  callbacksTodayBox: document.getElementById("callbacksTodayBox"),
  avatarFileInput: document.getElementById("avatarFileInput"),
  avatarInitials: document.getElementById("avatarInitials"),
  profileName: document.getElementById("profileName"),
  profileRole: document.getElementById("profileRole"),
  profilePhone: document.getElementById("profilePhone"),
  profileEmail: document.getElementById("profileEmail"),
  profileMultiNote: document.getElementById("profileMultiNote"),
  calendlyLinkSection: document.getElementById("calendlyLinkSection"),
  calendlyLinkText: document.getElementById("calendlyLinkText"),
  calendlyPreferenceSection: document.getElementById("calendlyPreferenceSection"),
  calendlyPreferenceSelect: document.getElementById("calendlyPreferenceSelect"),
  outreachCallsSection: document.getElementById("outreachCallsSection"),
  introCallsSection: document.getElementById("introCallsSection"),
  callsThisWeekText: document.getElementById("callsThisWeekText"),
  callsChart: document.getElementById("callsChart"),
  introCallsThisWeekText: document.getElementById("introCallsThisWeekText"),
  introCallsChart: document.getElementById("introCallsChart"),
  menuLinksBtn: document.getElementById("menuLinksBtn"),
  linksPopup: document.getElementById("linksPopup"),
  linksList: document.getElementById("linksList"),
  linksPopupClose: document.getElementById("linksPopupClose"),
  sendFallbackMenu: document.getElementById("sendFallbackMenu"),
  sendFallbackTextBtn: document.getElementById("sendFallbackTextBtn"),
  sendFallbackEmailBtn: document.getElementById("sendFallbackEmailBtn"),
  menuTeamsBtn: document.getElementById("menuTeamsBtn"),
  teamsModal: document.getElementById("teamsModal"),
  teamsCloseBtn: document.getElementById("teamsCloseBtn"),
  teamsAddBtn: document.getElementById("teamsAddBtn"),
  teamsEditBtn: document.getElementById("teamsEditBtn"),
  teamsAddMenu: document.getElementById("teamsAddMenu"),
  teamsAddAccountBtn: document.getElementById("teamsAddAccountBtn"),
  teamsAddTeamBtn: document.getElementById("teamsAddTeamBtn"),
  teamsWrap: document.getElementById("teamsWrap"),
  teamsErrorBox: document.getElementById("teamsErrorBox"),
  profileSignOutBtn: document.getElementById("profileSignOutBtn"),
  surveyBtn: document.getElementById("surveyBtn"),
  reportsBtn: document.getElementById("reportsBtn"),
  weeklySurveyModal: document.getElementById("weeklySurveyModal"),
  surveyWeekRange: document.getElementById("surveyWeekRange"),
  surveyError: document.getElementById("surveyError"),
  surveyCallsInput: document.getElementById("surveyCallsInput"),
  surveyOwnersTalkedInput: document.getElementById("surveyOwnersTalkedInput"),
  surveyOwnersAgreedInput: document.getElementById("surveyOwnersAgreedInput"),
  surveyAccurateToggle: document.getElementById("surveyAccurateToggle"),
  surveyModelingToggle: document.getElementById("surveyModelingToggle"),
  surveyQuestionsInput: document.getElementById("surveyQuestionsInput"),
  surveySubmitBtn: document.getElementById("surveySubmitBtn"),
  surveyCancelBtn: document.getElementById("surveyCancelBtn"),
  surveyCloseBtn: document.getElementById("surveyCloseBtn"),
  reportsModal: document.getElementById("reportsModal"),
  reportsMenuToggle: document.getElementById("reportsMenuToggle"),
  reportsOptionsMenu: document.getElementById("reportsOptionsMenu"),
  reportsTypeBtn: document.getElementById("reportsTypeBtn"),
  reportsCloseBtn: document.getElementById("reportsCloseBtn"),
  reportsAccountsVisibleBtn: document.getElementById("reportsAccountsVisibleBtn"),
  reportsAccountsVisiblePopup: document.getElementById("reportsAccountsVisiblePopup"),
  reportsAccountsVisibleBody: document.getElementById("reportsAccountsVisibleBody"),
  reportsAccountsVisibleClose: document.getElementById("reportsAccountsVisibleClose"),
  reportsIncludeAdminsCheckbox: document.getElementById("reportsIncludeAdminsCheckbox"),
  reportsRangeBtn: document.getElementById("reportsRangeBtn"),
  reportsSelectPeriodBtn: document.getElementById("reportsSelectPeriodBtn"),
  reportsSelectPeriodLabel: document.getElementById("reportsSelectPeriodLabel"),
  reportsSelectPeriodPopup: document.getElementById("reportsSelectPeriodPopup"),
  reportsSelectPeriodTitle: document.getElementById("reportsSelectPeriodTitle"),
  reportsSelectPeriodBody: document.getElementById("reportsSelectPeriodBody"),
  reportsSelectPeriodClose: document.getElementById("reportsSelectPeriodClose"),
  reportsSelectBuyerBtn: document.getElementById("reportsSelectBuyerBtn"),
  reportsSelectBuyerPopup: document.getElementById("reportsSelectBuyerPopup"),
  reportsSelectBuyerBody: document.getElementById("reportsSelectBuyerBody"),
  reportsSelectBuyerClose: document.getElementById("reportsSelectBuyerClose"),
  reportsError: document.getElementById("reportsError"),
  reportsTableWrap: document.getElementById("reportsTableWrap"),
  reportsBuyerCentricWrap: document.getElementById("reportsBuyerCentricWrap"),
  reportsCreatePdfBtn: document.getElementById("reportsCreatePdfBtn"),
  reportsSendPdfBtn: document.getElementById("reportsSendPdfBtn"),
  addAccountModal: document.getElementById("addAccountModal"),
  newAccountFirstName: document.getElementById("newAccountFirstName"),
  newAccountLastName: document.getElementById("newAccountLastName"),
  newAccountEmailError: document.getElementById("newAccountEmailError"),
  addAccountError: document.getElementById("addAccountError"),
  newAccountPhone: document.getElementById("newAccountPhone"),
  newAccountEmail: document.getElementById("newAccountEmail"),
  newAccountPassword: document.getElementById("newAccountPassword"),
  addAccountCreateBtn: document.getElementById("addAccountCreateBtn"),
  addAccountCancelBtn: document.getElementById("addAccountCancelBtn"),
  addTeamModal: document.getElementById("addTeamModal"),
  addTeamError: document.getElementById("addTeamError"),
  newTeamNameInput: document.getElementById("newTeamNameInput"),
  addTeamCreateBtn: document.getElementById("addTeamCreateBtn"),
  addTeamCancelBtn: document.getElementById("addTeamCancelBtn"),
  confirmDeleteTeamModal: document.getElementById("confirmDeleteTeamModal"),
  confirmDeleteAccountModal: document.getElementById("confirmDeleteAccountModal"),
  upcomingEventOverlay: document.getElementById("upcomingEventOverlay"),
  upcomingEventFrame: document.getElementById("upcomingEventFrame"),
  upcomingEventOverlayClose: document.getElementById("upcomingEventOverlayClose"),
};
// Wired first: Log out must work even while the page is still loading below.
els.profileSignOutBtn?.addEventListener("click", signOut);

// Opens a client (deep-linked straight to its Timeline, same URL the old
// window.location.href navigation used) inside the fullscreen iframe overlay
// instead of leaving Profile entirely — see #upcomingEventOverlay in
// profile.html. Closing it (closeUpcomingEventOverlay) just hides the
// overlay and blanks the iframe; Profile itself was never navigated away
// from, so nothing needs to be "returned to".
function openUpcomingEventOverlay(clientId) {
  els.upcomingEventFrame.src = `clients.html?client=${encodeURIComponent(clientId)}&tab=timeline`;
  els.upcomingEventOverlay.classList.remove("hidden");
  lockPageScroll();
}
function closeUpcomingEventOverlay() {
  els.upcomingEventOverlay.classList.add("hidden");
  els.upcomingEventFrame.src = "about:blank"; // stop the embedded page running in the background
  unlockPageScroll();
}
if (els.upcomingEventOverlayClose) els.upcomingEventOverlayClose.addEventListener("click", closeUpcomingEventOverlay);
// The embedded clients.html posts this the moment its OWN client-popup close
// (X) button is pressed (see closeModal() in js/clients.js) — that's the
// close button someone will actually reach for after reading the client's
// info, so it needs to dismiss this whole overlay, not just the iframe's
// internal modal.
window.addEventListener("message", (e) => {
  if (e.source === els.upcomingEventFrame.contentWindow && e.data === "closeClientOverlay") {
    closeUpcomingEventOverlay();
  }
});

// Generic "are you sure" confirm popup wiring — same pattern as js/dials.js's
// openConfirmModal, duplicated locally rather than shared since these two
// modules don't otherwise import from each other.
function openConfirmModal(modalEl, yesId, noId, onConfirm, onClose) {
  modalEl.classList.remove("hidden");
  const yesBtn = document.getElementById(yesId);
  const noBtn = document.getElementById(noId);
  const cleanup = () => {
    modalEl.classList.add("hidden");
    yesBtn.removeEventListener("click", onYes);
    noBtn.removeEventListener("click", onNo);
  };
  const onYes = () => {
    cleanup();
    onConfirm();
  };
  const onNo = () => {
    cleanup();
    if (onClose) onClose();
  };
  yesBtn.addEventListener("click", onYes);
  noBtn.addEventListener("click", onNo);
}

function initials(name) {
  return (name || "")
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0].toUpperCase())
    .join("") || "?";
}

// Shows the uploaded photo if there is one (account.avatar_url), otherwise
// falls back to the initials circle exactly as before — see
// handleAvatarFileSelected() below for how avatar_url gets set. Defaults to
// the signed-in account; when an admin is viewing a single other account (see
// resolveSelectedAccounts below), that account's own avatar_url is passed in.
function renderAvatar(account = profile) {
  if (account.avatar_url) {
    els.avatarInitials.innerHTML = `<img src="${account.avatar_url}" alt="" />`;
  } else {
    els.avatarInitials.textContent = initials(account.full_name);
  }
}

// ---------------------------------------------------------------------------
// Admin viewing-other-accounts support (Accounts visible, shared with
// Clients/Dials via js/accountsVisible.js). This is what the settings gear's
// Accounts visible button now drives on Profile:
//   - non-admins always just see their own account — short-circuited below.
//   - exactly one OTHER account selected -> show THEIR name/role/phone/email,
//     and (in the calls-view sections below) THEIR numbers/graph/events.
//   - 0 or 2+ accounts selected (including the default "Select all") -> show
//     the signed-in admin's own name/phone/email plus a "(Multiple accounts
//     shown)" note, but SUM the numbers/events across every selected account
//     (and, for Outreach calls only, multiply the quota by that count).
// ---------------------------------------------------------------------------
let allAccountsForSelection = null; // [{id, full_name, role, phone, email, avatar_url}], fetched lazily once

async function loadAllAccountsForSelection() {
  if (allAccountsForSelection) return allAccountsForSelection;
  const { data, error } = await supabase
    .from("profiles")
    .select("id, full_name, role, phone, email, avatar_url, team_id, calendly_link")
    .order("full_name", { ascending: true });
  allAccountsForSelection = error ? [] : data || [];
  return allAccountsForSelection;
}

// Resolves the shared "Accounts visible" selection into actual account rows.
// null (the "Select all" default) resolves to every account, same as
// Clients/Dials. Falls back to "every account" if the selection was somehow
// narrowed down to nothing (an edge case the shared popup doesn't otherwise
// prevent), so this can never return an empty list.
async function resolveSelectedAccounts() {
  if (!isAdminSync && !isTeamLeadSync) return [profile];
  const all = await loadAllAccountsForSelection();
  // Team leads only ever get themselves + their own team's interns back
  // here, even though loadAllAccountsForSelection() itself fetches every
  // account — filtering happens client-side, same as the getAllAccounts
  // callback passed to wireAccountsVisiblePopup near the bottom of this file
  // (which is what actually controls which accounts a team lead can pick
  // from in the first place — this just needs to agree with that scope).
  const pool = isAdminSync
    ? all
    : all.filter((a) => a.id === profile.id || (teamIdsOf(profile).includes(a.team_id) && (a.role === "intern" || a.role === "independent_lead")));
  const visible = getVisibleAccountIds();
  if (!visible) return pool.length ? pool : [profile];
  const picked = pool.filter((a) => visible.has(a.id));
  return picked.length ? picked : pool.length ? pool : [profile];
}

async function renderProfileHeader() {
  const selected = await resolveSelectedAccounts();
  const isSingleOther = selected.length === 1 && selected[0].id !== profile.id;
  const isMultiple = selected.length !== 1;
  // Multi-select (or the no-op self case) always shows the signed-in admin's
  // own info — only a single, *other* account selected swaps the header over
  // to show theirs instead.
  const showAccount = isSingleOther ? selected[0] : profile;

  els.profileName.textContent = showAccount.full_name;
  els.profileRole.textContent = showAccount.role === "admin" ? "Admin" : showAccount.role === "team_lead" ? "Team lead" : showAccount.role === "independent_lead" ? "Independent lead" : "Intern";
  renderAvatar(showAccount);

  // Either line is simply omitted if that field isn't on file (e.g. older
  // accounts created before phone was required at signup).
  if (showAccount.phone) {
    els.profilePhone.textContent = showAccount.phone;
    els.profilePhone.classList.remove("hidden");
  } else {
    els.profilePhone.classList.add("hidden");
  }
  if (showAccount.email) {
    els.profileEmail.textContent = showAccount.email;
    els.profileEmail.classList.remove("hidden");
  } else {
    els.profileEmail.classList.add("hidden");
  }
  if (els.profileMultiNote) els.profileMultiNote.classList.toggle("hidden", !isMultiple);

  // Calendly link — only the main admin and team leads ever have one that
  // means anything (see js/mainAdmin.js/js/introCall.js), so the section
  // only shows for whichever of those the currently-displayed account is.
  const showsCalendly = showAccount.role === "team_lead" || showAccount.role === "independent_lead" || showAccount.id === mainAdminId;
  if (els.calendlyLinkSection) {
    els.calendlyLinkSection.classList.toggle("hidden", !showsCalendly);
    if (showsCalendly) {
      els.calendlyLinkText.innerHTML = showAccount.calendly_link
        ? `<a href="${escapeHtml(showAccount.calendly_link)}" target="_blank" rel="noopener">${escapeHtml(showAccount.calendly_link)}</a>`
        : "No Calendly link listed";
    }
  }

  // Editing only makes sense for your own account — hide "Edit" only while
  // actually viewing someone ELSE's single account (isSingleOther). A
  // multi-select (or the no-op zero-selected case) still falls back to
  // showing your own info above (see showAccount), so Edit should stay
  // available then too — it used to also hide whenever exactly one account
  // wasn't selected, which meant an admin (whose Accounts-visible default is
  // typically several/all accounts, not "just me" like everyone else) could
  // never edit their own profile at all.
  if (els.menuEditProfileBtn) els.menuEditProfileBtn.classList.toggle("hidden", isSingleOther);

  return selected;
}
await renderProfileHeader();

// ---------------------------------------------------------------------------
// Profile edit mode — "Edit" in the header triangle dropdown swaps the name/
// phone/email display elements for text inputs (same input-swap idiom as
// startRenameTeam() below); pressing "Edit" again, or clicking anywhere else
// on the page, commits whatever was typed back to the account and reverts to
// plain text. The avatar circle also becomes clickable (see
// handleAvatarFileSelected) for exactly as long as edit mode is on.
// ---------------------------------------------------------------------------
let profileEditMode = false;
let profileEditInputs = null; // { nameInput, phoneInput, emailInput | mailListHost, calendlyInput, canEditCalendly } while editing

function openAvatarPicker() {
  if (!profileEditMode) return;
  els.avatarFileInput.click();
}
els.avatarInitials.addEventListener("click", openAvatarPicker);

function enterProfileEditMode() {
  if (profileEditMode) return;
  profileEditMode = true;
  els.avatarInitials.classList.add("editable");

  const nameInput = document.createElement("input");
  nameInput.className = "profile-edit-input profile-edit-name";
  nameInput.value = profile.full_name || "";
  nameInput.placeholder = "Name";
  els.profileName.replaceWith(nameInput);

  const phoneInput = document.createElement("input");
  phoneInput.type = "tel";
  phoneInput.className = "profile-edit-input";
  phoneInput.value = profile.phone || "";
  phoneInput.placeholder = "Phone number";
  els.profilePhone.classList.remove("hidden");
  els.profilePhone.replaceWith(phoneInput);

  // Emails. Interns keep the one plain text box. Team leads/admins get a list
  // of button-shaped boxes instead (js/profileEmails.js) — connect, edit,
  // remove and reorder up to 3 mail accounts; that list saves itself, so it
  // adds nothing to the Save payload below.
  const useMailList = profile.role === "team_lead" || profile.role === "admin";
  let emailInput = null;
  let mailListHost = null;
  els.profileEmail.classList.remove("hidden");
  if (useMailList) {
    mailListHost = document.createElement("div");
    mailListHost.className = "profile-mail-list";
    els.profileEmail.replaceWith(mailListHost);
    mountEmailList({ profile, host: mailListHost });
  } else {
    emailInput = document.createElement("input");
    emailInput.type = "email";
    emailInput.className = "profile-edit-input";
    emailInput.value = profile.email || "";
    emailInput.placeholder = "Email";
    els.profileEmail.replaceWith(emailInput);
  }

  // Calendly link is only ever editable for your own account (edit mode is
  // always self — see requireSession()'s Edit-button gating) when you're the
  // main admin or a team lead (see js/mainAdmin.js) — the section itself is
  // already shown/hidden to match by renderProfileHeader, so this just
  // decides whether to swap in an input at all.
  const canEditCalendly = profile.id === mainAdminId || profile.role === "team_lead" || profile.role === "independent_lead";
  // "Use partner's link / my link" only means something to someone who has a
  // partner link to fall back on — an independent lead only ever has their own.
  const canChooseCalendlyPreference = canEditCalendly && profile.role !== "independent_lead";
  let calendlyInput = null;
  if (canEditCalendly) {
    calendlyInput = document.createElement("input");
    calendlyInput.type = "url";
    calendlyInput.className = "profile-edit-input";
    calendlyInput.value = profile.calendly_link || "";
    calendlyInput.placeholder = "Calendly link";
    els.calendlyLinkText.replaceWith(calendlyInput);
  }

  // "For my intro calls: Use partner's link / Use my link" — anyone who can
  // edit a Calendly link at all (main admin or team lead — same pool as
  // canEditCalendly above), and only once they actually have one on file
  // (nothing to route to their "own" link otherwise). Reacts live to typing
  // in the link field itself, rather than only being (re-)evaluated the
  // next time edit mode is entered — pasting/typing a link in now reveals
  // this immediately instead of requiring an exit-and-back-in round trip.
  // Only resets the select's own value the moment it newly appears, so
  // toggling it and then continuing to edit the link text doesn't stomp
  // back over whatever was just picked.
  let preferenceShown = false;
  function syncCalendlyPreferenceVisibility() {
    const shows = canChooseCalendlyPreference && !!calendlyInput.value.trim();
    if (shows && !preferenceShown) {
      els.calendlyPreferenceSelect.value = profile.use_own_calendly_link ? "own" : "partner";
    }
    preferenceShown = shows;
    els.calendlyPreferenceSection.classList.toggle("hidden", !shows);
  }
  if (canChooseCalendlyPreference) {
    syncCalendlyPreferenceVisibility();
    calendlyInput.addEventListener("input", syncCalendlyPreferenceVisibility);
  }

  profileEditInputs = { nameInput, phoneInput, emailInput, mailListHost, calendlyInput, canEditCalendly, canChooseCalendlyPreference };
  nameInput.focus();
  nameInput.select();
}

async function exitProfileEditMode() {
  if (!profileEditMode) return;
  profileEditMode = false;
  els.avatarInitials.classList.remove("editable");
  const { nameInput, phoneInput, emailInput, mailListHost, calendlyInput, canEditCalendly, canChooseCalendlyPreference } = profileEditInputs;
  profileEditInputs = null;

  const newName = nameInput.value.trim() || profile.full_name;
  const newPhone = toE164(phoneInput.value.trim()) || phoneInput.value.trim();
  const newEmail = emailInput ? emailInput.value.trim() : profile.email || "";
  const newCalendlyLink = calendlyInput ? calendlyInput.value.trim() : null;
  // Re-derived from the final link value rather than reusing a flag
  // captured back when edit mode was entered — the preference section may
  // have appeared or disappeared since then as the link was typed in/out
  // (see syncCalendlyPreferenceVisibility above).
  const showCalendlyPreference = canChooseCalendlyPreference && !!newCalendlyLink;
  const newUseOwnCalendlyLink = showCalendlyPreference ? els.calendlyPreferenceSelect.value === "own" : profile.use_own_calendly_link;
  nameInput.replaceWith(els.profileName);
  phoneInput.replaceWith(els.profilePhone);
  if (emailInput) emailInput.replaceWith(els.profileEmail);
  if (mailListHost) {
    unmountEmailList();
    mailListHost.replaceWith(els.profileEmail);
  }
  if (calendlyInput) calendlyInput.replaceWith(els.calendlyLinkText);
  els.calendlyPreferenceSection.classList.add("hidden");

  const changed =
    newName !== profile.full_name ||
    newPhone !== (profile.phone || "") ||
    (emailInput && newEmail !== (profile.email || "")) ||
    (calendlyInput && newCalendlyLink !== (profile.calendly_link || "")) ||
    newUseOwnCalendlyLink !== profile.use_own_calendly_link;
  if (changed) {
    const updatePayload = {
      full_name: newName,
      phone: newPhone || null,
    };
    // Intern's single email box only — a team lead's/admin's email list saves
    // itself as they connect/remove/reorder (see js/profileEmails.js).
    if (emailInput) updatePayload.email = newEmail || null;
    if (calendlyInput) updatePayload.calendly_link = newCalendlyLink || null;
    if (showCalendlyPreference) updatePayload.use_own_calendly_link = newUseOwnCalendlyLink;
    const { error } = await supabase.from("profiles").update(updatePayload).eq("id", profile.id);
    if (error) {
      showError(els.errorBox, error);
    } else {
      profile.full_name = newName;
      profile.phone = newPhone;
      if (emailInput) profile.email = newEmail;
      if (calendlyInput) profile.calendly_link = newCalendlyLink;
      if (showCalendlyPreference) profile.use_own_calendly_link = newUseOwnCalendlyLink;
    }
  }
  await renderProfileHeader();
}

els.menuEditProfileBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  closePageHeaderMenu();
  if (profileEditMode) exitProfileEditMode();
  else enterProfileEditMode();
});

// Clicking anywhere outside the profile card while editing also commits +
// exits — same "tap outside" idiom used by Dials' select mode.
document.addEventListener("click", (e) => {
  if (!profileEditMode) return;
  if (e.target.closest(".profile-card") || e.target.closest("#pageHeaderMenu") || e.target.closest("#pageMenuToggle")) return;
  // The connect/edit-email popups live outside the card — taps inside them are not "outside".
  if (e.target.closest(".modal-backdrop")) return;
  exitProfileEditMode();
});

// ---------------------------------------------------------------------------
// Avatar upload — stored in the public "avatars" Storage bucket at
// "<profile id>/avatar.<ext>" (see supabase/schema.sql), one file per
// account (upsert overwrites the previous photo). profiles.avatar_url just
// caches the public URL (with a cache-busting query string so a re-upload
// shows immediately instead of the browser serving a stale cached image).
// ---------------------------------------------------------------------------
els.avatarFileInput.addEventListener("change", async () => {
  const file = els.avatarFileInput.files?.[0];
  els.avatarFileInput.value = "";
  if (!file) return;

  const ext = (file.name.split(".").pop() || "jpg").toLowerCase();
  const path = `${profile.id}/avatar.${ext}`;
  const { error: upErr } = await supabase.storage.from("avatars").upload(path, file, {
    upsert: true,
    contentType: file.type || "image/jpeg",
  });
  if (upErr) return showError(els.errorBox, upErr);

  const { data: pub } = supabase.storage.from("avatars").getPublicUrl(path);
  const avatar_url = `${pub.publicUrl}?t=${Date.now()}`;
  const { error: updErr } = await supabase.from("profiles").update({ avatar_url }).eq("id", profile.id);
  if (updErr) return showError(els.errorBox, updErr);

  profile.avatar_url = avatar_url;
  renderAvatar();
});

// ---------------------------------------------------------------------------
// Outreach calls / Intro calls toggle — the header menu's last option, a
// 2-state cycle. Purely a view toggle — nothing is persisted, so it always
// starts back on Outreach calls next time the page loads. Whichever view is
// showing always reflects whatever account(s) are currently selected in
// Accounts visible (see resolveSelectedAccounts above, and the settings-gear
// wiring near the bottom of this file), so switching accounts re-fetches
// rather than relying on a stale first-load cache. It ALSO always reflects
// whichever side (Sellers/Buyers) is currently selected in the settings
// gear's Sellers/Buyers toggle — see wireDealSideToggle's onChange callback
// near the bottom of this file, which now calls refreshActiveCallsView() the
// same way Accounts visible's onChange does, instead of only closing the
// menu. Previously that callback did nothing else, so flipping Sellers/Buyers
// alone left whichever chart was on screen showing the OLD side's numbers
// until the Outreach/Intro toggle was also clicked (which happened to force
// a reload as a side effect) — this is the fix for that.
//
// Upcoming events used to be the 3rd state in this cycle; it's now its own
// always-visible box further down the page (see #upcomingEventsSection in
// profile.html) and is refreshed independently, in refreshActiveCallsView()
// below and once on initial load, rather than being toggled here.
// ---------------------------------------------------------------------------
const CALLS_VIEW_CYCLE = ["outreach", "intro"];
const CALLS_VIEW_LABELS = { outreach: "Outreach calls", intro: "Intro calls" };

function showCallsView(view) {
  els.menuCallsViewBtn.dataset.view = view;
  const label = els.menuCallsViewBtn.querySelector(".menu-item-label");
  label.textContent = CALLS_VIEW_LABELS[view];
  els.outreachCallsSection.classList.toggle("hidden", view !== "outreach");
  els.introCallsSection.classList.toggle("hidden", view !== "intro");
  if (view === "outreach") loadCallsChart();
  else loadIntroCallsChart();
}

// Re-runs whichever calls-view is currently on screen, plus the always-visible
// Upcoming events box — called after the Accounts visible selection changes
// AND after the Sellers/Buyers side changes (see wireDealSideToggle below),
// so the numbers/graph/events update immediately instead of only on next
// toggle or reload.
function refreshActiveCallsView() {
  showCallsView(els.menuCallsViewBtn.dataset.view || "outreach");
  loadUpcomingEvents();
  loadCallbacksToday();
}

els.menuCallsViewBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  closePageHeaderMenu();
  const current = els.menuCallsViewBtn.dataset.view || "outreach";
  const next = CALLS_VIEW_CYCLE[(CALLS_VIEW_CYCLE.indexOf(current) + 1) % CALLS_VIEW_CYCLE.length];
  showCallsView(next);
});

// ---------------------------------------------------------------------------
// Teams popup — Admins + Unassigned interns are virtual groups (derived from
// role='admin' / team_id is null, not real rows), and admins can create any
// number of named teams in between (the `teams` table). See the ADMIN ROLE /
// TEAMS section of supabase/schema.sql for the underlying columns/RLS.
// ---------------------------------------------------------------------------
const ADMINS_KEY = "admins";
const UNASSIGNED_KEY = "unassigned";

let allMembers = []; // every profiles row
let customTeams = []; // every teams row (sort_order asc)
let teamMembersByGroup = {}; // groupKey -> members[]
// Team leads can lead several teams: profiles.team_id is their primary team, team_lead_teams lists the extras.
let extraTeamsByLead = {}; // leadId -> [teamId, ...] (extra teams only)
let isAdmin = false;
let editMode = false;
// Group keys the user has explicitly collapsed — see renderTeams() and the
// accordion-header click handler. A group not in this set renders open, so
// entering/exiting edit mode (which re-renders) no longer resets everything
// back to "only the first section open". Cleared to empty (i.e. everything
// open) each time the Teams popup is freshly opened via els.menuTeamsBtn.
let closedGroupKeys = new Set();
// profile_id -> temp password string, admin-only (RLS on profile_temp_passwords
// restricts select to admins — see supabase/schema.sql). Populated in
// loadTeams(); non-admins simply get an empty result from the query, no error.
let tempPasswordsByMemberId = {};
// Which members currently have their stored temp password revealed inline
// (see memberCardHTML / toggleTempPasswordReveal) — a Set of profile ids,
// persisted across re-renders the same way closedGroupKeys is.
let revealedPasswordMemberIds = new Set();

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function memberPositionLabel(m) {
  return m.role === "admin" ? "Admin" : m.role === "team_lead" ? "Team lead" : m.role === "independent_lead" ? "Independent lead" : "Intern";
}

// Which group (key) a given profile row currently belongs to. Admins always
// show under the virtual Admins group regardless of team_id; everyone else
// shows under their team_id's group, or Unassigned interns if that's null
// (or points at a team that no longer exists).
function groupKeyForMember(m) {
  if (m.role === "admin") return ADMINS_KEY;
  if (m.team_id && customTeams.some((t) => t.id === m.team_id)) return m.team_id;
  return UNASSIGNED_KEY;
}

// Every real team a team lead leads (primary first, then extras); anyone else just has their one team.
function leadTeamIds(m) {
  const ids = [];
  if (m.team_id && customTeams.some((t) => t.id === m.team_id)) ids.push(m.team_id);
  (extraTeamsByLead[m.id] || []).forEach((id) => { if (!ids.includes(id) && customTeams.some((t) => t.id === id)) ids.push(id); });
  return ids;
}

// Every group box a member shows up in: a team lead appears in each team they lead.
function groupKeysForMember(m) {
  if (m.role === "team_lead") {
    const ids = leadTeamIds(m);
    return ids.length ? ids : [UNASSIGNED_KEY];
  }
  return [groupKeyForMember(m)];
}

async function clearExtraTeams(memberId) {
  if (!(extraTeamsByLead[memberId] || []).length) return null;
  const { error } = await supabase.from("team_lead_teams").delete().eq("profile_id", memberId);
  return error || null;
}

// Admins first, then every custom team (in sort_order), then Unassigned
// interns last — a newly-created team lands right before Unassigned (see
// createNewTeam()), matching "between the last listed team and unassigned
// interns".
function buildGroupDefs() {
  return [
    { key: ADMINS_KEY, label: "Admins", locked: true },
    ...customTeams.map((t) => ({ key: t.id, label: t.name, locked: false })),
    { key: UNASSIGNED_KEY, label: "Unassigned interns", locked: true },
  ];
}

async function loadTeams() {
  const [{ data: profiles, error: profErr }, { data: teamsData, error: teamsErr }, { data: tempPwData }, { data: extraRows }] = await Promise.all([
    supabase.from("profiles").select("id, full_name, role, phone, email, team_id, avatar_url, calendly_link").order("full_name", { ascending: true }),
    supabase.from("teams").select("*").order("sort_order", { ascending: true }),
    // Non-admins are simply denied by RLS here and get back an empty array
    // (or an error we can safely ignore) rather than blocking the rest of
    // Teams from loading — so no error-checking on this one.
    supabase.from("profile_temp_passwords").select("profile_id, temp_password"),
    supabase.from("team_lead_teams").select("profile_id, team_id"),
  ]);
  extraTeamsByLead = {};
  (extraRows || []).forEach((r) => { (extraTeamsByLead[r.profile_id] ||= []).push(r.team_id); });
  if (profErr) return showError(els.teamsErrorBox, profErr);
  if (teamsErr) return showError(els.teamsErrorBox, teamsErr);
  tempPasswordsByMemberId = {};
  (tempPwData || []).forEach((row) => {
    tempPasswordsByMemberId[row.profile_id] = row.temp_password;
  });

  const everyone = profiles || [];
  customTeams = teamsData || [];

  // Recompute from the freshly-loaded data (not the possibly-stale session
  // profile) so an admin who just got promoted/demoted sees the +/edit
  // controls appear/disappear without having to reload the whole page.
  const me = everyone.find((m) => m.id === profile.id);
  isAdmin = me?.role === "admin";

  // Who the Teams popup shows: admins see everyone; a team lead sees their own team plus the admins;
  // interns and independent leads see only the team they're under (never the admins or other teams).
  // (Display only — the profiles table itself stays readable app-wide for names, mailboxes, reports.)
  const myTeams = me ? (me.role === "team_lead" ? leadTeamIds(me) : me.team_id ? [me.team_id] : []) : [];
  allMembers = isAdmin
    ? everyone
    : everyone.filter((m) => {
        if (m.id === profile.id) return true;
        if (me?.role === "team_lead" && m.role === "admin") return true;
        if (m.role === "admin") return false;
        const theirs = m.role === "team_lead" ? leadTeamIds(m) : m.team_id ? [m.team_id] : [];
        return theirs.some((t) => myTeams.includes(t));
      });
  els.teamsAddBtn.classList.toggle("hidden", !isAdmin);
  els.teamsEditBtn.classList.toggle("hidden", !isAdmin);
  if (!isAdmin) editMode = false;

  teamMembersByGroup = {};
  buildGroupDefs().forEach((g) => (teamMembersByGroup[g.key] = []));
  allMembers.forEach((m) => {
    groupKeysForMember(m).forEach((k) => teamMembersByGroup[k]?.push(m));
  });
  // A team's lead (if it has one) always sorts to the top of its box — see
  // memberCardHTML's "is-team-lead" class, which highlights their card's
  // border instead. There's only ever at most one per box (promoting a 2nd
  // swaps the 1st back to intern — see setMemberAsTeamLead below), so this
  // only ever moves at most one row per group; everyone else stays in the
  // alphabetical order the query above already returned.
  Object.keys(teamMembersByGroup).forEach((key) => {
    const members = teamMembersByGroup[key];
    const leadIdx = members.findIndex((m) => m.role === "team_lead");
    if (leadIdx > 0) {
      const [lead] = members.splice(leadIdx, 1);
      members.unshift(lead);
    }
  });
  // The main admin (see js/mainAdmin.js) gets the same top-of-box treatment
  // within the Admins group specifically — the loop above never touches it
  // since none of its members are ever role === "team_lead".
  const adminMembers = teamMembersByGroup[ADMINS_KEY];
  if (adminMembers && mainAdminId) {
    const mainIdx = adminMembers.findIndex((m) => m.id === mainAdminId);
    if (mainIdx > 0) {
      const [main] = adminMembers.splice(mainIdx, 1);
      adminMembers.unshift(main);
    }
  }
  renderTeams();
}

function renderTeams() {
  // Non-admins only get the groups that actually contain someone they're allowed to see.
  const groups = buildGroupDefs().filter((g) => isAdmin || (teamMembersByGroup[g.key] || []).length);
  els.teamsEditBtn.classList.toggle("active", editMode);

  els.teamsWrap.innerHTML = groups
    .map((g) => {
      const members = teamMembersByGroup[g.key] || [];
      const nameHTML =
        editMode && !g.locked
          ? `<span class="team-group-name renamable" data-team-id="${g.key}">${escapeHtml(g.label)}</span>`
          : `<span class="team-group-name">${escapeHtml(g.label)}</span>`;
      // Open/closed state persists across re-renders (entering/exiting edit
      // mode, drag-and-drop, renames, etc.) via closedGroupKeys — a group is
      // only closed if the user explicitly collapsed it (see the
      // accordion-header click handler below). Groups never touched (or
      // newly created) default to open. Opening the Teams popup fresh always
      // clears closedGroupKeys first (see els.menuTeamsBtn's click handler).
      return `
      <div class="accordion-section team-group ${closedGroupKeys.has(g.key) ? "" : "open"}" data-group="${g.key}">
        <div class="accordion-header">
          <span class="team-group-name-wrap">${nameHTML} <span class="team-group-count">(${members.length})</span></span>
          <div class="accordion-header-right">
            ${editMode && !g.locked ? `<button type="button" class="team-trash-btn" data-team-id="${g.key}" title="Delete team">&#128465;</button>` : ""}
            <span class="chevron">&#9662;</span>
          </div>
        </div>
        <div class="accordion-body team-group-body">
          ${
            members.length
              ? `<div class="team-member-list">${members.map((m) => memberCardHTML(m, g.key)).join("")}</div>`
              : `<div class="empty-state">No one here yet.</div>`
          }
        </div>
      </div>`;
    })
    .join("");

  els.teamsWrap.querySelectorAll(".accordion-header").forEach((header) => {
    header.addEventListener("click", (e) => {
      if (e.target.closest(".team-group-name.renamable") || e.target.closest(".team-trash-btn")) return;
      const section = header.parentElement;
      const nowOpen = section.classList.toggle("open");
      const key = section.dataset.group;
      if (key) {
        if (nowOpen) closedGroupKeys.delete(key);
        else closedGroupKeys.add(key);
      }
    });
  });

  els.teamsWrap.querySelectorAll(".team-group-name.renamable").forEach((nameEl) => {
    nameEl.addEventListener("click", (e) => {
      e.stopPropagation();
      startRenameTeam(nameEl);
    });
  });
  els.teamsWrap.querySelectorAll(".team-trash-btn[data-team-id]").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      handleDeleteTeam(btn.dataset.teamId);
    });
  });

  els.teamsWrap.querySelectorAll(".team-member-card").forEach((card) => {
    const memberId = card.dataset.memberId;
    card.addEventListener("click", () => {
      if (memberDragState.suppressClick) {
        memberDragState.suppressClick = false;
        return;
      }
      // While editMode is on, the card's right side shows a delete-account
      // trash icon instead of the contact-actions icons — expanding phone/
      // email here would just have to be immediately collapsed again to see
      // that icon, so the expand/collapse gesture is disabled for the
      // duration of edit mode instead.
      if (editMode) return;
      const member = allMembers.find((m) => m.id === memberId);
      if (member) toggleMemberDetail(card, member);
    });
    if (isAdmin) wireMemberDrag(card, memberId);
  });

  els.teamsWrap.querySelectorAll(".position-toggle").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePositionMenu(el);
    });
  });
  els.teamsWrap.querySelectorAll(".position-option").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = btn.closest(".position-menu");
      const memberId = menu.dataset.memberId;
      const role = btn.dataset.role; // "intern" | "independent_lead" | "team_lead" | "admin"

      if (role === "admin") {
        moveMemberToGroup(memberId, ADMINS_KEY);
        return;
      }
      if (role === "team_lead") {
        setMemberAsTeamLead(memberId);
        return;
      }
      if (role === "independent_lead") {
        const member = allMembers.find((m) => m.id === memberId);
        if (member?.role === "admin") {
          // Same as demoting an admin to intern: no "previous team", so they go to Unassigned, now as an
          // independent lead (a position, not a team).
          setMemberRoleAndTeam(memberId, "independent_lead", null);
        } else {
          setMemberRoleInPlace(memberId, "independent_lead");
        }
        return;
      }
      // role === "intern"
      const member = allMembers.find((m) => m.id === memberId);
      if (member?.role === "admin") {
        // No "previous team" to return an admin to — send them to
        // Unassigned interns, same as always.
        moveMemberToGroup(memberId, UNASSIGNED_KEY);
      } else {
        // Demoting a team lead (or clicking "Intern" on a plain intern,
        // a no-op) keeps them in their current team box.
        demoteTeamLeadInPlace(memberId);
      }
    });
  });
  els.teamsWrap.querySelectorAll(".lead-leave-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      removeLeadFromTeam(btn.dataset.memberId, btn.dataset.teamId);
    });
  });
  els.teamsWrap.querySelectorAll(".member-trash-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      handleDeleteAccount(btn.dataset.memberId, btn.dataset.memberName);
    });
  });
  els.teamsWrap.querySelectorAll(".temp-pw-toggle-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const wrap = btn.closest(".team-member-card-wrap");
      toggleTempPasswordReveal(wrap, btn.dataset.memberId);
    });
  });

  stopContactActionPropagation(els.teamsWrap);
}

function memberCardHTML(m, groupKey) {
  const isMemberAdmin = m.role === "admin";
  // A team lead shown in a team that is not their primary one (they lead it as an extra team).
  const isExtraInstance = m.role === "team_lead" && !!groupKey && groupKey !== groupKeyForMember(m) && customTeams.some((t) => t.id === groupKey);
  const leadsSeveral = m.role === "team_lead" && leadTeamIds(m).length > 1;
  const positionLabel = isExtraInstance ? "Team lead (also leads this team)" : memberPositionLabel(m);
  const positionHTML = isAdmin && !isExtraInstance
    ? `
    <div class="mc-sub-wrap">
      <span class="mc-sub position-toggle" data-member-id="${m.id}">${escapeHtml(positionLabel)}</span>
      <div class="position-menu hidden" data-member-id="${m.id}">
        <button type="button" class="position-option" data-role="intern">Intern</button>
        <button type="button" class="position-option" data-role="independent_lead">Independent lead</button>
        <button type="button" class="position-option" data-role="team_lead">Team lead</button>
        <button type="button" class="position-option" data-role="admin">Admin</button>
      </div>
    </div>`
    : `<div class="mc-sub">${escapeHtml(positionLabel)}</div>`;

  const leaveBtn = editMode && leadsSeveral && groupKey
    ? `<button type="button" class="team-trash-btn lead-leave-btn" data-member-id="${m.id}" data-team-id="${groupKey}" title="Stop leading this team">&#10005;</button>`
    : "";
  const rightHTML =
    editMode && !isMemberAdmin
      ? `${leaveBtn}${isExtraInstance ? "" : `<button type="button" class="team-trash-btn member-trash-btn" data-member-id="${m.id}" data-member-name="${escapeHtml(m.full_name)}" title="Remove account">&#128465;</button>`}`
      : // Wrapped together (rather than left as two separate flex children of
        // .team-member-card) so the key icon sits directly against the
        // instant-contact icons instead of getting pushed apart by the row's
        // justify-content: space-between.
        `<div class="mc-right-icons">${isAdmin ? keyIconButtonHTML(m.id) : ""}${contactActionIcons({ phone: m.phone, email: m.email })}</div>`;

  const pwRevealed = revealedPasswordMemberIds.has(m.id);
  return `
    <div class="team-member-card-wrap">
      <div class="team-member-card clickable-row ${pwRevealed ? "expanded" : ""} ${m.role === "team_lead" ? "is-team-lead" : ""} ${m.id === mainAdminId ? "is-main-admin" : ""}" data-member-id="${m.id}" data-group-key="${groupKey || ""}">
        <div class="mc-left">
          ${memberAvatarHTML(m)}
          <div class="mc-main">
            <div class="mc-name">${escapeHtml(m.full_name)}</div>
            ${positionHTML}
          </div>
        </div>
        ${rightHTML}
      </div>
      ${pwRevealed ? tempPasswordRevealHTML(m.id) : ""}
    </div>`;
}

// Small photo (or initials, if none uploaded) shown left of each member's
// name in Teams — see the "profile picture" feature in js/profile.js's own
// avatar upload above. Purely cosmetic, no click behavior of its own.
function memberAvatarHTML(m) {
  if (m.avatar_url) {
    return `<div class="mc-avatar"><img src="${m.avatar_url}" alt="" /></div>`;
  }
  return `<div class="mc-avatar">${escapeHtml(initials(m.full_name))}</div>`;
}

// Small key-icon button, admin-only — sits directly left of the
// text/call/email instant-contact icons (and stays put, at the top-right of
// the card, once the card is expanded to show phone/email — see
// toggleMemberDetail, which only removes the .contact-actions cluster, not
// this button). Clicking it reveals/hides the employee's stored temp
// password directly below the card (see toggleTempPasswordReveal).
const KEY_ICON_SVG =
  '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="7.5" cy="15.5" r="5.5"/><path d="m21 2-9.6 9.6"/><path d="m15.5 7.5 3 3L22 7l-3-3"/></svg>';

function keyIconButtonHTML(memberId) {
  return `<button type="button" class="contact-action-btn temp-pw-toggle-btn" data-member-id="${memberId}" title="Show temp password">${KEY_ICON_SVG}</button>`;
}

function tempPasswordRevealHTML(memberId) {
  const pw = tempPasswordsByMemberId[memberId];
  return `
    <div class="temp-pw-reveal" data-member-id="${memberId}">
      <span class="temp-pw-label">Temp password:</span>
      <span class="temp-pw-value">${pw ? escapeHtml(pw) : "Not on record"}</span>
    </div>`;
}

// Toggles the temp-password reveal block for one member card. Kept in sync
// with revealedPasswordMemberIds so it survives a full renderTeams() re-render
// (e.g. toggling edit mode) the same way closedGroupKeys does for accordions.
function toggleTempPasswordReveal(wrap, memberId) {
  const existing = wrap.querySelector(".temp-pw-reveal");
  if (existing) {
    existing.remove();
    revealedPasswordMemberIds.delete(memberId);
  } else {
    revealedPasswordMemberIds.add(memberId);
    wrap.insertAdjacentHTML("beforeend", tempPasswordRevealHTML(memberId));
  }
  updateCardCornerSquaring(wrap);
}

// Tapping a team member's rectangle used to open a separate centered popup
// for their phone/email — but that popup rendered behind the Teams
// full-screen modal (a lower z-index than .fullscreen-modal), so it looked
// like it "pulled up underneath" the Teams view. Replaced with an inline
// expand: the phone/email rows (each with its own instant-contact icons,
// aligned with that row) appear directly below the tapped card, pushing the
// rest of the list down; tapping the same card again collapses them back.
// This mutates the DOM directly (rather than re-rendering the whole
// #teamsWrap via renderTeams()) so expanding/collapsing a card never
// resets which team-group accordions happen to be open.
// Squares off the card's bottom corners whenever ANYTHING is showing flush
// underneath it (phone/email detail, temp-password reveal, or both) so there's
// never a visible rounded corner poking out above a flush-attached block.
function updateCardCornerSquaring(wrap) {
  const card = wrap.querySelector(".team-member-card");
  if (!card) return;
  const hasBelow = wrap.querySelector(".team-member-detail") || wrap.querySelector(".temp-pw-reveal");
  card.classList.toggle("expanded", !!hasBelow);
}

function toggleMemberDetail(card, member) {
  const wrap = card.closest(".team-member-card-wrap");
  const existingDetail = wrap.querySelector(".team-member-detail");
  if (existingDetail) {
    existingDetail.remove();
    if (!card.querySelector(".contact-actions")) {
      // Restore into .mc-right-icons (the wrapper the key icon also lives
      // in — see memberCardHTML) rather than appending straight onto `card`,
      // so the row goes back to exactly two flex children (name + icons)
      // instead of three.
      const iconsWrap = card.querySelector(".mc-right-icons") || card;
      iconsWrap.insertAdjacentHTML("beforeend", contactActionIcons({ phone: member.phone, email: member.email }));
      stopContactActionPropagation(card);
    }
    updateCardCornerSquaring(wrap);
    return;
  }
  const iconsSlot = card.querySelector(".contact-actions");
  if (iconsSlot) iconsSlot.remove();
  // Calendly link only for a team lead or the main admin (see mainAdminId
  // above) — the only two roles an intro call can actually route to (same
  // gate already used for the signed-in user's own profile header, see
  // showsCalendly above) — so interns can see the schedule they'd actually
  // be booking into, without cluttering every other member's card with an
  // empty row.
  const showsCalendly = member.role === "team_lead" || member.role === "independent_lead" || member.id === mainAdminId;
  wrap.insertAdjacentHTML(
    "beforeend",
    `<div class="team-member-detail">
      ${memberDetailRow("Phone number", member.phone, "phone")}
      ${memberDetailRow("Email", member.email, "email")}
      ${showsCalendly ? memberDetailRow("Calendly", member.calendly_link, "calendly") : ""}
    </div>`
  );
  wireTapCopy(wrap);
  stopContactActionPropagation(wrap);
  updateCardCornerSquaring(wrap);
}

// Briefly shows "Copied" next to a value after tapping it copies it — same
// lightweight pattern as the call-notes "Saved" indicator on Dials. Used to
// be a 500ms long-press/hold before copying; a plain tap is faster and less
// surprising (a hold no longer does anything special here).
function wireTapCopy(container) {
  container.querySelectorAll(".copyable").forEach((el) => {
    el.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(el.dataset.copy || "");
        const toast = el.parentElement.querySelector(".copy-toast");
        if (toast) {
          toast.classList.remove("hidden");
          setTimeout(() => toast.classList.add("hidden"), 1200);
        }
      } catch {
        // Clipboard access can fail (permissions, insecure context, etc.)
        // — silently ignore, nothing to fall back to here.
      }
    });
  });
}

// `kind` "phone"/"email" get the usual instant-contact icons (see
// contactActionIcons); "calendly" isn't a contact method — it gets a single
// open-in-a-new-tab link instead, reusing the same "open" icon already used
// for each row in the Links popup (see LINK_ACTION_ICONS below) rather than
// inventing a new one just for this.
function memberDetailRow(label, value, kind) {
  const v = value ? String(value) : "";
  const actionHTML = !v
    ? ""
    : kind === "calendly"
    ? `<div class="contact-actions"><a class="contact-action-btn" href="${escapeHtml(v)}" target="_blank" rel="noopener" title="Open Calendly">${LINK_ACTION_ICONS.open}</a></div>`
    : contactActionIcons(kind === "phone" ? { phone: v } : { email: v });
  // .rf-value-row's shared align-items:center (see css/style.css) is fine
  // for phone/email, which never wrap — a Calendly URL is long enough that
  // it regularly does, which left the open-icon vertically centered against
  // the whole wrapped block instead of level with the value's first line.
  // Scoped to just this row (not the shared class, which every other
  // readonly-field's phone/email row in the app also uses) via flex-start.
  const outerRowStyle = kind === "calendly" ? ' style="align-items:flex-start;"' : "";
  return `
    <div class="readonly-field">
      <div class="rf-label">${escapeHtml(label)}</div>
      <div class="rf-value-row"${outerRowStyle}>
        <div class="rf-value-row" style="gap:8px;">
          <div class="rf-value ${v ? "copyable" : "empty"}" ${v ? `data-copy="${escapeHtml(v)}"` : ""}>${v ? escapeHtml(v) : "Not provided"}</div>
          <span class="copy-toast hidden">Copied</span>
        </div>
        ${actionHTML}
      </div>
    </div>`;
}

// ---------------------------------------------------------------------------
// Position toggle ("Intern"/"Admin" under a name) — admin-only. Clicking it
// opens a tiny 2-option dropdown right below (same look/positioning family
// as the dial-status-menu in js/dials.js); picking one calls
// moveMemberToGroup with the same logic a drag-drop into the Admins or
// Unassigned interns box would use.
// ---------------------------------------------------------------------------
function closeAllPositionMenus() {
  els.teamsWrap.querySelectorAll(".position-menu").forEach((m) => m.classList.add("hidden"));
}

function togglePositionMenu(toggleEl) {
  const menu = toggleEl.parentElement.querySelector(".position-menu");
  if (!menu) return;
  const opening = menu.classList.contains("hidden");
  closeAllPositionMenus();
  if (opening) {
    // .position-menu is position:fixed (see style.css) so it isn't clipped by
    // the accordion section's overflow:hidden — compute its on-screen
    // position here instead of relying on CSS top/left, which only work
    // relative to an offset-parent for position:absolute.
    const rect = toggleEl.getBoundingClientRect();
    menu.classList.remove("hidden");
    const menuRect = menu.getBoundingClientRect();
    let left = rect.left;
    if (left + menuRect.width > window.innerWidth - 8) left = window.innerWidth - 8 - menuRect.width;
    menu.style.left = `${Math.max(8, left)}px`;
    menu.style.top = `${rect.bottom + 4}px`;
  }
}

document.addEventListener("click", () => closeAllPositionMenus());

// Moves a member into `groupKey` (either ADMINS_KEY, UNASSIGNED_KEY, or a
// custom team's id) — shared by the position dropdown's Admin/Intern options
// and the drag-drop gesture below. Moving into Admins always sets
// role='admin'; moving anywhere else sets role='intern' (an admin dragged out
// becomes a plain intern again, per spec) — except an independent lead keeps
// their role when moved to another team — plus that destination's team_id. Team lead promotion itself is NOT done through this
// function — see setMemberAsTeamLead/demoteTeamLeadInPlace below, which
// change role without moving anyone between boxes.
async function moveMemberToGroup(memberId, groupKey) {
  const member = allMembers.find((m) => m.id === memberId);
  // A team lead dragged into another real team doesn't leave their team(s): they ALSO lead the new one, shown in
  // both boxes, and everyone on every team they lead is theirs to see. (A lead with no team yet takes the normal path.)
  if (member?.role === "team_lead" && member.team_id && groupKey !== ADMINS_KEY && groupKey !== UNASSIGNED_KEY) {
    if (leadTeamIds(member).includes(groupKey)) return renderTeams();
    const { error } = await supabase.from("team_lead_teams").insert({ profile_id: memberId, team_id: groupKey });
    if (error) return showError(els.teamsErrorBox, error);
    await loadTeams();
    return;
  }
  // Anywhere else (Admins, Unassigned) the move is a full one: extra teams go.
  const clearErr = await clearExtraTeams(memberId);
  if (clearErr) return showError(els.teamsErrorBox, clearErr);
  let updates;
  if (groupKey === ADMINS_KEY) {
    updates = { role: "admin" };
  } else {
    // An independent lead moved to a different team (or Unassigned) keeps
    // that role — they just sit with that team's interns until someone
    // switches their position. Everyone else dragged out becomes a plain
    // intern again, as before.
    updates = {
      role: member?.role === "independent_lead" ? "independent_lead" : "intern",
      team_id: groupKey === UNASSIGNED_KEY ? null : groupKey,
    };
  }
  const { error } = await supabase.from("profiles").update(updates).eq("id", memberId);
  if (error) return showError(els.teamsErrorBox, error);
  await loadTeams();
  // A move can leave either the source or destination team box down to (or
  // up to) exactly one member — re-check every team box for the "sole
  // account auto-becomes team lead" rule. No exclusion here: that exception
  // only applies to the explicit "switch this team lead back to intern"
  // action below, not to an ordinary move/drag.
  await applyAutoPromotion(null);
}

// Promotes memberId to team lead. Only valid for someone already inside a
// real (non-virtual) team box — Admins and Unassigned interns are rejected
// with an inline error, per spec ("they have to be in a box that is not
// admins or unassigned interns to be made a team lead"). If that box already
// has a different team lead, the two swap places: the existing lead reverts
// to intern (in place, same box — not moved anywhere).
async function setMemberAsTeamLead(memberId) {
  const member = allMembers.find((m) => m.id === memberId);
  if (!member) return;
  const groupKey = groupKeyForMember(member);
  if (groupKey === ADMINS_KEY || groupKey === UNASSIGNED_KEY) {
    showError(els.teamsErrorBox, new Error("Only accounts inside a team box can be made team lead."));
    return;
  }
  const boxmates = teamMembersByGroup[groupKey] || [];
  const existingLead = boxmates.find((m) => m.id !== memberId && m.role === "team_lead" && m.team_id === groupKey);
  if (existingLead) {
    await clearExtraTeams(existingLead.id);
    const { error: demoteErr } = await supabase.from("profiles").update({ role: "intern" }).eq("id", existingLead.id);
    if (demoteErr) return showError(els.teamsErrorBox, demoteErr);
  }
  const { error } = await supabase.from("profiles").update({ role: "team_lead" }).eq("id", memberId);
  if (error) return showError(els.teamsErrorBox, error);
  await loadTeams();
}

// Sets role and team together (an admin turned independent lead lands in Unassigned with that role).
async function setMemberRoleAndTeam(memberId, role, teamId) {
  const clearErr = await clearExtraTeams(memberId);
  if (clearErr) return showError(els.teamsErrorBox, clearErr);
  const { error } = await supabase.from("profiles").update({ role, team_id: teamId }).eq("id", memberId);
  if (error) return showError(els.teamsErrorBox, error);
  await loadTeams();
}

// Switches just the role (no box change) — used by the position dropdown's
// "Independent lead" option for someone already sitting in a team.
async function setMemberRoleInPlace(memberId, role) {
  const clearErr = await clearExtraTeams(memberId);
  if (clearErr) return showError(els.teamsErrorBox, clearErr);
  const { error } = await supabase.from("profiles").update({ role }).eq("id", memberId);
  if (error) return showError(els.teamsErrorBox, error);
  await loadTeams();
  await applyAutoPromotion(memberId);
}

// Demoting an admin via the position dropdown's "Intern" option has always
// meant "send to Unassigned interns as a plain intern" (moveMemberToGroup,
// above) — Admins is a virtual group with no team_id of its own to fall back
// to. Demoting a team lead is different: they stay exactly where they are,
// only their role changes (see moveMemberToGroup's own comment for why this
// needs to be a separate function rather than reusing it).
async function demoteTeamLeadInPlace(memberId) {
  const clearErr = await clearExtraTeams(memberId);
  if (clearErr) return showError(els.teamsErrorBox, clearErr);
  const { error } = await supabase.from("profiles").update({ role: "intern" }).eq("id", memberId);
  if (error) return showError(els.teamsErrorBox, error);
  await loadTeams();
  // "...unless they are switched back to an intern" — this action IS that
  // explicit switch-back, so this member specifically is excluded from
  // immediately being auto-re-promoted even though they're likely still
  // alone in their box. Anything else that later changes that box's
  // membership runs applyAutoPromotion() with no exclusion, so they're fair
  // game to be auto-promoted again after that.
  await applyAutoPromotion(memberId);
}

// Takes a team lead off one of the teams they lead (they keep the others). If it was their primary team, one of
// the extra teams becomes the primary.
async function removeLeadFromTeam(memberId, teamId) {
  const member = allMembers.find((m) => m.id === memberId);
  if (!member) return;
  const teams = leadTeamIds(member);
  if (teams.length <= 1) {
    showError(els.teamsErrorBox, new Error("A team lead needs at least one team. Use the position menu to change their role."));
    return;
  }
  if (teamId === member.team_id) {
    const next = teams.find((t) => t !== teamId);
    const { error } = await supabase.from("profiles").update({ team_id: next }).eq("id", memberId);
    if (error) return showError(els.teamsErrorBox, error);
    const { error: delErr } = await supabase.from("team_lead_teams").delete().eq("profile_id", memberId).eq("team_id", next);
    if (delErr) return showError(els.teamsErrorBox, delErr);
  } else {
    const { error } = await supabase.from("team_lead_teams").delete().eq("profile_id", memberId).eq("team_id", teamId);
    if (error) return showError(els.teamsErrorBox, error);
  }
  await loadTeams();
}

// "If there is only one account in a box they are automatically set to a
// team lead" — checked after every operation that can change a custom team
// box's membership or headcount (promotion swaps don't change headcount, so
// they don't call this). excludeMemberId (see demoteTeamLeadInPlace above)
// skips re-promoting whoever was just explicitly demoted in this same
// action.
async function applyAutoPromotion(excludeMemberId) {
  let changed = false;
  for (const team of customTeams) {
    const members = teamMembersByGroup[team.id] || [];
    if (members.length === 1) {
      const only = members[0];
      // An independent lead alone in a box keeps their role ("the role stays
      // the same unless switched") — auto-promotion only applies to interns.
      if (only.id !== excludeMemberId && only.role === "intern") {
        const { error } = await supabase.from("profiles").update({ role: "team_lead" }).eq("id", only.id);
        if (!error) changed = true;
      }
    }
  }
  if (changed) await loadTeams();
}

// ---------------------------------------------------------------------------
// Hold-and-drag a member card into a different team box (admin-only). Same
// long-press-then-drag shape as the dial-tab reorder gesture in js/dials.js —
// a timer distinguishes a hold from a normal tap, then a floating "ghost"
// clone follows the pointer and whichever accordion section it's currently
// over is highlighted as the drop target.
// ---------------------------------------------------------------------------
const LONG_PRESS_MS = 350;
// How far the pointer can drift during the long-press hold before it's
// treated as a scroll/tap instead of a drag-start. 10px was tight enough
// that ordinary hand tremor during the 350ms hold (especially on a phone)
// would silently cancel the long-press before it ever fired — the #1 way
// this gesture "just didn't work" without any visible error. Widened to
// 18px; still well short of DRAG_MIN_MOVE_PX-scale intentional movement.
const DRAG_CANCEL_PX = 18;

const memberDragState = {
  active: false,
  memberId: null,
  startX: 0,
  startY: 0,
  timer: null,
  ghost: null,
  dropTarget: null,
  suppressClick: false,
};

function cancelMemberLongPressTimer() {
  if (memberDragState.timer) {
    clearTimeout(memberDragState.timer);
    memberDragState.timer = null;
  }
}

// While a card is held, the popup scrolls itself when the pointer nears its top or bottom edge, so a card can be
// dropped into ANY team box and not just the ones already on screen (long lists of teams are taller than the screen).
function scrollContainerFor(el) {
  for (let n = el; n && n !== document.body && n !== document.documentElement; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === "auto" || oy === "scroll") && n.scrollHeight > n.clientHeight + 1) return n;
  }
  return document.scrollingElement || document.documentElement;
}
function startDragAutoScroll() {
  stopDragAutoScroll();
  const EDGE = 100, MAX = 26;
  const tick = () => {
    if (!memberDragState.active) return;
    const y = memberDragState.lastY;
    if (y != null) {
      const box = scrollContainerFor(els.teamsWrap);
      const isRoot = box === document.scrollingElement || box === document.documentElement;
      const top = isRoot ? 0 : box.getBoundingClientRect().top;
      const bottom = isRoot ? window.innerHeight : box.getBoundingClientRect().bottom;
      let dy = 0;
      if (y < top + EDGE) dy = -Math.min(MAX, ((top + EDGE - y) / EDGE) * MAX);
      else if (y > bottom - EDGE) dy = Math.min(MAX, ((y - (bottom - EDGE)) / EDGE) * MAX);
      if (dy) {
        const before = box.scrollTop;
        box.scrollTop += dy;
        // The boxes moved under the held card: work out the new drop target without waiting for the pointer.
        if (box.scrollTop !== before) moveMemberDragGhost({ clientX: memberDragState.lastX, clientY: y });
      }
    }
    memberDragState.scrollRaf = requestAnimationFrame(tick);
  };
  memberDragState.scrollRaf = requestAnimationFrame(tick);
}
function stopDragAutoScroll() {
  if (memberDragState.scrollRaf) cancelAnimationFrame(memberDragState.scrollRaf);
  memberDragState.scrollRaf = null;
}

function startMemberDragVisuals(card, e) {
  memberDragState.active = true;
  memberDragState.lastX = e.clientX;
  memberDragState.lastY = e.clientY;
  startDragAutoScroll();
  // Force every group open so there's always somewhere visible to drop into,
  // even if that group was collapsed when the drag started.
  els.teamsWrap.querySelectorAll(".accordion-section").forEach((sec) => sec.classList.add("open"));

  const rect = card.getBoundingClientRect();
  const ghost = card.cloneNode(true);
  ghost.classList.add("team-drag-ghost");
  ghost.style.width = `${rect.width}px`;
  ghost.style.left = `${rect.left}px`;
  ghost.style.top = `${rect.top}px`;
  document.body.appendChild(ghost);
  memberDragState.ghost = ghost;
  memberDragState.offsetX = e.clientX - rect.left;
  memberDragState.offsetY = e.clientY - rect.top;

  card.closest(".team-member-card-wrap").classList.add("dragging-source");
}

// Area (px^2) that two DOMRects overlap by — 0 if they don't touch at all.
function rectOverlapArea(a, b) {
  const w = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const h = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return w * h;
}

function moveMemberDragGhost(e) {
  if (!memberDragState.ghost) return;
  memberDragState.lastX = e.clientX;
  memberDragState.lastY = e.clientY;
  memberDragState.ghost.style.left = `${e.clientX - memberDragState.offsetX}px`;
  memberDragState.ghost.style.top = `${e.clientY - memberDragState.offsetY}px`;

  els.teamsWrap.querySelectorAll(".accordion-section.drag-over").forEach((sec) => sec.classList.remove("drag-over"));

  // Whichever team/admin/unassigned box the ghost currently overlaps MOST
  // (by area) is the drop target — not just whatever's directly under the
  // pointer/finger tip, so a card that's mostly over one box but with the
  // pointer itself briefly crossing into a neighbor's edge still drops where
  // it visually looks like it's going. No overlap at all -> no drop target,
  // which snaps the card back to its original box on release.
  const ghostRect = memberDragState.ghost.getBoundingClientRect();
  const ghostCenterX = (ghostRect.left + ghostRect.right) / 2;
  const ghostCenterY = (ghostRect.top + ghostRect.bottom) / 2;
  let best = null;
  let bestArea = 0;
  let nearest = null;
  let nearestDist = Infinity;
  els.teamsWrap.querySelectorAll(".accordion-section.team-group").forEach((sec) => {
    const rect = sec.getBoundingClientRect();
    const area = rectOverlapArea(ghostRect, rect);
    if (area > bestArea) {
      bestArea = area;
      best = sec;
    }
    // Fallback candidate for when the ghost doesn't land squarely on any
    // section at all (a fast drag, or a drop right in the ~12px gap
    // between two accordion boxes — see .accordion-section's margin-bottom)
    // — distance from the ghost's center to the section's nearest edge, 0
    // if the center is already inside it.
    const dx = Math.max(rect.left - ghostCenterX, 0, ghostCenterX - rect.right);
    const dy = Math.max(rect.top - ghostCenterY, 0, ghostCenterY - rect.bottom);
    const dist = Math.hypot(dx, dy);
    if (dist < nearestDist) {
      nearestDist = dist;
      nearest = sec;
    }
  });
  // No section directly overlapped (best stayed null) but something's close
  // by (within ~40px, generous enough for the inter-section gap but not so
  // wide it grabs a target from across the popup) — use that instead of
  // silently dropping the gesture. This is the fix for drops that landed in
  // the gap between boxes visually looking right but doing nothing.
  const target = best || (nearest && nearestDist <= 40 ? nearest : null);
  if (target) target.classList.add("drag-over");
  memberDragState.dropTarget = target ? target.dataset.group : null;
}

function endMemberDrag(card) {
  stopDragAutoScroll();
  // Defensive: if anything forced a re-render mid-drag (unlikely in normal
  // use, but this used to throw and leave the gesture visibly "stuck" —
  // ghost still on screen, card unresponsive — if `card` had been detached
  // from the DOM in the meantime), a stale pointer-capture release should
  // never itself crash the cleanup that's supposed to unstick things.
  try {
    if (memberDragState.pointerId != null && card.releasePointerCapture && card.hasPointerCapture && card.hasPointerCapture(memberDragState.pointerId)) {
      card.releasePointerCapture(memberDragState.pointerId);
    }
  } catch {
    // ignore — already released, or the element's gone
  }
  if (memberDragState.ghost) {
    memberDragState.ghost.remove();
    memberDragState.ghost = null;
  }
  const wrap = card.closest(".team-member-card-wrap");
  if (wrap) wrap.classList.remove("dragging-source");
  els.teamsWrap.querySelectorAll(".accordion-section.drag-over").forEach((sec) => sec.classList.remove("drag-over"));
}

function wireMemberDrag(card, memberId) {
  card.addEventListener("pointerdown", (e) => {
    // Ignore drags started from the position toggle, contact-action icons,
    // or the delete-account trash button — those have their own click
    // behavior already wired above.
    if (
      e.target.closest(".position-toggle") ||
      e.target.closest(".position-menu") ||
      e.target.closest(".contact-action-btn") ||
      e.target.closest(".member-trash-btn") ||
      e.target.closest(".lead-leave-btn") ||
      e.target.closest(".temp-pw-reveal")
    ) {
      return;
    }
    memberDragState.memberId = memberId;
    memberDragState.pointerId = e.pointerId;
    memberDragState.startX = e.clientX;
    memberDragState.startY = e.clientY;
    memberDragState.active = false;
    cancelMemberLongPressTimer();
    memberDragState.timer = setTimeout(() => {
      // Route all subsequent pointer events for this pointer to `card`
      // regardless of what element is physically under it — without this,
      // once the finger/mouse moves off the card's own bounds (exactly what
      // happens when dragging it into a different team box), the browser
      // stops sending pointermove/pointerup here and the drag "gets stuck".
      if (card.setPointerCapture) card.setPointerCapture(e.pointerId);
      startMemberDragVisuals(card, e);
    }, LONG_PRESS_MS);
  });

  card.addEventListener("pointermove", (e) => {
    if (memberDragState.memberId !== memberId) return;
    if (!memberDragState.active) {
      const dx = e.clientX - memberDragState.startX;
      const dy = e.clientY - memberDragState.startY;
      if (Math.sqrt(dx * dx + dy * dy) > DRAG_CANCEL_PX) cancelMemberLongPressTimer();
      return;
    }
    e.preventDefault();
    moveMemberDragGhost(e);
  });

  const endDrag = async () => {
    cancelMemberLongPressTimer();
    if (memberDragState.memberId !== memberId) return;
    const wasActive = memberDragState.active;
    const dropTarget = memberDragState.dropTarget;
    endMemberDrag(card);
    memberDragState.memberId = null;
    memberDragState.active = false;
    memberDragState.dropTarget = null;
    if (wasActive) {
      memberDragState.suppressClick = true;
      const dragged = allMembers.find((m) => m.id === memberId) || {};
      const currentGroup = groupKeyForMember(dragged);
      const alreadyThere = dragged.role === "team_lead" && leadTeamIds(dragged).includes(dropTarget);
      if (dropTarget && dropTarget !== currentGroup && !alreadyThere) {
        await moveMemberToGroup(memberId, dropTarget);
      } else {
        renderTeams();
      }
    }
  };
  card.addEventListener("pointerup", endDrag);
  card.addEventListener("pointercancel", endDrag);
}

// ---------------------------------------------------------------------------
// Rename a custom team — click its name while editMode is on. "Admins" and
// "Unassigned interns" never get the renamable class (see renderTeams), so
// this is never reachable for them. Same input-swap pattern as
// startRenameTab() in js/dials.js.
// ---------------------------------------------------------------------------
function startRenameTeam(nameEl) {
  const teamId = nameEl.dataset.teamId;
  const team = customTeams.find((t) => t.id === teamId);
  if (!team) return;
  const input = document.createElement("input");
  input.className = "dial-tab-rename-input";
  input.value = team.name;
  nameEl.replaceWith(input);
  input.focus();
  input.select();
  let committed = false;
  const commit = async () => {
    if (committed) return;
    committed = true;
    const newName = input.value.trim();
    if (newName && newName !== team.name) {
      const { error } = await supabase.from("teams").update({ name: newName }).eq("id", team.id);
      if (error) showError(els.errorBox, error);
    }
    await loadTeams();
  };
  input.addEventListener("blur", commit);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") input.blur();
    if (e.key === "Escape") {
      input.value = team.name;
      input.blur();
    }
  });
}

// Deleting a team just deletes the row — profiles.team_id references
// teams(id) ON DELETE SET NULL (see supabase/schema.sql), so every member in
// it automatically falls back to Unassigned interns with no extra query
// needed here.
function handleDeleteTeam(teamId) {
  openConfirmModal(els.confirmDeleteTeamModal, "confirmDeleteTeamYesBtn", "confirmDeleteTeamNoBtn", async () => {
    const { error } = await supabase.from("teams").delete().eq("id", teamId);
    if (error) return showError(els.errorBox, error);
    await loadTeams();
  });
}

// Removing an account calls the admin-delete-account Edge Function (needs
// the service-role key to actually delete the auth user — see
// supabase/functions/admin-delete-account) which reassigns every client/dial
// the departing user owned to whichever admin is signed in right now, then
// deletes their auth user (cascading their profile row).
function handleDeleteAccount(memberId, memberName) {
  const textEl = document.querySelector("#confirmDeleteAccountModal .help-text");
  if (textEl) {
    const who = memberName ? `${memberName}'s` : "Their";
    const say = (mail) => { textEl.textContent = `${who} clients, dials and email sequence work will be reassigned to you. ${mail} This cannot be undone.`; };
    say("Their email accounts are removed with the account, and so is any email already queued from them.");
    supabase.from("email_accounts").select("id", { count: "exact", head: true }).eq("owner_id", memberId).then(({ count, error }) => {
      if (error || count == null) return;
      say(count ? `Their ${count} email account${count === 1 ? "" : "s"} will be removed with the account, and so will any email queued from ${count === 1 ? "it" : "them"}.` : "They have no email accounts.");
    }).catch(() => {});
  }
  openConfirmModal(els.confirmDeleteAccountModal, "confirmDeleteAccountYesBtn", "confirmDeleteAccountNoBtn", async () => {
    const { data, error } = await supabase.functions.invoke("admin-delete-account", {
      body: { user_id: memberId },
    });
    if (error || data?.error) return showError(els.teamsErrorBox, error || new Error(data.error));
    await loadTeams();
    // Removing an account can leave its old team box down to exactly one
    // member — re-run the "sole account auto-becomes team lead" check.
    await applyAutoPromotion(null);
  });
}

// ---------------------------------------------------------------------------
// "+" popup (Account / Team) — shown right under the + icon, dismissed by
// clicking anywhere else (same escape-the-clip fixed-position pattern as
// js/dials.js's categories submenu).
// ---------------------------------------------------------------------------
function positionTeamsAddMenu() {
  const rect = els.teamsAddBtn.getBoundingClientRect();
  els.teamsAddMenu.style.left = `${Math.max(8, rect.right - 140)}px`;
  els.teamsAddMenu.style.top = `${rect.bottom + 6}px`;
}

els.teamsAddBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  const opening = els.teamsAddMenu.classList.contains("hidden");
  els.teamsAddMenu.classList.toggle("hidden");
  if (opening) positionTeamsAddMenu();
});
document.addEventListener("click", (e) => {
  if (els.teamsAddMenu.classList.contains("hidden")) return;
  if (e.target.closest("#teamsAddMenu") || e.target.closest("#teamsAddBtn")) return;
  els.teamsAddMenu.classList.add("hidden");
});

els.teamsEditBtn.addEventListener("click", () => {
  editMode = !editMode;
  renderTeams();
});

// ---------------------------------------------------------------------------
// Add account (admin-only signup, replaces the old public one on login.html)
// ---------------------------------------------------------------------------
els.teamsAddAccountBtn.addEventListener("click", () => {
  els.teamsAddMenu.classList.add("hidden");
  els.addAccountError.classList.add("hidden");
  els.newAccountEmailError.classList.add("hidden");
  els.newAccountFirstName.value = "";
  els.newAccountLastName.value = "";
  els.newAccountPhone.value = "";
  els.newAccountEmail.value = "";
  els.newAccountPassword.value = "";
  els.addAccountModal.classList.remove("hidden");
  els.newAccountFirstName.focus();
});
els.addAccountCancelBtn.addEventListener("click", () => els.addAccountModal.classList.add("hidden"));

els.addAccountCreateBtn.addEventListener("click", async () => {
  const first_name = els.newAccountFirstName.value.trim();
  const last_name = els.newAccountLastName.value.trim();
  const full_name = `${first_name} ${last_name}`.trim();
  const phone = els.newAccountPhone.value.trim();
  const email = els.newAccountEmail.value.trim();
  const password = els.newAccountPassword.value;
  els.addAccountError.classList.add("hidden");
  els.newAccountEmailError.classList.add("hidden");
  if (!first_name || !last_name || !email || !password) {
    els.addAccountError.textContent = "First name, last name, email, and password are required.";
    els.addAccountError.classList.remove("hidden");
    return;
  }
  els.addAccountCreateBtn.disabled = true;
  const { data, error } = await supabase.functions.invoke("admin-create-account", {
    body: { full_name, phone, email, password },
  });
  els.addAccountCreateBtn.disabled = false;

  // On a non-2xx response, supabase-js's invoke() returns `data: null` and an
  // error object whose `.context` is the raw Response — the JSON body (with
  // our custom `code: "email_exists"` field) has to be read from there
  // instead of `data`.
  let errBody = data && data.error ? data : null;
  if (!errBody && error && error.context && typeof error.context.json === "function") {
    try {
      errBody = await error.context.json();
    } catch {
      errBody = null;
    }
  }

  if (error || errBody?.error) {
    if (errBody?.code === "email_exists") {
      els.newAccountEmailError.classList.remove("hidden");
      return;
    }
    els.addAccountError.textContent = (errBody && errBody.error) || error?.message || "Could not create the account.";
    els.addAccountError.classList.remove("hidden");
    return;
  }
  els.addAccountModal.classList.add("hidden");
  await loadTeams();
});

// ---------------------------------------------------------------------------
// Add team — new box lands right before Unassigned interns (see
// buildGroupDefs(): custom teams are ordered by sort_order, so appending at
// customTeams.length always lands last among teams, i.e. immediately before
// the Unassigned interns box which is always rendered last of all).
// ---------------------------------------------------------------------------
els.teamsAddTeamBtn.addEventListener("click", () => {
  els.teamsAddMenu.classList.add("hidden");
  els.addTeamError.classList.add("hidden");
  els.newTeamNameInput.value = "";
  els.addTeamModal.classList.remove("hidden");
  els.newTeamNameInput.focus();
});
els.addTeamCancelBtn.addEventListener("click", () => els.addTeamModal.classList.add("hidden"));

async function createNewTeam() {
  const name = els.newTeamNameInput.value.trim();
  if (!name) {
    els.addTeamError.textContent = "Please enter a name for the team.";
    els.addTeamError.classList.remove("hidden");
    return;
  }
  const { error } = await supabase.from("teams").insert({ name, sort_order: customTeams.length });
  if (error) {
    els.addTeamError.textContent = error.message;
    els.addTeamError.classList.remove("hidden");
    return;
  }
  els.addTeamModal.classList.add("hidden");
  await loadTeams();
}
els.addTeamCreateBtn.addEventListener("click", createNewTeam);
els.newTeamNameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") createNewTeam();
});

// ---------------------------------------------------------------------------
// "X attempted contacts this week" + 6-week chart. A row is inserted into
// call_status_changes (see updateDialStatus() in js/dials.js) the first time
// a dial moves off its default "Uncontacted" status — this counts how many
// distinct dials this intern has contacted, bucketed into Monday-Sunday weeks.
// ---------------------------------------------------------------------------

function startOfWeek(date) {
  const d = new Date(date);
  const day = d.getDay(); // 0 = Sunday, 1 = Monday, ...
  const diffToMonday = day === 0 ? -6 : 1 - day;
  d.setDate(d.getDate() + diffToMonday);
  d.setHours(0, 0, 0, 0);
  return d;
}

function fmtShortDate(d) {
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

// Weekly quota — also drives the "(N more contacts to reach quota)" /
// "(Quota met)" text under the calls-this-week heading. Sellers only — see
// loadCallsChart(), which skips the quota entirely in Buyers mode (a buyer-
// side intern isn't held to the same 50-cold-calls/week target).
const WEEKLY_QUOTA = 50;

// Picks a "nice" gridline step (1/2/5 x a power of 10) for a given rough
// spacing target, same approach most charting libraries use so the
// gridlines land on round numbers instead of awkward ones.
function niceStep(roughStep) {
  const magnitude = Math.pow(10, Math.floor(Math.log10(roughStep || 1)));
  const residual = roughStep / magnitude;
  let step;
  if (residual > 5) step = 10;
  else if (residual > 2) step = 5;
  else if (residual > 1) step = 2;
  else step = 1;
  return step * magnitude;
}

// targetEl: the .profile-chart element to render into.
// quota: a fixed reference line to always draw (and to guarantee fits on the
// axis), or null/undefined to skip it entirely — used by the Outreach calls
// chart (WEEKLY_QUOTA, Sellers only) but not by the Intro calls chart (no
// quota, either side) or Outreach calls while in Buyers mode (no quota
// either — see loadCallsChart()).
function renderCallsChart(targetEl, weekStarts, counts, quota) {
  const w = 300;
  const h = 150;
  const padX = 18;
  const padTop = 22; // room for the value label above the tallest dot
  const padBottom = 16;
  const plotH = h - padTop - padBottom;

  // A quota line always has to fit on the chart, even in weeks where nobody's
  // close to it yet, so the axis max is never less than the quota (when
  // there is one).
  const rawMax = Math.max(quota || 0, 1, ...counts);
  const step = niceStep(rawMax / 4);
  const axisMax = Math.ceil(rawMax / step) * step;

  const yFor = (v) => padTop + plotH - (v / axisMax) * plotH;

  const stepX = counts.length > 1 ? (w - padX * 2) / (counts.length - 1) : 0;
  const points = counts.map((c, i) => ({
    x: padX + i * stepX,
    y: yFor(c),
  }));
  const pathD = points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(" ");
  const dots = points.map((p) => `<circle class="profile-chart-dot" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3"></circle>`).join("");
  const valueLabels = points
    .map((p, i) => `<text class="profile-chart-value" x="${p.x.toFixed(1)}" y="${(p.y - 7).toFixed(1)}" text-anchor="middle">${counts[i]}</text>`)
    .join("");
  const dateLabels = weekStarts
    .map((ws, i) => `<text class="profile-chart-label" x="${points[i].x.toFixed(1)}" y="${h - 2}" text-anchor="middle">${fmtShortDate(ws)}</text>`)
    .join("");

  // Adaptive gridlines (0, step, 2*step, ... up to axisMax), each with a
  // value label on the left.
  const gridlines = [];
  for (let v = 0; v <= axisMax + 0.001; v += step) {
    const y = yFor(v);
    gridlines.push(`<line class="profile-chart-grid" x1="${padX}" x2="${(w - padX).toFixed(1)}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"></line>`);
    gridlines.push(`<text class="profile-chart-grid-label" x="2" y="${(y + 3).toFixed(1)}">${Math.round(v)}</text>`);
  }

  // Fixed quota reference line, always green, regardless of the data — drawn
  // after the regular gridlines so it sits on top of them. Omitted entirely
  // when there's no quota (the Intro calls tracker, or Outreach calls in
  // Buyers mode).
  const quotaLine = quota
    ? (() => {
        const quotaY = yFor(quota);
        return `<line class="profile-chart-quota-line" x1="${padX}" x2="${(w - padX).toFixed(1)}" y1="${quotaY.toFixed(1)}" y2="${quotaY.toFixed(1)}"></line>`;
      })()
    : "";

  targetEl.innerHTML = `
    <svg viewBox="0 0 ${w} ${h}">
      ${gridlines.join("")}
      ${quotaLine}
      <path class="profile-chart-line" d="${pathD}"></path>
      ${dots}
      ${valueLabels}
      ${dateLabels}
    </svg>
  `;
}

// ids: account id(s) currently in view (see resolveSelectedAccounts).
// quota: 50 for a single account (self or another), or 50 * ids.length when
// viewing multiple accounts at once — see the "50 x number of accounts
// selected" spec for Outreach calls only. null entirely while in Buyers mode
// (see getDealSide() from js/dealSide.js) — the 50-call quota is a sellers-
// only cold-calling target and doesn't apply to buyer-side outreach, so
// Buyers mode shows the plain weekly count with no quota line/text at all.
async function loadCallsChart() {
  const selected = await resolveSelectedAccounts();
  const ids = selected.map((a) => a.id);
  const isBuyerSide = getDealSide() === "buyer";
  const quota = isBuyerSide ? null : WEEKLY_QUOTA * (selected.length > 1 ? selected.length : 1);

  const thisWeekStart = startOfWeek(new Date());
  const weekStarts = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(thisWeekStart);
    d.setDate(d.getDate() - i * 7);
    weekStarts.push(d);
  }
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const startOfTomorrow = new Date(startOfToday);
  startOfTomorrow.setDate(startOfTomorrow.getDate() + 1);

  const cacheKey = `companies_${getDealSide()}_${ids.join(",")}`;
  // One selected account is easy; several (especially "every account", the
  // admin default) can rack up thousands of call_status_changes rows across
  // 6 weeks — well past PostgREST's row cap on a plain .select(), which
  // silently truncates instead of erroring. A truncated fetch was landing on
  // an arbitrary slice of rows and undercounting whichever weeks/accounts
  // got cut off (confirmed: two teams together crossed the row cap and came
  // back exactly as many contacts short as the cap cut off — a single team
  // alone stayed under it and was fine). Counting server-side with `head:
  // true, count: "exact"` avoids ever transferring — or capping — the rows
  // themselves; one exact COUNT(*) per week (plus one for "today") in
  // parallel, only their numbers come back.
  const { counts, todayCount, failed } = await (async () => {
    const bounds = weekStarts.map((ws) => {
      const we = new Date(ws);
      we.setDate(we.getDate() + 7);
      return [ws, we];
    });
    bounds.push([startOfToday, startOfTomorrow]);
    // COMPANIES contacted (distinct dials per bucket), not raw contact attempts — one company called
    // three times, or called and emailed, is still one company. Computed in the database from the
    // same contact log as before, so past weeks change to match.
    const { data, error } = await supabase.rpc("profile_companies_contacted", {
      p_user_ids: ids,
      p_dial_type: getDealSide(),
      p_starts: bounds.map((b) => b[0].toISOString()),
      p_ends: bounds.map((b) => b[1].toISOString()),
    });
    if (error) return { failed: error };
    const byBucket = new Array(bounds.length).fill(0);
    (data || []).forEach((r) => (byBucket[r.bucket - 1] = Number(r.n) || 0));
    return { counts: byBucket.slice(0, weekStarts.length), todayCount: byBucket[bounds.length - 1] };
  })();
  let finalCounts, finalToday;
  if (failed) {
    // say so where the number would be (the red box at the top is easy to miss), with a retry
    const sayFailed = () => {
      els.callsThisWeekText.innerHTML = `Couldn't load this week's count. <button type="button" id="callsRetryBtn" class="inline-retry">Retry</button>`;
      document.getElementById("callsRetryBtn")?.addEventListener("click", () => { els.callsThisWeekText.textContent = "Loading…"; loadCallsChart(); });
    };
    if (!isNetworkError(failed)) { sayFailed(); return; }
    const cached = cacheGet(cacheKey);
    if (!cached) { sayFailed(); return showOfflineNotice(false); }
    finalCounts = cached.counts;
    finalToday = cached.todayCount;
    showOfflineNotice(true);
  } else {
    hideOfflineNotice();
    finalCounts = counts;
    finalToday = todayCount;
    cacheSet(cacheKey, { counts, todayCount });
  }
  const counts_ = finalCounts;
  const thisWeekCount = counts_[counts_.length - 1];
  const todayCount_ = finalToday;

  const quotaHTML = !quota
    ? ""
    : (() => {
        const remaining = quota - thisWeekCount;
        return remaining <= 0
          ? `<div class="profile-quota-status profile-quota-met">(Quota met)</div>`
          : `<div class="profile-quota-status profile-quota-remaining">(${remaining} more ${remaining === 1 ? "company" : "companies"} to reach quota)</div>`;
      })();
  els.callsThisWeekText.innerHTML = `${thisWeekCount} ${thisWeekCount === 1 ? "company" : "companies"} contacted this week, ${todayCount_} today${quotaHTML}`;
  renderCallsChart(els.callsChart, weekStarts, counts_, quota);
}

// ---------------------------------------------------------------------------
// Intro calls scheduled per week — the toggled alternative view (see the
// calls-view cycle above). No quota line; just counts rows in intro_call_log
// (one inserted every time the shared Schedule Intro Call flow is used — see
// js/introCall.js) bucketed into the same Monday-Sunday weeks, across
// whichever account(s) are currently selected.
// ---------------------------------------------------------------------------
async function loadIntroCallsChart() {
  const selected = await resolveSelectedAccounts();
  const ids = selected.map((a) => a.id);

  const thisWeekStart = startOfWeek(new Date());
  const weekStarts = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(thisWeekStart);
    d.setDate(d.getDate() - i * 7);
    weekStarts.push(d);
  }
  const cacheKey = `introCalls_${getDealSide()}_${ids.join(",")}`;
  // Same fix as loadCallsChart above — count each week server-side (head:
  // true, count: "exact") instead of fetching every row and bucketing them
  // in JS, which silently truncated (and undercounted) once several
  // accounts' 6-week history crossed PostgREST's row cap.
  const { counts, failed } = await (async () => {
    const results = await Promise.all(
      weekStarts.map((ws) => {
        const we = new Date(ws);
        we.setDate(we.getDate() + 7);
        return supabase
          .from("intro_call_log")
          .select("id", { count: "exact", head: true })
          .in("user_id", ids)
          .eq("client_type", getDealSide())
          .gte("scheduled_at", ws.toISOString())
          .lt("scheduled_at", we.toISOString());
      })
    );
    const err = results.find((r) => r.error)?.error;
    if (err) return { failed: err };
    return { counts: results.map((r) => r.count || 0) };
  })();
  let finalCounts;
  if (failed) {
    if (!isNetworkError(failed)) return showError(els.errorBox, failed);
    const cached = cacheGet(cacheKey);
    if (!cached) return showOfflineNotice(false);
    finalCounts = cached;
    showOfflineNotice(true);
  } else {
    hideOfflineNotice();
    finalCounts = counts;
    cacheSet(cacheKey, counts);
  }

  const thisWeekCount = finalCounts[finalCounts.length - 1];
  els.introCallsThisWeekText.textContent = `${thisWeekCount} intro call${thisWeekCount === 1 ? "" : "s"} scheduled this week`;
  renderCallsChart(els.introCallsChart, weekStarts, finalCounts, null);
}

// ---------------------------------------------------------------------------
// Upcoming events — the 3rd calls-view option. Lists every today-or-future
// client_events row belonging to a client owned by whichever account(s) are
// currently selected (own account only, for non-admins). Requires
// client_events_select_own (and the clients embed it rides on) to allow an
// admin to read other accounts' rows — see the is_admin() bypass added to
// client_events_select_own in supabase/schema.sql. Clicking a row deep-links
// into that client with Timeline selected (see js/clients.js's ?client=
// support).
// ---------------------------------------------------------------------------
const UPCOMING_EVENT_TYPE_LABELS = {
  intro_call: "Intro call",
  nda_financials: "NDA + financials",
  client_approval: "Client approval",
  bid_accepted: "Bid accepted by seller",
  questionnaire: "Questionnaire",
  client_meeting: "Client meeting",
  loi: "LOI",
  due_diligence: "Due diligence",
  close: "Close",
  general_meeting: "Meeting",
  task: "Task",
};

// Whichever account's Calendly link actually gets used for an intern's
// intro call (see resolveCalendlyLink in js/mainAdmin.js — the intern's own
// team lead's link if they have one, else the main admin's) should be able
// to see that intro call under Upcoming events too, even when the currently
// selected Accounts visible filter would otherwise exclude that intern —
// the meeting really does land on THEIR calendar. Scoped to intro_call
// specifically, since that's the only event type ever routed through
// someone else's Calendly link — every other meeting type is a plain
// in-app date/time with no external calendar involved at all. Only ever
// ADDS ids not already covered by `ids` — a team lead/main admin viewing
// the default "Select all" pool (which already includes every intern) sees
// no change; this only matters once Accounts visible has been narrowed.
// Interns always book intro calls through someone else's Calendly link; an
// independent lead only does so until they add their own.
function routesThroughPartnerLink(a) {
  return a.role === "intern" || (a.role === "independent_lead" && !a.calendly_link);
}

async function extraIntroCallOwnerIds(alreadyCoveredIds) {
  if (isTeamLeadSync && profile.calendly_link && profile.team_id) {
    const all = await loadAllAccountsForSelection();
    // An independent lead with their own Calendly link books through that
    // instead (see resolveCalendlyLink in js/mainAdmin.js) — not this lead's.
    return all
      .filter((a) => teamIdsOf(profile).includes(a.team_id) && routesThroughPartnerLink(a) && !alreadyCoveredIds.includes(a.id))
      .map((a) => a.id);
  }
  if (profile.id === mainAdminId) {
    const all = await loadAllAccountsForSelection();
    const teamLeadCalendlyByTeam = new Map(all.filter((a) => a.role === "team_lead").map((a) => [a.team_id, a.calendly_link]));
    return all
      .filter((a) => routesThroughPartnerLink(a) && !alreadyCoveredIds.includes(a.id) && !teamLeadCalendlyByTeam.get(a.team_id))
      .map((a) => a.id);
  }
  return [];
}

// One Profile list row: name + one muted line on the left, a short chip on the right (time, date or action).
function eventRowHtml({ cls = "", data = "", name, sub = "", chip = "", tone = "" }) {
  return `<button type="button" class="upcoming-event-row ${cls}" ${data}>
    <span class="upcoming-event-text"><span class="upcoming-event-name">${escapeHtml(name)}</span>${sub ? `<span class="upcoming-event-meta">${escapeHtml(sub)}</span>` : ""}</span>
    ${chip ? `<span class="upcoming-event-chip${tone ? " is-" + tone : ""}">${escapeHtml(chip)}</span>` : ""}
  </button>`;
}

// "Callbacks for today": dials whose callback time falls today for whichever account(s) are selected in Accounts
// visible. Tapping one opens the dial (dials.html?dial=ID) to call them.
async function loadCallbacksToday() {
  if (!els.callbacksTodayBox) return;
  const selected = await resolveSelectedAccounts();
  const rows = await loadTodaysCallbacks(selected.map((a) => a.id));
  if (els.callbacksTodayCount) els.callbacksTodayCount.textContent = rows.length ? String(rows.length) : "";
  if (!rows.length) {
    els.callbacksTodayBox.innerHTML = `<div class="empty-state">No callbacks today.</div>`;
    return;
  }
  const today = new Date().toDateString();
  els.callbacksTodayBox.innerHTML = rows
    .map((r) => {
      const d = new Date(r.callback_at);
      const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
      const chip = r.overdue
        ? "Missed · " + (d.toDateString() === today ? time : d.toLocaleDateString(undefined, { month: "short", day: "numeric" }))
        : time;
      return eventRowHtml({ cls: "callback-row", data: `data-dial-id="${escapeHtml(r.id)}"`, name: r.full_name || "Prospect",
        sub: r.company_name || "", chip, tone: r.overdue ? "warn" : "" });
    })
    .join("");
  els.callbacksTodayBox.querySelectorAll(".callback-row").forEach((row) => {
    row.addEventListener("click", () => { window.location.href = `dials.html?dial=${encodeURIComponent(row.dataset.dialId)}`; });
  });
}
window.addEventListener("callbacks-changed", () => loadCallbacksToday());

async function loadUpcomingEvents() {
  const selected = await resolveSelectedAccounts();
  const ids = selected.map((a) => a.id);
  const extraIds = await extraIntroCallOwnerIds(ids);

  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  const cacheKey = "upcomingEvents_" + ids.join(",") + "|" + extraIds.join(",");
  const { data, error } = await supabase
    .from("client_events")
    .select("id, event_type, event_date, details, confirmed, client_id, clients!client_events_client_id_fkey!inner(id, full_name, created_by)")
    .gte("event_date", startOfToday.toISOString())
    .in("clients.created_by", ids)
    .order("event_date", { ascending: true });
  let eventRows;
  if (error) {
    if (!isNetworkError(error)) return showError(els.errorBox, error);
    const cached = cacheGet(cacheKey);
    if (!cached) return showOfflineNotice(false);
    eventRows = cached;
    showOfflineNotice(true);
  } else {
    hideOfflineNotice();
    eventRows = data || [];
    if (extraIds.length) {
      const { data: extraData } = await supabase
        .from("client_events")
        .select("id, event_type, event_date, details, confirmed, client_id, clients!client_events_client_id_fkey!inner(id, full_name, created_by)")
        .eq("event_type", "intro_call")
        .gte("event_date", startOfToday.toISOString())
        .in("clients.created_by", extraIds);
      if (extraData?.length) eventRows = [...eventRows, ...extraData].sort((a, b) => new Date(a.event_date) - new Date(b.event_date));
    }
    cacheSet(cacheKey, eventRows);
  }

  // Skip the auto-inserted "Client created" entry (never a real event to
  // follow up on) and anything already checked off as happened on the
  // client's own Timeline — once confirmed there, it's done, not upcoming.
  // Intro calls whose date has passed without being confirmed (last 30 days, time known): shown first as "Did it happen?".
  const monthAgo = new Date(startOfToday); monthAgo.setDate(monthAgo.getDate() - 30);
  const { data: lateData } = await supabase
    .from("client_events")
    .select("id, event_type, event_date, details, confirmed, client_id, clients!client_events_client_id_fkey!inner(id, full_name, created_by)")
    .eq("event_type", "intro_call").eq("confirmed", false)
    .gte("event_date", monthAgo.toISOString()).lt("event_date", startOfToday.toISOString())
    .in("clients.created_by", [...ids, ...extraIds]).order("event_date", { ascending: false });
  const lateRows = (lateData || []).filter((r) => !r.details?.time_pending);
  const rows = eventRows.filter((r) => r.event_type !== "created" && !r.confirmed);
  const shortWhen = (r) => {
    if (r.details?.time_pending) return "Time TBD";
    const d = new Date(r.event_date);
    const date = d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
    return r.details?.time ? `${date}, ${d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}` : date;
  };

  // Past intro calls with no result yet: their own short list with a clear action.
  if (els.introResultsSection) {
    els.introResultsSection.classList.toggle("hidden", !lateRows.length);
    els.introResultsCount.textContent = lateRows.length ? String(lateRows.length) : "";
    els.introResultsBox.innerHTML = lateRows
      .map((r) => eventRowHtml({ data: `data-client-id="${escapeHtml(r.client_id)}"`, name: r.clients.full_name || "",
        sub: "Intro call · " + shortWhen(r), chip: "Record result", tone: "action" }))
      .join("");
    els.introResultsBox.querySelectorAll(".upcoming-event-row[data-client-id]").forEach((row) => {
      row.addEventListener("click", () => openUpcomingEventOverlay(row.dataset.clientId));
    });
  }

  if (!rows.length) {
    els.upcomingEventsBox.innerHTML = `<div class="empty-state">No upcoming events.</div>`;
    return;
  }
  els.upcomingEventsBox.innerHTML = rows
    .map((r) => eventRowHtml({ data: `data-client-id="${escapeHtml(r.client_id)}"`, name: r.clients.full_name || "",
      sub: UPCOMING_EVENT_TYPE_LABELS[r.event_type] || r.event_type, chip: shortWhen(r) }))
    .join("");

  els.upcomingEventsBox.querySelectorAll(".upcoming-event-row[data-client-id]").forEach((row) => {
    row.addEventListener("click", () => openUpcomingEventOverlay(row.dataset.clientId));
  });
}

els.menuTeamsBtn.addEventListener("click", async (e) => {
  e.stopPropagation();
  closePageHeaderMenu();
  editMode = false;
  closedGroupKeys.clear(); // every section starts open each time the popup is (re)opened
  els.teamsErrorBox.classList.add("hidden");
  els.teamsModal.classList.remove("hidden");
  lockPageScroll();
  await loadTeams();
});
els.teamsCloseBtn.addEventListener("click", () => {
  els.teamsModal.classList.add("hidden");
  els.teamsAddMenu.classList.add("hidden");
  unlockPageScroll();
});

// ---------------------------------------------------------------------------
// Weekly survey (intern-only) — replaces the old external Google Form link.
// Q1-3 auto-fill from the same data sources as the Outreach/Intro calls
// counters above (Q1/Q3) or a live Dials query (Q2); picking "No" on the
// accuracy question unlocks them for a suggested correction that's recorded
// alongside the original numbers but never touches any real dial/call data.
// One submission per Mon-Fri period (enforced by a unique constraint on
// survey_responses) — the button turns green and locks immediately after
// submitting, and stays that way until the period rolls over.
//
// The open/locked period is entirely derived from today's date, not a cron
// job: the "current" period is whichever Mon-Fri work week most recently
// concluded (or is concluding today, if today is Friday) — so the button
// opens on a Friday and stays open through the following Thursday, then
// rolls to the next period regardless of whether the prior one was ever
// submitted (no backlog/catch-up).
// ---------------------------------------------------------------------------

function mostRecentFriday(d) {
  const day = d.getDay(); // 0=Sun..6=Sat
  const diff = (day - 5 + 7) % 7; // 0 if today IS Friday
  const f = new Date(d);
  f.setDate(f.getDate() - diff);
  f.setHours(0, 0, 0, 0);
  return f;
}

function currentSurveyPeriod(now = new Date()) {
  const periodEnd = mostRecentFriday(now); // Friday
  const periodStart = new Date(periodEnd);
  periodStart.setDate(periodStart.getDate() - 4); // Monday
  return { periodStart, periodEnd };
}

function fmtSurveyDate(d) {
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

// End-exclusive: the Saturday right after periodEnd, so a plain `< bound`
// comparison naturally includes all of Friday.
function periodEndExclusive(periodEnd) {
  const b = new Date(periodEnd);
  b.setDate(b.getDate() + 1);
  return b;
}

let surveySelectedAccurate = null; // "yes" | "no" | null
let surveySelectedModeling = null; // "yes" | "no" | null
let surveyAutoValues = null; // { calls, ownersTalked, ownersAgreed }

function updateSurveySubmitEnabled() {
  els.surveySubmitBtn.disabled = !(surveySelectedAccurate && surveySelectedModeling);
}

// Checked once on page load (intern only) and again right after a
// successful submit — no polling/cron needed since the only thing that can
// change this between checks is the person's own submit action.
async function checkSurveyButtonState() {
  const { periodStart } = currentSurveyPeriod();
  const periodStartStr = periodStart.toISOString().slice(0, 10);
  const { data, error } = await supabase
    .from("survey_responses")
    .select("id")
    .eq("user_id", profile.id)
    .eq("period_start", periodStartStr)
    .maybeSingle();
  const submitted = !error && !!data;
  els.surveyBtn.classList.toggle("yellow", !submitted);
  els.surveyBtn.classList.toggle("green", submitted);
  els.surveyBtn.disabled = submitted;
}

async function openWeeklySurveyModal() {
  const { periodStart, periodEnd } = currentSurveyPeriod();
  els.surveyWeekRange.textContent = `Week of ${fmtSurveyDate(periodStart)} – ${fmtSurveyDate(periodEnd)}`;
  els.surveyError.classList.add("hidden");
  surveySelectedAccurate = null;
  surveySelectedModeling = null;
  els.surveyAccurateToggle.querySelectorAll("button").forEach((b) => b.classList.remove("active"));
  els.surveyModelingToggle.querySelectorAll("button").forEach((b) => b.classList.remove("active"));
  els.surveyQuestionsInput.value = "";
  [els.surveyCallsInput, els.surveyOwnersTalkedInput, els.surveyOwnersAgreedInput].forEach((el) => (el.disabled = true));
  updateSurveySubmitEnabled();

  const boundStart = periodStart.toISOString();
  const boundEnd = periodEndExclusive(periodEnd).toISOString();
  const dateStart = periodStart.toISOString().slice(0, 10);
  const dateEnd = periodEnd.toISOString().slice(0, 10);

  const [callsRes, introRes, dialsRes] = await Promise.all([
    // companies contacted this period (distinct dials), same measure as the Outreach chart
    supabase
      .rpc("profile_companies_contacted", { p_user_ids: [profile.id], p_dial_type: getDealSide(), p_starts: [boundStart], p_ends: [boundEnd] })
      .then(({ data, error }) => ({ count: Number(data?.[0]?.n) || 0, error })),
    supabase
      .from("intro_call_log")
      .select("id", { count: "exact", head: true })
      .eq("user_id", profile.id)
      .eq("client_type", getDealSide())
      .gte("scheduled_at", boundStart)
      .lt("scheduled_at", boundEnd),
    // "Owners talked to" — dials this intern owns that were marked called
    // today at some point in this period AND landed in one of the 3
    // categories that mean an actual conversation happened (not a plain
    // voicemail/no-answer). Live query against current dials state, which
    // is safe here specifically because the survey is always for the
    // current, still-open period — see js/reports.js for why the Reports
    // popup can't use this same live-query approach for past periods.
    supabase
      .from("dials")
      // inner-joined only to exclude dials sitting in a trashed tab
      .select("id, dial_lists!inner(deleted_at)", { count: "exact", head: true })
      .is("dial_lists.deleted_at", null)
      .eq("created_by", profile.id)
      .in("contact_status", ["not_interested", "callback_interested", "busy_callback", "intro_call_scheduled"])
      .gte("called_today_date", dateStart)
      .lte("called_today_date", dateEnd),
  ]);

  surveyAutoValues = {
    calls: callsRes.count || 0,
    ownersTalked: dialsRes.count || 0,
    ownersAgreed: introRes.count || 0,
  };
  els.surveyCallsInput.value = surveyAutoValues.calls;
  els.surveyOwnersTalkedInput.value = surveyAutoValues.ownersTalked;
  els.surveyOwnersAgreedInput.value = surveyAutoValues.ownersAgreed;

  els.weeklySurveyModal.classList.remove("hidden");
  lockPageScroll();
}

function closeWeeklySurveyModal() {
  els.weeklySurveyModal.classList.add("hidden");
  unlockPageScroll();
}

async function submitWeeklySurvey() {
  if (!surveySelectedAccurate || !surveySelectedModeling || !surveyAutoValues) return;
  els.surveySubmitBtn.disabled = true;
  const { periodStart, periodEnd } = currentSurveyPeriod();
  const accurate = surveySelectedAccurate === "yes";
  const payload = {
    user_id: profile.id,
    period_start: periodStart.toISOString().slice(0, 10),
    period_end: periodEnd.toISOString().slice(0, 10),
    calls_made_auto: surveyAutoValues.calls,
    calls_made_final: accurate ? surveyAutoValues.calls : Number(els.surveyCallsInput.value) || 0,
    owners_talked_auto: surveyAutoValues.ownersTalked,
    owners_talked_final: accurate ? surveyAutoValues.ownersTalked : Number(els.surveyOwnersTalkedInput.value) || 0,
    owners_agreed_auto: surveyAutoValues.ownersAgreed,
    owners_agreed_final: accurate ? surveyAutoValues.ownersAgreed : Number(els.surveyOwnersAgreedInput.value) || 0,
    info_accurate: accurate,
    financial_modeling: surveySelectedModeling === "yes",
    questions_concerns: els.surveyQuestionsInput.value.trim() || null,
  };
  const { error } = await supabase.from("survey_responses").insert(payload);
  if (error) {
    els.surveySubmitBtn.disabled = false;
    // 23505 = unique_violation — the (user_id, period_start) constraint,
    // the only realistic way this fails given the button's own disabled
    // state already prevents a normal double-submit (e.g. two tabs open).
    els.surveyError.textContent = error.code === "23505" ? "You've already submitted this week's survey." : error.message || String(error);
    els.surveyError.classList.remove("hidden");
    return;
  }
  closeWeeklySurveyModal();
  await checkSurveyButtonState();
}

function wireWeeklySurvey() {
  els.surveyBtn.addEventListener("click", openWeeklySurveyModal);
  els.surveyCancelBtn.addEventListener("click", closeWeeklySurveyModal);
  els.surveyCloseBtn.addEventListener("click", closeWeeklySurveyModal);
  els.surveySubmitBtn.addEventListener("click", submitWeeklySurvey);
  els.surveyAccurateToggle.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      surveySelectedAccurate = btn.dataset.value;
      els.surveyAccurateToggle.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
      const editable = surveySelectedAccurate === "no";
      [els.surveyCallsInput, els.surveyOwnersTalkedInput, els.surveyOwnersAgreedInput].forEach((el) => (el.disabled = !editable));
      if (!editable && surveyAutoValues) {
        els.surveyCallsInput.value = surveyAutoValues.calls;
        els.surveyOwnersTalkedInput.value = surveyAutoValues.ownersTalked;
        els.surveyOwnersAgreedInput.value = surveyAutoValues.ownersAgreed;
      }
      updateSurveySubmitEnabled();
    });
  });
  els.surveyModelingToggle.querySelectorAll("button").forEach((btn) => {
    btn.addEventListener("click", () => {
      surveySelectedModeling = btn.dataset.value;
      els.surveyModelingToggle.querySelectorAll("button").forEach((b) => b.classList.toggle("active", b === btn));
      updateSurveySubmitEnabled();
    });
  });
}

// ---------------------------------------------------------------------------
// "Links" popup — one row per link below, each with Open/Send/Copy icon
// buttons (see renderLinksList). Leadership training is team-lead/admin-only
// (isAdminSync/isTeamLeadSync, set at module load from the signed-in
// profile's own role); the other two are visible to every role.
// ---------------------------------------------------------------------------
const APP_LINKS = [
  { key: "share_app", label: "Share app", url: "https://drive.google.com/file/d/1M6B0m5K-OWsCGWhr-cx1RPZi-QdBQI_N/view?usp=share_link" },
  { key: "outreach_training", label: "Outreach training", url: "https://drive.google.com/drive/folders/19dHkISovDPv-i0IRUswl5hO-qrv8ZBM3?usp=drive_link" },
  {
    key: "leadership_training",
    label: "Leadership training",
    url: "https://drive.google.com/drive/folders/1AnNcij9FwlR-ZYGxwSykNnqEhY0BhtqS?usp=sharing",
    leadOrAdminOnly: true,
  },
];

const LINK_ACTION_ICONS = {
  open: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
  send: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><line x1="8.59" y1="13.51" x2="15.42" y2="17.49"/><line x1="15.41" y1="6.51" x2="8.59" y2="10.49"/></svg>',
  copy: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
};

// Reuses the same .rf-value-row (label left, icons right) and
// .contact-actions/.contact-action-btn (compact icon cluster) classes
// already used everywhere else in the app for quick-action rows, rather
// than inventing new ones.
function renderLinksList() {
  const visible = APP_LINKS.filter((l) => !l.leadOrAdminOnly || isAdminSync || isTeamLeadSync);
  els.linksList.innerHTML = visible
    .map(
      (l) => `
    <div class="rf-value-row" style="padding: 8px 0;">
      <div class="rf-value">${escapeHtml(l.label)}</div>
      <div class="contact-actions">
        <button type="button" class="contact-action-btn" data-key="${l.key}" data-action="open" title="Open">${LINK_ACTION_ICONS.open}</button>
        <button type="button" class="contact-action-btn" data-key="${l.key}" data-action="send" title="Send">${LINK_ACTION_ICONS.send}</button>
        <button type="button" class="contact-action-btn" data-key="${l.key}" data-action="copy" title="Copy">${LINK_ACTION_ICONS.copy}</button>
      </div>
    </div>`
    )
    .join("");

  els.linksList.querySelectorAll(".contact-action-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const link = APP_LINKS.find((l) => l.key === btn.dataset.key);
      if (!link) return;
      const action = btn.dataset.action;
      if (action === "open") {
        window.open(link.url, "_blank", "noopener");
      } else if (action === "copy") {
        try {
          await navigator.clipboard.writeText(link.url);
          const original = btn.title;
          btn.title = "Copied!";
          setTimeout(() => (btn.title = original), 1200);
        } catch {
          // Clipboard access can fail (permissions, insecure context, etc.) —
          // silently ignore, Open still works as a fallback.
        }
      } else if (action === "send") {
        // navigator.share opens the device's real share sheet (Messages,
        // Mail, WhatsApp, etc.) — supported on effectively all mobile
        // browsers and most modern desktop ones. Where it isn't available,
        // fall back to a tiny Text/Email menu (see sendFallbackMenu).
        if (navigator.share) {
          try {
            await navigator.share({ title: link.label, url: link.url });
          } catch {
            // User backed out of the share sheet — not an error.
          }
        } else {
          openSendFallback(link, btn);
        }
      }
    });
  });
}

// sms:/mailto: links, same pattern as the instant-contact icons elsewhere in
// the app (js/contactIcons.js) — prefilled with the link so all the other
// person has to do is hit send.
function openSendFallback(link, anchorBtn) {
  const rect = anchorBtn.getBoundingClientRect();
  els.sendFallbackMenu.style.left = `${Math.max(8, rect.right - 140)}px`;
  els.sendFallbackMenu.style.top = `${rect.bottom + 6}px`;
  els.sendFallbackMenu.classList.remove("hidden");

  const cleanup = () => {
    els.sendFallbackMenu.classList.add("hidden");
    els.sendFallbackTextBtn.removeEventListener("click", onText);
    els.sendFallbackEmailBtn.removeEventListener("click", onEmail);
  };
  const onText = () => {
    cleanup();
    window.location.href = `sms:?&body=${encodeURIComponent(`${link.label}: ${link.url}`)}`;
  };
  const onEmail = () => {
    cleanup();
    const subject = encodeURIComponent(link.label);
    const body = encodeURIComponent(link.url);
    window.location.href = `mailto:?subject=${subject}&body=${body}`;
  };
  els.sendFallbackTextBtn.addEventListener("click", onText);
  els.sendFallbackEmailBtn.addEventListener("click", onEmail);
}
document.addEventListener("click", (e) => {
  if (els.sendFallbackMenu.classList.contains("hidden")) return;
  if (e.target.closest("#sendFallbackMenu")) return;
  els.sendFallbackMenu.classList.add("hidden");
});

els.menuLinksBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  closePageHeaderMenu();
  renderLinksList();
  els.linksPopup.classList.remove("hidden");
});
els.linksPopupClose.addEventListener("click", () => els.linksPopup.classList.add("hidden"));

wirePageHeaderMenu({ toggleBtn: els.pageMenuToggle, menuEl: els.pageHeaderMenu });

// Settings gear popover — Sellers/Buyers toggle + Accounts visible stay
// admin/team-lead-only (see js/dealSide.js, js/accountsVisible.js), but the
// gear button itself, and the menu it opens, is now visible to EVERY role —
// it used to be hidden entirely for interns (nothing in it was theirs), but
// now it also holds the Notifications on/off toggle (see
// js/notifications.js), which everyone gets. So: the toggle/menu wiring
// always runs; only the Sellers/Buyers + Accounts visible buttons inside it
// are individually shown/wired, and only for admins/team leads (both start
// with the "hidden" class in profile.html and are unhidden here).
els.pageSettingsBtn.classList.remove("hidden");
wirePageHeaderMenu({ toggleBtn: els.pageSettingsBtn, menuEl: els.settingsMenu });

if (isAdminSync || isTeamLeadSync) {
  els.dealSideToggleBtn.classList.remove("hidden");
  // onChange now also calls refreshActiveCallsView() (previously it only
  // closed the settings menu) — see the CALLS_VIEW_CYCLE comment above for
  // why: without this, flipping Sellers/Buyers alone left whichever chart
  // was on screen showing the OLD side's numbers until the Outreach/Intro
  // toggle was also clicked.
  wireDealSideToggle(els.dealSideToggleBtn, els.dealSideLabel, () => {
    els.settingsMenu.classList.add("hidden");
    els.pageSettingsBtn.classList.remove("open");
    refreshActiveCallsView();
  }, { popup: isAdminSync });
  els.menuAccountsVisibleBtn.classList.remove("hidden");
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
      // never every account. Requires client_events_select_own/
      // intro_call_log_select_own to also allow is_team_lead_of() (now
      // intern-only, see supabase/schema.sql), otherwise a team lead's
      // session could never fetch a teammate's numbers/events in the first
      // place, filter or no filter.
      if (isAdminSync) {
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
    getTeams: groupsByTeam(profile, isAdminSync)
      ? async () => {
          const { data, error } = await supabase.from("teams").select("id, name").order("sort_order", { ascending: true });
          return error ? [] : withoutAi(data);
        }
      : undefined,
    onChange: async () => {
      await renderProfileHeader();
      refreshActiveCallsView();
    },
    escapeHtml,
  });
}

// Notifications on/off — everyone gets this, unlike Sellers/Buyers/Accounts
// visible above. See js/notifications.js: this is just the preference
// switch (stored on the signed-in account's own profile row, so it follows
// them across devices/browsers); the bell/inbox UI itself is mounted in the
// top nav by auth.js's requireSession(), on every page, not just Profile.
wireNotificationsToggle(els.menuNotificationsBtn, els.notificationsLabel, profile);
// "Advanced" settings (email templates, texting, recommended emails) — shared
// wiring, see js/advancedSettings.js. Note: Profile has no instant-Email
// icons of its own that Personalized email would apply to (only Dials'
// do — see that module's top-of-file comment); this page still gets the
// full settings UI so the preference is editable from anywhere.
wireAdvancedSettingsPopup({ profile, els, closePageHeaderMenu });

// "Deleted tabs" (soft-deleted dial tabs — restore / reassign / permanently
// delete) is admin-only; its menu button starts hidden in profile.html. See
// js/deletedTabs.js.
if (isAdminSync) {
  const menuDeletedTabsBtn = document.getElementById("menuDeletedTabsBtn");
  menuDeletedTabsBtn.classList.remove("hidden");
  wireDeletedTabsPopup({ menuBtn: menuDeletedTabsBtn, closePageHeaderMenu, escapeHtml });
}

// Submit weekly survey (intern) vs. View Reports (team lead/admin) — only
// one of the two ever shows, based on role. Reports popup wiring lives in
// js/reports.js.
if (isAdminSync || isTeamLeadSync) {
  els.reportsBtn.classList.remove("hidden");
  wireReportsPopup({ profile, isAdminSync, els, escapeHtml });
} else {
  els.surveyBtn.classList.remove("hidden");
  wireWeeklySurvey();
  checkSurveyButtonState();
}

showCallsView("outreach");
loadUpcomingEvents();
loadCallbacksToday();

