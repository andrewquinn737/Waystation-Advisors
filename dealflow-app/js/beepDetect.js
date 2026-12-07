// Hears the voicemail BEEP on the incoming call audio. Used by the Powerdialer in places where calls are not transcribed (two-party-consent
// states), where the greeting can't be read. It is a purely local check of loudness and pitch on the incoming sound: nothing is recorded,
// stored or sent anywhere. A beep is one steady, isolated tone (a person's voice is a stack of changing harmonics, so it never looks like
// this), so hanging up when one is heard is safe.
import { soundContext } from "./dialerSounds.js";

const N = 2048; // samples per analysis block (about 43 ms)

// Magnitude spectrum in dB of one block of samples (Blackman window, radix-2 FFT).
export function spectrumDb(samples) {
  const n = samples.length, re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1)) + 0.08 * Math.cos((4 * Math.PI * i) / (n - 1));
    re[i] = samples[i] * w;
  }
  for (let i = 1, j = 0; i < n; i++) { // bit reversal
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2, tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
  const out = new Float32Array(n / 2);
  for (let i = 0; i < out.length; i++) out[i] = 20 * Math.log10(Math.hypot(re[i], im[i]) / n * 4 + 1e-12);
  return out;
}

// feed(dbSpectrum, binHz) -> true once a steady isolated tone has lasted `minToneSec` in a row. Distances are in Hz and time is in
// seconds, so it behaves the same at any sample rate.
export function makeBeepDetector({ minHz = 350, maxHz = 2600, minToneSec = 0.28, isolatedDb = 28, floorDb = -62, near = 3, farHz = 450, stableHz = 50 } = {}) {
  let run = 0, lastBin = -1;
  return function feed(db, binHz) {
    const far = Math.max(near + 2, Math.round(farHz / binHz)), need = Math.max(3, Math.ceil(minToneSec * binHz));
    const lo = Math.max(1, Math.floor(minHz / binHz)), hi = Math.min(db.length - 2, Math.ceil(maxHz / binHz));
    let peak = -Infinity, pk = -1;
    for (let i = lo; i <= hi; i++) if (db[i] > peak) { peak = db[i]; pk = i; }
    let tone = false;
    if (pk > 0 && peak > floorDb) {
      // Isolated: everything within `far` of the peak (apart from its own main lobe) is far quieter. A voice has other harmonics close by.
      let loudestNeighbour = -Infinity;
      for (let i = Math.max(0, pk - far); i <= Math.min(db.length - 1, pk + far); i++) if (Math.abs(i - pk) > near && db[i] > loudestNeighbour) loudestNeighbour = db[i];
      tone = peak - loudestNeighbour >= isolatedDb;
    }
    const steady = lastBin < 0 || Math.abs(pk - lastBin) * binHz <= stableHz;
    run = tone ? (steady || run === 0 ? run + 1 : 1) : 0;
    lastBin = tone ? pk : -1;
    return run >= need;
  };
}

// Watches a call's incoming MediaStream; calls onBeep() once when a voicemail beep is heard. Returns stop().
export function startBeepWatch(stream, onBeep) {
  const ctx = soundContext();
  if (!ctx || !stream) return () => {};
  let src = null, proc = null, mute = null, fired = false;
  try {
    const detect = makeBeepDetector(), binHz = ctx.sampleRate / N;
    src = ctx.createMediaStreamSource(stream);
    proc = ctx.createScriptProcessor(N, 1, 1); // runs on the audio clock, so a background tab still hears the beep
    mute = ctx.createGain(); mute.gain.value = 0; // the processor must be connected to run; this keeps it silent
    proc.onaudioprocess = (e) => {
      if (fired) return;
      if (detect(spectrumDb(e.inputBuffer.getChannelData(0)), binHz)) { fired = true; try { onBeep(); } catch { /* ignore */ } }
    };
    src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
  } catch { /* no beep detection on this browser: the transcript and ring limit still work */ }
  return () => { fired = true; try { src?.disconnect(); proc?.disconnect(); mute?.disconnect(); } catch { /* already gone */ } if (proc) proc.onaudioprocess = null; };
}
