import { findTeamLead } from "./teamScope.js";
import { remember, forgetAll } from "./shortCache.js";
import { startPresence } from "./presence.js";
import { initCallbackBanners } from "./callbackBanners.js";
import { supabase } from "./supabaseClient.js";
import { setOwnEmail, setOwnRole, setTeamLeadMailbox, setOwnHasMailbox } from "./contactIcons.js";
import { subscribeToPush } from "./push.js";
import { cacheGet, cacheSet, isNetworkError, withTimeout } from "./offlineCache.js";
import { defaultTimezone } from "./eventTime.js";
import { friendlyMessage, addRetry, showFatalScreen, isTransient, NET_MESSAGE } from "./netError.js";
import "./layers.js";

const escapeHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// Why the app is sending someone back to the login page — shown there (login.html reads it) so a bounce is
// never silent, and so login.html knows NOT to auto-forward into the app again (that was the endless loop).
function goToLogin(reason) {
  try {
    sessionStorage.setItem("login_reason", reason || "Please sign in again.");
    // remember the page (and ?dial= / ?client= / ?from= link) that was asked for, so signing in lands there, not on Profile
    const here = window.location.pathname.split("/").pop() + window.location.search;
    if (/^[a-z]+\.html(\?|$)/i.test(here) && !/^(login|index)\.html/i.test(here)) sessionStorage.setItem("login_next", here);
  } catch { /* storage blocked */ }
  window.location.href = "login.html";
}

// The last profile this device loaded (any user), for when even the sign-in check cannot reach the network.
function anyCachedProfile() {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith("waystation_cache_profile_")) { const p = JSON.parse(localStorage.getItem(k)); if (p && p.id && p.role) return p; }
    }
  } catch { /* storage blocked */ }
  return null;
}

function hidePageLoadingOverlay() {
  document.getElementById("pageLoadingOverlay")?.classList.add("hidden");
}

/**
 * Call at the top of every protected page. Redirects to login.html if
 * there's no session, otherwise returns { user, profile }.
 * (No page-level gating by role here — team_lead is a real role again (see
 * supabase/schema.sql), but every page (Profile/Clients/Dials) is open to
 * every role; it's individual buttons/features within a page that check
 * profile.role, not whole-page access.)
 */
export async function requireSession() {
  // Both awaits below are wrapped in withTimeout — see its own comment in
  // offlineCache.js. Without this, a request that hangs (rather than
  // failing outright) right as the app resumes from being backgrounded left
  // requireSession() never returning at all: no error, no redirect, just
  // the loading skeleton forever, matching real reports of the app "not
  // loading" until force-quit and reopened (the only thing that tears down
  // the stuck connection). getSession() gets one retry before giving up —
  // same one-retry philosophy as withNetworkRetry elsewhere in this file —
  // since a timeout here is far more likely to be this exact glitch than an
  // actually-expired session.
  // One shared time budget (about 8 s) for the whole sign-in check, so a dead connection shows the cached page or an error
  // quickly instead of leaving the skeleton up for half a minute.
  const t0 = Date.now();
  const left = (max) => Math.max(1500, Math.min(max, 8000 - (Date.now() - t0)));
  let session;
  try {
    ({ data: { session } } = await withTimeout(supabase.auth.getSession(), left(4000)));
  } catch {
    try {
      ({ data: { session } } = await withTimeout(supabase.auth.getSession(), left(3000)));
    } catch {
      // The connection is the problem, not the sign-in: use the last profile this device loaded, or say so and offer Retry.
      const cachedProfile = anyCachedProfile();
      if (!cachedProfile) { showFatalScreen(NET_MESSAGE); return null; }
      session = { user: { id: cachedProfile.id } };
    }
  }
  if (!session) {
    goToLogin("This device doesn't have your sign-in saved any more. Please sign in again.");
    return null;
  }

  let profile, error;
  try {
    ({ data: profile, error } = await withTimeout(
      supabase
        .from("profiles")
        .select(
          "id, full_name, role, phone, email, email_2, email_3, team_id, avatar_url, notifications_enabled, autodial_enabled, powerdialer_enabled, transcript_calling_enabled, record_accepted_calls, record_all_calls, last_daily_notif_date, calendly_link, use_own_calendly_link, timezone, personalized_email_enabled, personalized_email_template, personalized_email_subject, recommended_first_email_enabled, recommended_second_email_enabled, personalized_texting_enabled, personalized_texting_template, about_us_email_enabled, about_us_email_subject, about_us_email_template"
        )
        .eq("id", session.user.id)
        .single(),
      left(4000)
    ));
  } catch (timeoutErr) {
    // One more try before giving up (a slow phone connection right after sign-in is the usual cause).
    try {
      ({ data: profile, error } = await withTimeout(
        supabase
          .from("profiles")
          .select(
            "id, full_name, role, phone, email, email_2, email_3, team_id, avatar_url, notifications_enabled, autodial_enabled, powerdialer_enabled, transcript_calling_enabled, record_accepted_calls, record_all_calls, last_daily_notif_date, calendly_link, use_own_calendly_link, timezone, personalized_email_enabled, personalized_email_template, personalized_email_subject, recommended_first_email_enabled, recommended_second_email_enabled, personalized_texting_enabled, personalized_texting_template, about_us_email_enabled, about_us_email_subject, about_us_email_template"
          )
          .eq("id", session.user.id)
          .single(),
        left(3000)
      ));
    } catch (retryErr) {
      profile = null;
      error = retryErr;
    }
    // Falls straight into the exact same cached-profile fallback a real
    // network error already takes below — isNetworkError() recognizes
    // withTimeout's own error message.
    if (!profile) error = error || timeoutErr;
  }

  // A plain network hiccup fetching the profile used to be treated exactly
  // like "not logged in" and forced a redirect straight to login.html, even
  // though the session itself was perfectly valid — that was the main
  // source of the app "glitching" on bad wifi (a real connection blip would
  // bounce someone clean out of the app). Now: on a network-shaped failure,
  // fall back to whichever profile was cached from the last successful load
  // (see cacheSet below) and keep going instead of redirecting. Only a
  // genuinely missing session, or a real (non-network) error with nothing
  // cached yet, still sends someone to login.
  let resolvedProfile = profile, offlineMode = false;
  if (error || !profile) {
    const transient = isTransient(error);
    const cached = transient ? cacheGet("profile_" + session.user.id) : null;
    if (!cached) {
      console.error("Could not load profile", error);
      // A connection problem or a busy server is not a sign-out: say so in the page and offer Retry. Only a real rejection
      // of the sign-in goes to the login page (and its stored session is cleared, or login.html would bounce straight back).
      if (transient) { showFatalScreen(friendlyMessage(error)); return null; }
      await supabase.auth.signOut({ scope: "local" });
      goToLogin("We couldn't load your profile. Please sign in again; if this repeats, tell an admin.");
      return null;
    }
    resolvedProfile = cached;
    offlineMode = true;   // the connection is down: skip the optional lookups below instead of waiting on each one
  } else {
    cacheSet("profile_" + session.user.id, profile);
  }

  // Keeps profiles.timezone in sync with this device's actual current zone
  // — daily "upcoming event" push notifications are generated server-side
  // with no live browser context of their own (see
  // run_daily_event_notifications()/format_upcoming_event_message() in
  // supabase/schema.sql), so the RECIPIENT's own timezone has to already be
  // on file for that text to be formatted in it rather than the event's own
  // stored timezone (whoever scheduled it, not necessarily who's reading the
  // notification). Fire-and-forget, same INTENT as subscribeToPush below —
  // harmless to re-check every page load, and picks up a real device
  // move/DST change automatically next time the app is opened.
  //
  // Real, confirmed bug: this used to be a bare, un-awaited statement with
  // no .then() at all. Supabase's query builder is a lazy "thenable" — the
  // underlying fetch only actually fires once something calls .then()/await
  // on it, unlike a plain Promise that starts running the moment it's
  // created. Written as a bare statement, the update was constructed but
  // its request never dispatched at all — confirmed directly: every single
  // profile's timezone was still null (never successfully written, not
  // once, for anyone), which is exactly why push notifications were always
  // falling back to format_upcoming_event_message's hardcoded
  // America/Chicago default regardless of the recipient's real zone. Still
  // non-blocking (no `await`, so it doesn't hold up page load) — just
  // actually triggered now, with its error surfaced instead of silently
  // swallowed.
  // Only US zones are stored (the DB trigger profiles_us_tz forces anything else to
  // America/Denver); a device abroad keeps the profile on Mountain instead of re-writing it.
  const rawTz = defaultTimezone();
  const deviceTimezone = /^(America\/(New_York|Chicago|Denver|Phoenix|Los_Angeles|Anchorage|Juneau|Sitka|Yakutat|Nome|Metlakatla|Adak|Boise|Detroit|Menominee|Indiana\/.+|Kentucky\/.+|North_Dakota\/.+)|Pacific\/Honolulu)$/.test(rawTz) ? rawTz : "America/Denver";
  if (resolvedProfile.timezone !== deviceTimezone) {
    supabase
      .from("profiles")
      .update({ timezone: deviceTimezone })
      .eq("id", session.user.id)
      .then(({ error: tzError }) => {
        if (tzError) console.error("Failed to sync profiles.timezone", tzError);
      });
    resolvedProfile.timezone = deviceTimezone;
  }

  // Lets the shared "Email" instant-contact icon (js/contactIcons.js) try to
  // open under the signed-in user's own Gmail account instead of whichever
  // Google account the device/browser currently treats as default — see the
  // comment above setOwnEmail() for why this only ever helps Gmail addresses,
  // never phone numbers, and always falls back to a plain mailto: otherwise.
  setOwnEmail(resolvedProfile.email);

  // Every team this account belongs to or leads: a team lead can lead more than one (profiles.team_id is the
  // primary, team_lead_teams the extras). Everything that scopes "my team" uses profile.team_ids.
  resolvedProfile.team_ids = resolvedProfile.team_id ? [resolvedProfile.team_id] : [];
  if (resolvedProfile.role === "team_lead" && !offlineMode) {
    try {
      const { data: extra } = await supabase.from("team_lead_teams").select("team_id").eq("profile_id", resolvedProfile.id);
      (extra || []).forEach((r) => { if (!resolvedProfile.team_ids.includes(r.team_id)) resolvedProfile.team_ids.push(r.team_id); });
    } catch (e) {
      console.error("Could not load extra teams", e);
    }
  }

  // Also decides what the "Email" icon does, by role (see contactIcons.js's
  // own comment on setOwnRole/setTeamLeadMailbox for the 3-way split). Only
  // an intern needs the extra round trip: find their team lead, then that
  // team lead's primary connected mailbox (an email_accounts row whose
  // address matches the team lead's own primary profiles.email — falling
  // back to any connected mailbox of theirs if the primary one specifically
  // isn't connected). Wrapped in try/catch — a network hiccup here should
  // never block sign-in, just silently leave the legacy mailto: fallback in
  // place, same as if the intern had no team lead at all.
  setOwnRole(resolvedProfile.role);
  if (resolvedProfile.role === "intern" && resolvedProfile.team_id && !offlineMode) {
    try {
      // Capped at 4 s: this only picks what the Email icon does, so a slow database must not hold up the first render.
      const mailbox = await remember(`leadbox_${resolvedProfile.id}_${resolvedProfile.team_id}`, async () => {
        const teamLead = await withTimeout(findTeamLead(resolvedProfile.team_id, "id, email"), 4000);
        if (!teamLead) return null;
        const { data: mailboxes } = await withTimeout(supabase.from("email_accounts").select("id, email_address").eq("owner_id", teamLead.id), 4000);
        const primary = (mailboxes || []).find((m) => m.email_address?.toLowerCase() === (teamLead.email || "").toLowerCase()) || (mailboxes || [])[0];
        return primary ? { accountId: primary.id, email: primary.email_address } : null;
      });
      if (mailbox) setTeamLeadMailbox(mailbox);
    } catch (e) {
      console.error("Could not resolve team lead mailbox", e);
    }
  }

  // A team lead/admin can't send email until they've connected one of their own
  // mailboxes (Profile -> Edit) — tell the Email icon so it can say so.
  if ((resolvedProfile.role === "team_lead" || resolvedProfile.role === "admin") && !offlineMode) {
    try {
      const own = await withTimeout(ownMailboxIds(resolvedProfile.id), 4000);
      setOwnHasMailbox(own.length > 0);
    } catch (e) {
      console.error("Could not check connected mailboxes", e);
    }
  }

  renderNav(resolvedProfile);
  try { initCallbackBanners(resolvedProfile); } catch (e) { console.error("callback banners", e); }

  // Real push notifications (see js/push.js) — subscribes this browser/
  // device once (upserted by endpoint, so re-running here on every page
  // load is harmless) so it can receive pushes from the send-push Edge
  // Function even while the app is fully closed. The old in-app bell and
  // client-side daily check are gone — the daily "upcoming events" check
  // now runs server-side (see run_daily_event_notifications() /
  // push_notifications_infra migration).
  subscribeToPush(resolvedProfile);

  // Removes the full-page loading overlay (see profile.html/clients.html/
  // dials.html) now that there's real content to show instead of it —
  // covers the blank-white-screen gap that used to show while the session/
  // profile fetch was in flight, which was most of what read as "delay
  // between loading screens" on a slow connection.
  hidePageLoadingOverlay();

  // First time an admin opens the app: the Claude setup wizard (js/adminOnboarding.js; skipped for the session with "Not now").
  if (resolvedProfile.role === "admin") import("./adminOnboarding.js").then((m) => m.maybeShowOnboarding(resolvedProfile)).catch((e) => console.error("onboarding", e));

  return { user: session.user, profile: resolvedProfile };
}

// Used by the desktop top bar's Sign out button, and (imported directly)
// by profile.js for the mobile Sign out button under Teams.
export async function signOut() {
  forgetAll();
  await supabase.auth.signOut();
  window.location.href = "login.html";
}

const NAV_ICONS = {
  send:
    '<svg class="nav-mail" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2 11 13"/><path d="M22 2 15 22l-4-9-9-4z"/></svg>',
  server:
    '<svg class="nav-mail" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="7" rx="2"/><rect x="2" y="14" width="20" height="7" rx="2"/><path d="M6 6.5h.01M6 17.5h.01"/></svg>',
  person:
    '<svg class="nav-person" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 4-6 8-6s8 2 8 6"/></svg>',
  handshake:
    '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 13l3.5-3 3 2 2.5-2 2.5 2 3-2 3.5 3"/><path d="M3 13v3l3.5 3.5"/><path d="M21 13v3l-3.5 3.5"/><path d="M9.5 12l2 2.3a1 1 0 0 0 1.5 0l.5-.6a1 1 0 0 0 0-1.4L12 10"/></svg>',
  phone:
    '<svg class="nav-phone" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.362 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.338 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg>',
  spark:
    '<svg class="nav-mail" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z"/></svg>',
  mail:
    '<svg class="nav-mail" viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 6-10 7L2 6"/></svg>',
};

// Who sees which tabs: Profile, Clients (all roles, as on origin/main), Calls, Inbox, then Admin for admins.
function navItems(role) {
  const items = [
    { href: "profile.html", label: "Profile", icon: NAV_ICONS.person },
    { href: "clients.html", label: "Clients", icon: NAV_ICONS.handshake },
    { href: "dials.html", label: "Calls", icon: NAV_ICONS.phone },
    { href: "messages.html", label: "Inbox", icon: NAV_ICONS.mail },
  ];
  if (role === "admin") items.push({ href: "admin.html", label: "Admin", icon: NAV_ICONS.server, also: ["campaigns.html", "mailboxes.html"] });
  return items;
}

// Small shared stylesheet for the simplified CRM (nav labels, intern-only hiding). Loaded from here so every page gets it.
function ensureSimpleCss() {
  if (document.getElementById("simpleCss")) return;
  const l = document.createElement("link");
  l.id = "simpleCss"; l.rel = "stylesheet"; l.href = "css/simple.css?v=9";
  document.head.appendChild(l);
}

export function renderNav(profile) {
  const mount = document.getElementById("topnav");
  if (!mount) return;
  ensureSimpleCss();
  startPresence();
  const role = profile.role;
  document.body.classList.add("role-" + (role === "admin" || role === "team_lead" ? role : "intern"));

  const page = document.body.dataset.page || "";
  const items = navItems(role).map((it) => ({ ...it, active: page === it.href || (it.also || []).includes(page) }));
  const link = (it) => `<a href="${it.href}" class="${it.active ? "active" : ""}">${it.label}</a>`;
  const tab = (it) => `<a href="${it.href}" class="${it.active ? "active" : ""}" title="${it.label}">${it.icon}<span class="tab-label">${it.label}</span></a>`;

  // Two nav presentations share the same items: a full top bar (desktop) and a fixed bottom tab bar (phones, see
  // html.is-mobile-device in css/style.css). The bottom bar has no Log out (it lives on Me).
  mount.innerHTML = `
    <div class="topnav-bar">
      <div class="brand">Waystation Advisors</div>
      <div class="links">${items.map(link).join("")}</div>
      <div class="who">
        <span>${escapeHtml(profile.full_name)}</span>
        <span class="role-badge">${role === "admin" ? "Admin" : role === "team_lead" ? "Team lead" : role === "independent_lead" ? "Independent lead" : "Intern"}</span>
        <button class="btn danger small" id="signOutBtn">Log out</button>
      </div>
    </div>
    <div class="bottom-tabbar">${items.map(tab).join("")}</div>
  `;

  document.getElementById("signOutBtn").addEventListener("click", signOut);
  watchInboxBadge(profile);
}

// A count on the Inbox tab: unread mail in the mailboxes this person owns and can answer from (not other people's read-only ones).
function setInboxBadge(n) {
  // a data attribute drawn by CSS (::after), so the link's own text stays exactly "Inbox"
  document.querySelectorAll('#topnav a[href="messages.html"]').forEach((a) => {
    if (n > 0) { a.dataset.unread = n > 99 ? "99+" : String(n); a.setAttribute("aria-label", `Inbox, ${n} unread`); }
    else { delete a.dataset.unread; a.removeAttribute("aria-label"); }
  });
}
function ownMailboxIds(profileId) {
  return remember(`ownbox_${profileId}`, async () => {
    const { data } = await supabase.from("email_accounts").select("id").eq("owner_id", profileId);
    return (data || []).map((a) => a.id);
  });
}
async function watchInboxBadge(profile) {
  window.addEventListener("inbox-unread", (e) => setInboxBadge(Number(e.detail) || 0));
  if (/\/messages(\.html)?$/.test(location.pathname)) return; // the Inbox page counts its own unread mail and sends it here
  try {
    const ids = await ownMailboxIds(profile.id);
    if (!ids.length) return;
    const { count } = await supabase.from("email_messages").select("id", { count: "exact", head: true })
      .eq("direction", "inbound").eq("is_read", false).eq("is_system", false).in("account_id", ids);
    setInboxBadge(count || 0);
  } catch { /* a missing badge is fine */ }
}

// onRetry (optional): adds a Retry button when the failure is a dropped connection or a busy server.
export function showError(el, err, onRetry) {
  if (!el) return;
  el.textContent = friendlyMessage(err);
  if (onRetry && isTransient(err)) addRetry(el, onRetry);
  el.classList.remove("hidden");
}
