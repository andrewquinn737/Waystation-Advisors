// The in-call bar (bottom of the screen): who's being called, state + timer, live captions,
// mute / open the dial / hang up, and — once the call is over — its summary. It never blocks the
// page, so the dial can be opened (and its category changed) while the call is running.
import { escapeHtml } from "./clientForm.js";
import { buildSmsHref, confirmOpenTexts, TEXT_LOCKED_NOTE } from "./contactIcons.js";

let el = null;

// A voicemail greeting (or "forwarded to voicemail") from their side, and nothing more from them once the caller started talking.
// A call screener ("record your name… please stay on the line") answers again after the caller speaks, so it is not voicemail.
const VM = /\b(voice ?mail|mailbox|leave (me )?(a|your) (message|name)|after the (tone|beep)|not available|can'?t (get to|come to|take) (the|your) (phone|call))/i;
function soundsLikeVoicemail(lines) {
  const first = lines.findIndex((l) => l.speaker === "intern");
  const before = (first < 0 ? lines : lines.slice(0, first)).filter((l) => l.speaker !== "intern");
  const after = first < 0 ? [] : lines.slice(first).filter((l) => l.speaker !== "intern");
  return before.some((l) => VM.test(l.text)) && after.length === 0;
}

const DEFAULT_OUTCOMES = [["callback_interested", "Talked – interested"], ["busy_callback", "Call back"], ["no_response", "No answer"], ["not_interested", "Not interested"], ["unable_to_contact", "Wrong / dead number"]];

// needsOutcome(): true while this call still has no outcome; Close and Next company wait for one then.
// onSuggest(status | null): called once the call ends, with the outcome the transcript points to (voicemail -> "no_response").
// text: { phone, allowed() } adds a Text button (opens the rep's own Messages app after a confirm; only once the owner has shown interest).
// getAbout(): promise of { bio, faq } for the list's buyer, shown as a collapsible "About the client".
export function openCallPanel({ name, company, text, getAbout, onHangup, onMute, onDtmf, onOutcome, onNext, outcomes, needsOutcome, onSuggest }) {
  const OUTCOMES = outcomes?.length ? outcomes : DEFAULT_OUTCOMES;
  el?.remove();
  el = document.createElement("div");
  el.className = "call-panel";
  el.innerHTML = `
    <div class="call-keypad hidden">
      <div class="call-keypad-digits"></div>
      <div class="call-keypad-grid">${[["1",""],["2","ABC"],["3","DEF"],["4","GHI"],["5","JKL"],["6","MNO"],["7","PQRS"],["8","TUV"],["9","WXYZ"],["*",""],["0",""],["#",""]].map(([k, l]) => `<button type="button" class="call-key" data-key="${k}"><span class="call-key-num">${k}</span><span class="call-key-letters">${l || "&nbsp;"}</span></button>`).join("")}</div>
    </div>
    <div class="call-panel-top">
      <div class="call-panel-who"><strong>${escapeHtml(name || "Call")}</strong>${company ? `<span>${escapeHtml(company)}</span>` : ""}</div>
      <div class="call-panel-meta"><span class="call-panel-state">Preparing…</span><span class="call-panel-timer"></span></div>
    </div>
    <div class="call-panel-about hidden"></div>
    <div class="call-panel-captions"></div>
    <div class="call-panel-summary hidden"></div>
    <div class="call-panel-warn hidden"></div>
    <div class="call-panel-outcome hidden"></div>
    <div class="call-panel-actions">
      <button type="button" class="btn secondary" data-act="mute">Mute</button>
      <button type="button" class="btn secondary" data-act="keypad">Keypad</button>
      ${text?.phone ? `<button type="button" class="btn secondary call-text-btn" data-act="text">Text</button>` : ""}
      <button type="button" class="btn call-hangup" data-act="hangup">Hang up</button>
    </div>`;
  document.body.appendChild(el);
  // The bar floats over the bottom of the screen. While it is open, popups get bottom padding of the bar's height (and scroll past it),
  // so More, Prev / Next and Save are never hidden under it.
  const barEl = el;
  const syncBar = () => document.documentElement.style.setProperty("--call-bar-h", Math.ceil(barEl.getBoundingClientRect().height + 24 + 16) + "px");
  document.body.classList.add("has-call-bar");
  syncBar();
  let ro = null;
  try { ro = new ResizeObserver(syncBar); ro.observe(barEl); } catch { /* old browser: the height at open time stays */ }
  const $ = (s) => el.querySelector(s);
  const caps = $(".call-panel-captions");
  let timer = null, startedAt = 0, muted = false, lines = [];

  // Fire on the finger lifting (pointerup) as well as on click: the page-wide double-tap-zoom
  // blocker (noZoom.js) cancels the click of any tap that comes within 300 ms of another, which on a
  // phone could swallow a button. The click that follows a touch is skipped so nothing fires twice.
  const onTap = (btn, fn) => {
    let lastTouch = 0;
    btn.addEventListener("pointerup", (e) => { if (e.pointerType === "touch") { lastTouch = Date.now(); fn(); } });
    btn.addEventListener("click", () => { if (Date.now() - lastTouch > 700) fn(); });
  };
  onTap(el.querySelector('[data-act="hangup"]'), () => onHangup?.());

  // Keypad (for phone menus / extensions): sits attached to the top of the bar; each key sends a tone.
  const pad = $(".call-keypad"), typed = $(".call-keypad-digits"), padBtn = el.querySelector('[data-act="keypad"]');
  let digits = "";
  onTap(padBtn, () => {
    const show = pad.classList.contains("hidden");
    pad.classList.toggle("hidden", !show);
    padBtn.classList.toggle("active", show);
  });
  pad.querySelectorAll(".call-key").forEach((k) => onTap(k, () => {
    digits = (digits + k.dataset.key).slice(-24);
    typed.textContent = digits;
    onDtmf?.(k.dataset.key);
  }));
  // Text: the rep's own phone, never the calling line. Locked until the owner has shown interest (the outcome can change during the call).
  const textBtn = el.querySelector('[data-act="text"]');
  const syncText = () => {
    if (!textBtn?.isConnected) return;
    const ok = !!text.allowed?.();
    textBtn.disabled = !ok; textBtn.classList.toggle("is-locked", !ok);
    textBtn.title = ok ? "Text" : TEXT_LOCKED_NOTE;
  };
  if (textBtn) {
    syncText();
    textBtn.addEventListener("click", () => { if (text.allowed?.()) confirmOpenTexts(buildSmsHref(text.phone)); });
  }
  const textTimer = textBtn ? setInterval(syncText, 1500) : null;
  if (getAbout) getAbout().then((a) => {
    const box = barEl.isConnected && barEl.querySelector(".call-panel-about");
    if (!box || !a || (!a.bio && !a.faq)) return;
    const part = (l, t) => (t ? `<div class="about-client-part"><div class="rf-label">${l}</div><div class="about-client-text">${escapeHtml(t)}</div></div>` : "");
    box.innerHTML = `<details class="about-client"><summary>About the client</summary>${part("Client bio", a.bio)}${part("FAQ", a.faq)}</details>`;
    box.classList.remove("hidden");
    syncBar();
  }).catch(() => {});
  const muteBtn = el.querySelector('[data-act="mute"]');
  const showMuted = () => {
    muteBtn.textContent = muted ? "Unmute" : "Mute";
    muteBtn.classList.toggle("is-muted", muted);
    el.classList.toggle("is-muted", muted);
  };
  muteBtn.addEventListener("click", () => {
    muted = !muted;
    showMuted();
    onMute?.(muted);
  });

  const drawCaptions = (interim) => {
    const shown = lines.slice(-3).map((l) => `<div><b>${l.speaker === "intern" ? "You" : "Them"}:</b> ${escapeHtml(l.text)}</div>`);
    if (interim) shown.push(`<div class="interim"><b>${interim.speaker === "intern" ? "You" : "Them"}:</b> ${escapeHtml(interim.text)}</div>`);
    caps.innerHTML = shown.join("");
  };

  return {
    // A red line above the buttons (e.g. the phone interrupted the microphone); '' clears it.
    warn(text) { const w = $(".call-panel-warn"); w.textContent = text || ""; w.classList.toggle("hidden", !text); },
    state(text) { $(".call-panel-state").textContent = text; },
    startTimer() {
      startedAt = Date.now();
      timer = setInterval(() => {
        const s = Math.floor((Date.now() - startedAt) / 1000);
        $(".call-panel-timer").textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
      }, 1000);
    },
    addLine(l) { lines.push(l); drawCaptions(); },
    interim(i) { drawCaptions(i); },
    note(text) { caps.innerHTML = `<div class="interim">${escapeHtml(text)}</div>`; },
    ended(text) {
      clearInterval(timer);
      $(".call-panel-state").textContent = text || "Call ended";
      el.querySelector('[data-act="mute"]').remove();
      el.querySelector('[data-act="keypad"]')?.remove(); // nothing to dial once the call is over
      $(".call-keypad")?.classList.add("hidden");
      const h = el.querySelector('[data-act="hangup"]');
      h.textContent = "Close"; h.classList.remove("call-hangup"); h.classList.add("secondary");
      const box = $(".call-panel-outcome");
      const askFirst = () => {
        const m = box.querySelector(".call-outcome-msg");
        if (m) m.textContent = "Pick how the call went first, so it is counted.";
        box.classList.add("needs-outcome");
      };
      h.onclick = () => { if (needsOutcome?.()) return askFirst(); this.close(); };
      const suggest = onOutcome && soundsLikeVoicemail(lines) ? "no_response" : null;
      onSuggest?.(suggest);
      // One tap logs the outcome (written to the dial AND linked to this call by the database), another moves to the next company.
      if (onOutcome || onNext) {
        box.classList.remove("hidden");
        box.innerHTML = (onOutcome ? `<div class="call-outcome-label">How did it go?${suggest ? ` <span class="call-outcome-hint">Sounds like voicemail</span>` : ""}</div><div class="call-outcome-chips">${OUTCOMES.map(([v, l]) => `<button type="button" class="btn secondary call-outcome-chip${v === suggest ? " suggested" : ""}" data-v="${v}">${l}</button>`).join("")}</div><div class="call-outcome-msg help-text"></div>` : "") +
          (onNext ? `<button type="button" class="btn call-next" data-act="next">Next company</button>` : "");
        box.querySelectorAll(".call-outcome-chip").forEach((b) => onTap(b, async () => {
          const ok = await onOutcome(b.dataset.v);
          if (ok) box.classList.remove("needs-outcome");
          box.querySelectorAll(".call-outcome-chip").forEach((x) => x.classList.toggle("active", ok && x === b));
          box.querySelector(".call-outcome-msg").textContent = ok ? (b.dataset.v === "busy_callback" || b.dataset.v === "callback_interested" ? "Saved. Pick the callback time." : b.dataset.v === "intro_call_scheduled" ? "Saved. Enter the intro call time." : "Saved to this call.") : "Not saved. Open the company card to set the outcome, or check what is missing.";
        }));
        const nx = box.querySelector('[data-act="next"]');
        if (nx) onTap(nx, () => { if (needsOutcome?.()) return askFirst(); this.close(); onNext(); });
      }
    },
    // An outcome saved elsewhere (No answer logged by itself, or picked on the card) shows on the bar too.
    markOutcome(v) {
      if (!barEl.isConnected) return;
      const box = barEl.querySelector(".call-panel-outcome");
      box.classList.remove("needs-outcome");
      box.querySelectorAll(".call-outcome-chip").forEach((x) => x.classList.toggle("active", x.dataset.v === v));
      const m = box.querySelector(".call-outcome-msg"); if (m) m.textContent = "Saved to this call.";
    },
    summary(text) {
      const s = $(".call-panel-summary");
      s.textContent = text; s.classList.remove("hidden");
    },
    close() {
      clearInterval(timer); clearInterval(textTimer); ro?.disconnect(); el?.remove(); el = null;
      document.body.classList.remove("has-call-bar"); document.documentElement.style.removeProperty("--call-bar-h");
    },
  };
}
