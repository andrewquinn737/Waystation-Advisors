// Small sounds for the Powerdialer. While it dials the carrier's ringing is muted (js/callSession.js quietRinging) so you can do something
// else; instead there is a barely audible tick now and then to show it is still working, and a clearer two-note chime the moment
// someone picks up. One AudioContext, made inside the Start tap (so phones allow it) and kept for the whole page.
let ctx = null;
export function primeSounds() {
  try {
    if (!ctx || ctx.state === "closed") ctx = new (window.AudioContext || window.webkitAudioContext)();
    ctx.resume?.().catch?.(() => {});
  } catch { ctx = null; }
}
function note(freq, at, dur, vol) {
  if (!ctx) return;
  try {
    const t0 = ctx.currentTime + at, osc = ctx.createOscillator(), g = ctx.createGain();
    osc.type = "sine"; osc.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(vol, t0 + 0.02);        // quick fade in and out: no clicks
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g); g.connect(ctx.destination);
    osc.start(t0); osc.stop(t0 + dur + 0.05);
  } catch { /* sound is a nicety, never an error */ }
}
// The shared context (made in the Start tap), for the beep detector.
export function soundContext() { return ctx && ctx.state !== "closed" ? ctx : null; }
export function softTick() { note(520, 0, 0.09, 0.025); }
export function pickupChime() { note(784, 0, 0.16, 0.16); note(1175, 0.14, 0.26, 0.16); try { navigator.vibrate?.(180); } catch { /* not on every device */ } }
