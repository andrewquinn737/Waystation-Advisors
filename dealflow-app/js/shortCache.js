// Remembers a small lookup for ten minutes in this browser tab, so moving between pages doesn't ask the server for it every time.
// Only a real answer is kept: "nothing found" is asked again on the next page (e.g. right after someone connects a mailbox).
const TTL_MS = 10 * 60 * 1000;
const full = (key) => `sc_${key}`;

export async function remember(key, load) {
  try {
    const hit = JSON.parse(sessionStorage.getItem(full(key)) || "null");
    if (hit && Date.now() - hit.at < TTL_MS) return hit.v;
  } catch { /* storage blocked: just ask */ }
  const v = await load();
  const empty = v == null || (Array.isArray(v) && !v.length);
  try { if (!empty) sessionStorage.setItem(full(key), JSON.stringify({ at: Date.now(), v })); } catch { /* full or blocked */ }
  return v;
}

export function forgetAll() {
  try { Object.keys(sessionStorage).filter((k) => k.startsWith("sc_")).forEach((k) => sessionStorage.removeItem(k)); } catch { /* storage blocked */ }
}
