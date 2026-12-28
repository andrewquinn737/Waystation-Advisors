// Tells the server this person is using the site, so their inbox is checked about every 30 seconds instead of every 5 minutes.
// One tiny call a minute, only while the page is on screen and has been touched in the last 5 minutes. Failures are ignored:
// the inbox is then simply checked at the slower pace.
import { supabase } from "./supabaseClient.js";

const BEAT_MS = 60 * 1000;
const AWAY_MS = 5 * 60 * 1000;
const KEY = "ws_presence_at"; // shared by every tab, so five open tabs still send one call a minute

let lastTouch = Date.now();
let started = false;

export const isPresent = () => document.visibilityState === "visible" && Date.now() - lastTouch < AWAY_MS;

function beat() {
  if (!isPresent()) return;
  try {
    if (Date.now() - Number(localStorage.getItem(KEY) || 0) < BEAT_MS - 5000) return;
    localStorage.setItem(KEY, String(Date.now()));
  } catch { /* storage blocked: just send it */ }
  supabase.rpc("touch_presence").then(() => {}, () => {});
}

export function startPresence() {
  if (started) return;
  started = true;
  for (const ev of ["pointerdown", "keydown", "scroll", "touchstart"]) {
    addEventListener(ev, () => { const back = Date.now() - lastTouch > AWAY_MS; lastTouch = Date.now(); if (back) beat(); }, { passive: true, capture: true });
  }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { lastTouch = Date.now(); beat(); } });
  beat();
  setInterval(beat, BEAT_MS);
}
