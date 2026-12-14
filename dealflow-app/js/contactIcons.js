// Shared "quick contact" icons (text / call / email) — used by clients.js and
// dials.js, both in the detailed read-only field rows (rfContact) and in the
// compact list/card rows (contactActionIcons).

import { showConnectEmailNotice } from "./notice.js";
import { escapeHtml } from "./clientForm.js";
import { formatPhoneDisplay } from "./phoneUtil.js";
import { openQuickSend } from "./quickSend.js";
import "./testCallGuard.js";

export const CONTACT_ICONS = {
  sms: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/></svg>',
  tel: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.362 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.338 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/></svg>',
  mailto: '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 6-10 7L2 6"/></svg>',
  pin: '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>',
};

// ---------------------------------------------------------------------------
// Which of the signed-in user's own mail accounts the "Email" instant-contact
// icon should try to send from. Set once at page load (see setOwnEmail() call
// in requireSession(), js/auth.js) from the signed-in profile's own `email`
// column — every page (Profile/Clients/Dials) shares this same module-scoped
// value rather than threading it through every single call site.
//
// There is no cross-provider way for a web page to choose which configured
// mail account (or which phone line, for tel:/sms:) the device actually
// sends from — that's controlled entirely by the OS/app's own default-account
// setting, with no override available to page content. Gmail is the one
// concrete exception: its own compose URL (a real https://mail.google.com/
// link, not a mailto: — this is what lets it sidestep the OS's mail-app
// picker entirely) accepts an `authuser` hint that preselects a matching
// signed-in Google account instead of falling back to whichever one the
// Gmail app/site currently treats as default. So this is a best-effort
// upgrade that only kicks in for a Gmail address, auto-detected from a plain
// gmail.com/googlemail.com address. Everyone else (including every non-Gmail provider, e.g.
// Yahoo/Outlook — there's no equivalent trick for those) keeps the exact
// same mailto: link as before. Phone/text (tel:/sms:) have no Gmail-style
// equivalent on any platform, so those are unchanged.
// ---------------------------------------------------------------------------
let ownEmail = null;
export function setOwnEmail(email) {
  ownEmail = email || null;
}

// ---------------------------------------------------------------------------
// Where the "Email" instant-contact icon sends you, by role (set once at
// page load — see setOwnRole()/setTeamLeadMailbox() call sites in
// js/clients.js and js/dials.js):
//   - team_lead/admin: navigates straight to Messages' own compose, prefilled
//     (see buildEmailHref below) — they have connected mailbox(es) to send
//     real email through the app with.
//   - intern with a resolved team-lead mailbox: opens the small "quick send"
//     modal (js/quickSend.js), prefilled the same way, and sends through
//     THEIR team lead's primary connected mailbox (email-send's own
//     authorization allows this specific case — see its own comment).
//     Doesn't navigate away from Clients/Dials at all.
//   - intern with no team-lead mailbox to send through: unchanged legacy
//     behavior — a plain mailto:/Gmail-compose link opening the device's own
//     mail app, same as before Messages existed.
// ---------------------------------------------------------------------------
let ownRole = null;
let teamLeadMailbox = null; // { accountId, email } | null
// Whether the signed-in team lead/admin has connected at least one of their own
// mailboxes (null = not known yet, treated as connected). Without one the Email
// icon shows a "connect an email first" error instead of opening Messages.
let ownHasMailbox = null;

export function setOwnHasMailbox(flag) {
  ownHasMailbox = flag === true || flag === false ? flag : null;
}

// Capture phase so this wins over any row/card click handler around the icon.
document.addEventListener(
  "click",
  (e) => {
    const btn = e.target.closest && e.target.closest(".no-mailbox-email-btn");
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    showConnectEmailNotice();
  },
  true
);

export function setOwnRole(role) {
  ownRole = role || null;
}

export function getTeamLeadMailbox() {
  return teamLeadMailbox;
}

export function setTeamLeadMailbox(mailbox) {
  teamLeadMailbox = mailbox && mailbox.accountId ? mailbox : null;
}

function canUseMessages() {
  return ownRole === "team_lead" || ownRole === "admin";
}

function isGmailAddress(email) {
  return /@(gmail\.com|googlemail\.com)$/i.test(email || "");
}

// Builds the href for the "Email" instant-contact icon. Plain `mailto:` for
// everyone, except when the signed-in user's own profile email is a Gmail
// address — then this opens Gmail's own compose view instead, with
// `authuser` set to that address so Gmail preselects the matching account
// rather than whichever Google account happens to be default. `body`/
// `subject` (both optional) — see js/dials.js's "Personalized email"
// feature: pre-fills the mail app's message body and/or subject line with
// that dial's own resolved template text, instead of leaving them blank.
// Omitted everywhere else. Gmail's compose URL names the subject param `su`
// rather than `subject` — everything else about it is identical.
//
// Both are percent-encoded by hand (encodeURIComponent, "%20" for a space)
// rather than via URLSearchParams — real, confirmed bug: URLSearchParams
// encodes a space as "+", which is correct HTML form-encoding but wrong for
// a mailto: URI (RFC 6068), where mail clients treat "+" as a literal plus
// sign rather than decoding it back to a space, so every space in the
// template showed up as a literal "+" in the composed message.
function buildEmailHref(targetEmail, body, subject) {
  const bodyParam = body ? `body=${encodeURIComponent(body)}` : "";
  if (isGmailAddress(ownEmail)) {
    const params = new URLSearchParams({ view: "cm", fs: "1", to: targetEmail, authuser: ownEmail });
    const subjectParam = subject ? `su=${encodeURIComponent(subject)}` : "";
    const extra = [subjectParam, bodyParam].filter(Boolean).join("&");
    return `https://mail.google.com/mail/?${params.toString()}${extra ? `&${extra}` : ""}`;
  }
  const subjectParam = subject ? `subject=${encodeURIComponent(subject)}` : "";
  const query = [subjectParam, bodyParam].filter(Boolean).join("&");
  return `mailto:${targetEmail}${query ? `?${query}` : ""}`;
}

// Full markup for the "Email" instant-contact icon — an <a> for the two
// cases that are just a plain navigation (Messages compose, or the legacy
// mailto:/Gmail link), a <button> with data-* attributes for the one case
// that isn't (an intern's quick-send modal, wired by wireQuickSendButtons
// below rather than a click handler baked in here, matching how every
// other icon in this file stays a plain, dependency-free string builder).
function emailActionHTML(targetEmail, body, subject) {
  if (canUseMessages() && ownHasMailbox === false) {
    return `<button type="button" class="contact-action-btn no-mailbox-email-btn" title="Email">${CONTACT_ICONS.mailto}</button>`;
  }
  if (canUseMessages()) {
    const params = new URLSearchParams({ compose: "1", to: targetEmail });
    if (subject) params.set("subject", subject);
    if (body) params.set("body", body);
    return `<a class="contact-action-btn" href="messages.html?${params.toString()}" title="Email">${CONTACT_ICONS.mailto}</a>`;
  }
  if (ownRole === "intern" && teamLeadMailbox) {
    return `<button type="button" class="contact-action-btn quick-send-email-btn" data-account-id="${escapeHtml(teamLeadMailbox.accountId)}" data-to="${escapeHtml(
      targetEmail
    )}" data-subject="${escapeHtml(subject || "")}" data-body="${escapeHtml(body || "")}" title="Email">${CONTACT_ICONS.mailto}</button>`;
  }
  return `<a class="contact-action-btn" href="${escapeHtml(buildEmailHref(targetEmail, body, subject))}" title="Email">${CONTACT_ICONS.mailto}</a>`;
}

// Wires click handling for any quick-send-email-btn inside `container` —
// opens the shared quick-send modal (js/quickSend.js) prefilled from the
// button's own data-* attributes. Call this after every render pass that
// might contain email icons, same as stopContactActionPropagation below
// (which itself still covers these buttons too, since it targets the same
// .contact-action-btn class).
export function wireQuickSendButtons(container) {
  container.querySelectorAll(".quick-send-email-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openQuickSend({
        accountId: btn.dataset.accountId,
        to: btn.dataset.to,
        subject: btn.dataset.subject,
        body: btn.dataset.body,
      });
    });
  });
}

// Builds the href for the "Text" instant-contact icon. Plain `sms:` for
// everyone — unlike buildEmailHref there's no Gmail-style provider hook for
// SMS on any platform, so this only ever varies by whether there's a
// pre-filled message body (see js/dials.js's "Personalized texting" advanced
// setting, the sms: equivalent of Personalized email). `?body=` is the
// widely-supported de-facto convention both iOS Messages and Android honor
// (there's no RFC for sms: the way mailto: has RFC 6068). Same hand-rolled
// encodeURIComponent as buildEmailHref, not URLSearchParams — the same "+"-
// for-space bug would otherwise apply here too.
export function buildSmsHref(phone, body) {
  const bodyParam = body ? `?body=${encodeURIComponent(body)}` : "";
  return `sms:${phone}${bodyParam}`;
}

// Texting an owner goes through the rep's own phone (an sms: link), never through the app's calling line. Cold texts are not
// allowed, so on dials the Text icon is a button that only works once the owner has shown interest (textGate = { allowed }),
// and every tap asks first. Clients and team members keep the plain sms: link (no textGate passed).
export const TEXT_LOCKED_NOTE = "Texting unlocks once the owner shows interest.";
export const TEXT_OK_STATUSES = ["callback_interested", "intro_call_scheduled"];
export const canTextDial = (d) => TEXT_OK_STATUSES.includes(d?.contact_status);
export function textIconHTML(phone, body, textGate) {
  const cls = "contact-action-btn contact-action-text";
  if (!textGate) return `<a class="contact-action-btn" href="${escapeHtml(buildSmsHref(phone, body))}" title="Text">${CONTACT_ICONS.sms}</a>`;
  if (!textGate.allowed) return `<button type="button" class="${cls} is-locked" disabled aria-disabled="true" title="${TEXT_LOCKED_NOTE}" aria-label="Text. ${TEXT_LOCKED_NOTE}">${CONTACT_ICONS.sms}</button>`;
  return `<button type="button" class="${cls}" data-sms="${escapeHtml(buildSmsHref(phone, body))}" title="Text" aria-label="Text">${CONTACT_ICONS.sms}</button>`;
}
export const textLockedNoteHTML = () => `<div class="help-text text-locked-note">${TEXT_LOCKED_NOTE}</div>`;

// Always asks before opening Messages. Resolves to true when the rep chose "Open Messages".
export function confirmOpenTexts(href) {
  return new Promise((resolve) => {
    const wrap = document.createElement("div");
    wrap.className = "text-confirm-backdrop";
    wrap.innerHTML = `<div class="text-confirm" role="alertdialog" aria-modal="true" aria-labelledby="textConfirmMsg">
      <p id="textConfirmMsg">Cold texts aren't allowed. Only text owners who have responded and confirmed interest.</p>
      <div class="text-confirm-actions"><button type="button" class="btn secondary" data-act="cancel">Cancel</button><button type="button" class="btn" data-act="open">Open Messages</button></div></div>`;
    const done = (ok) => { document.removeEventListener("keydown", onKey, true); wrap.remove(); if (ok) window.location.href = href; resolve(ok); };
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); done(false); } };
    wrap.addEventListener("click", (e) => { const a = e.target.closest("[data-act]"); if (a) done(a.dataset.act === "open"); else if (e.target === wrap) done(false); });
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(wrap);
    wrap.querySelector('[data-act="cancel"]').focus();
  });
}
// One page-wide handler (capture phase, so a row's own click handling never swallows it).
if (typeof document !== "undefined" && !window.__textConfirmWired) {
  window.__textConfirmWired = true;
  document.addEventListener("click", (e) => {
    const b = e.target.closest?.(".contact-action-text[data-sms]");
    if (!b) return;
    e.preventDefault(); e.stopPropagation();
    confirmOpenTexts(b.dataset.sms);
  }, true);
}

// Small pin icon shown next to a dial/client's location — opens that
// city/state in Google Maps in a new tab. Returns "" if there's no city/state
// to map. `extraClass` (optional) adds a modifier class for contexts that
// need slightly different positioning than the default (e.g. sitting in a
// flex row next to a "Location" field, vs. tucked inline after a header
// subtitle's text) — see .location-pin-link.pin-body-row in css/style.css.
export function locationPinLink(city, state, extraClass = "") {
  const loc = [city, state].filter(Boolean).join(", ");
  if (!loc) return "";
  const url = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(loc)}`;
  const cls = extraClass ? `location-pin-link ${extraClass}` : "location-pin-link";
  return `<a href="${url}" target="_blank" rel="noopener" class="${cls}" title="Open in Google Maps" onclick="event.stopPropagation()">${CONTACT_ICONS.pin}</a>`;
}

// Full labeled read-only row with quick-action icons (Timeline/Profile-style
// detail views). Only used in view mode — actions are hidden while editing.
// `extra` (optional) is raw HTML appended inside the same .contact-actions
// wrapper as the icons, after them — used by js/dials.js to add its own
// per-contact-method "contacted today" check circle without this shared
// module needing to know anything about that Dials-only feature. Every
// existing caller omits it, so output is unchanged for them.
// `personalizedEmailBody`/`personalizedEmailSubject` (optional, email kind
// only) / `personalizedTextingBody` (optional, phone kind only) — see
// contactActionIcons' own comment.
export function rfContact(label, value, kind, extra = "", personalizedEmailBody, personalizedEmailSubject, personalizedTextingBody) {
  const v = value ? String(value) : "";
  const actionsHTML = v
    ? contactActionIcons(kind === "phone" ? { phone: v, extra, personalizedTextingBody } : { email: v, extra, personalizedEmailBody, personalizedEmailSubject })
    : "";
  return `
    <div class="readonly-field">
      <div class="rf-label">${escapeHtml(label)}</div>
      <div class="rf-value-row">
        <div class="rf-value ${v ? "" : "empty"}">${v ? escapeHtml(v) : "Not provided"}</div>
        ${actionsHTML}
      </div>
    </div>`;
}

// One phone number's own labeled row (used by buildPhoneNumbersHTML below) —
// same layout as rfContact but with a fixed "(Mobile)"/"(Company)" suffix
// instead of a left-hand label, since both numbers share one "Phone numbers"
// section instead of each getting their own readonly-field. `extra` — see
// rfContact's comment above. `personalizedTextingBody` (optional) — same
// resolved text for either number (the template doesn't vary by which phone
// it's sent to), see buildPhoneNumbersHTML's own comment.
function phoneNumberRow(number, kind, extra = "", personalizedTextingBody, callDialId, method, textGate) {
  return `
    <div class="rf-value-row" style="margin-bottom: 8px;">
      <div class="rf-value">${escapeHtml(formatPhoneDisplay(number))} <span class="help-text" style="display:inline;">(${kind})</span></div>
      ${contactActionIcons({ phone: number, extra, personalizedTextingBody, dialId: callDialId, method, textGate })}
    </div>`;
}

// Shared "Phone numbers" read-only section — shows whichever of
// mobile_phone/company_phone are present on `entity` (a dial OR a client;
// both use these same two column names), each with its own instant-contact
// icons. Mobile is still the one used everywhere else for instant call/text
// (list rows, cards) — this is only about what's displayed here. `extraFor`
// (optional) — see rfContact's comment on `extra`; called once per present
// phone kind ("mobile"/"company") so a caller can give each its own extra
// HTML (js/dials.js uses this for its per-method check circle).
// `personalizedTextingBody` (optional) — see js/dials.js's "Personalized
// texting" advanced setting: when the signed-in user has it turned on,
// this is that dial's own resolved template text, pre-filling the Text
// icon's message body on BOTH numbers (mobile and company) instead of
// leaving it blank. Omitted everywhere else, same as
// personalizedEmailBody/-Subject on rfContact above.
export function buildPhoneNumbersHTML(entity, extraFor, personalizedTextingBody, callDialId, textGate) {
  const rows = [];
  // mobile_phone_unsure (dials only — see rowsToDials in js/dials.js): a
  // CSV listed the same number as both mobile and company, so it's saved
  // once here but not confirmed as either. Clients never have the flag.
  if (entity.mobile_phone) rows.push(phoneNumberRow(entity.mobile_phone, entity.mobile_phone_unsure ? "Unsure" : "Mobile", extraFor ? extraFor("mobile") : "", personalizedTextingBody, callDialId, "mobile", textGate));
  if (entity.company_phone) rows.push(phoneNumberRow(entity.company_phone, "Company", extraFor ? extraFor("company") : "", personalizedTextingBody, callDialId, "company", textGate));
  return `
    <div class="readonly-field">
      <div class="rf-label">Phone numbers</div>
      ${rows.length ? rows.join("") : `<div class="rf-value empty">Not provided</div>`}
      ${rows.length && textGate && !textGate.allowed ? textLockedNoteHTML() : ""}
    </div>`;
}

// Compact icon-only cluster (no label), for list/card rows. `phone` gets a
// text + call icon; `email` gets a mail icon. Either can be omitted. `extra`
// — see rfContact's comment above; only ever appended when at least one icon
// is actually rendered, since there's nothing to attach it to otherwise.
// `linkedin` (optional) is a fallback, not a fourth icon: only rendered when
// there's neither a phone NOR an email to instant-contact with at all, so a
// list row with nothing else still gets ONE quick action instead of an empty
// spot — never shown alongside a real phone/email icon. Same "no protocol"
// tolerance as rfWebsite (js/dials.js) — a bare "linkedin.com/in/..." value
// still gets a working link. `personalizedEmailBody`/`personalizedEmailSubject`
// (both optional) — see js/dials.js's "Personalized email" advanced setting:
// when the signed-in user has it turned on, these are that dial's own
// resolved template text (placeholders already substituted), pre-filling
// the mail app's message body and/or subject line instead of leaving them
// blank. `personalizedTextingBody` (optional) is the sms: equivalent, from
// the "Personalized texting" advanced setting — pre-fills the Text icon's
// message body the same way. Every other caller (Clients, and Dials' own
// detail-modal phone rows) omits these, so their output is unchanged.
export function contactActionIcons({ phone, email, linkedin, personalizedEmailBody, personalizedEmailSubject, personalizedTextingBody, extra = "", dialId, method, textGate } = {}) {
  const parts = [];
  if (phone) {
    parts.push(textIconHTML(phone, personalizedTextingBody, textGate));
    // contact-action-tel: hidden on desktop via CSS (html.is-desktop-device)
    // since a computer can't actually place a phone call through a tel: link.
    // Owner dials (dialId given) place the call inside the app (js/callSession.js, wired in
    // js/dials.js); everything else (clients, team members) keeps the plain tel: link.
    if (dialId) {
      parts.push(`<button type="button" class="contact-action-btn contact-action-tel contact-action-call" data-dial-id="${escapeHtml(dialId)}" data-tel="${escapeHtml(phone)}" data-method="${method || "mobile"}" title="Call">${CONTACT_ICONS.tel}</button>`);
    } else {
      parts.push(`<a class="contact-action-btn contact-action-tel" href="tel:${escapeHtml(phone)}" title="Call">${CONTACT_ICONS.tel}</a>`);
    }
  }
  if (email) {
    parts.push(
      emailActionHTML(email, personalizedEmailBody, personalizedEmailSubject)
    );
  }
  if (!phone && !email && linkedin) {
    const href = /^https?:\/\//i.test(linkedin) ? linkedin : `https://${linkedin}`;
    // The LinkedIn wordmark's own lowercase "in" lettermark, as plain text
    // rather than a hand-drawn SVG — more recognizable than an invented
    // glyph would be, and nothing to get subtly wrong.
    parts.push(`<a class="contact-action-btn" href="${escapeHtml(href)}" target="_blank" rel="noopener" title="LinkedIn"><span class="linkedin-glyph">in</span></a>`);
  }
  return parts.length ? `<div class="contact-actions">${parts.join("")}${extra}</div>` : "";
}

// Wires up stopPropagation on any contact-action-btn links inside `container`
// so tapping "call"/"text"/"email" inside a clickable list row doesn't also
// trigger the row's own click handler (which opens the detail view).
export function stopContactActionPropagation(container) {
  container.querySelectorAll(".contact-action-btn").forEach((a) => {
    a.addEventListener("click", (e) => e.stopPropagation());
  });
}
