// "Autodial" — a per-user setting in the Dials page's Advanced settings popup
// (profiles.autodial_enabled). When on, choosing a dial's category (js/dials.js status dropdown)
// immediately moves to the next "uncontacted" (white) dial in the list being worked and starts the
// call to its first listed number. It does not run for "Accepted intro call" (the form may still be
// open) or when a call is still in progress. The behaviour itself lives in dials.js
// (autodialTarget / runAutodial); this is just the on/off switch row, same look as the other
// Advanced-settings rows.
import { supabase } from "./supabaseClient.js";

export function wireAutodialToggle(rowBtn, switchEl, profile) {
  if (!rowBtn || !switchEl) return;
  const render = () => {
    const on = profile.autodial_enabled === true;
    switchEl.classList.toggle("on", on);
    switchEl.setAttribute("aria-checked", String(on));
  };
  render();
  rowBtn.addEventListener("click", async () => {
    const next = profile.autodial_enabled !== true;
    profile.autodial_enabled = next;
    render();
    const { error } = await supabase.from("profiles").update({ autodial_enabled: next }).eq("id", profile.id);
    if (error) {
      console.error("Failed to update autodial_enabled", error);
      profile.autodial_enabled = !next;
      render();
    }
  });
}

// Generic on/off row for a boolean profiles column (used for "Transcript calling", which defaults to ON).
export function wireProfileToggle(rowBtn, switchEl, profile, column, defaultOn = false) {
  if (!rowBtn || !switchEl) return;
  const isOn = () => (profile[column] === undefined || profile[column] === null ? defaultOn : profile[column] === true);
  const render = () => {
    const on = isOn();
    switchEl.classList.toggle("on", on);
    switchEl.setAttribute("aria-checked", String(on));
  };
  render();
  rowBtn.addEventListener("click", async () => {
    const next = !isOn();
    profile[column] = next;
    render();
    const { error } = await supabase.from("profiles").update({ [column]: next }).eq("id", profile.id);
    if (error) {
      console.error(`Failed to update ${column}`, error);
      profile[column] = !next;
      render();
    }
  });
}

// Autodial and Powerdialer are two ways of working the list, so only one can be on: turning one on turns the other off.
// onChange() lets the page show or hide its Powerdialer controls.
export function wireDialerToggles({ autoRow, autoSwitch, powerRow, powerSwitch, profile, onChange }) {
  if (!autoRow || !autoSwitch || !powerRow || !powerSwitch) return;
  const paint = (sw, on) => { sw.classList.toggle("on", on); sw.setAttribute("aria-checked", String(on)); };
  const render = () => { paint(autoSwitch, profile.autodial_enabled === true); paint(powerSwitch, profile.powerdialer_enabled === true); };
  render();
  const save = async (patch) => {
    const before = { autodial_enabled: profile.autodial_enabled, powerdialer_enabled: profile.powerdialer_enabled };
    Object.assign(profile, patch);
    render(); onChange?.();
    const { error } = await supabase.from("profiles").update(patch).eq("id", profile.id);
    if (error) { console.error("Failed to update dialer setting", error); Object.assign(profile, before); render(); onChange?.(); }
  };
  autoRow.addEventListener("click", () => {
    const next = profile.autodial_enabled !== true;
    save(next ? { autodial_enabled: true, powerdialer_enabled: false } : { autodial_enabled: false });
  });
  powerRow.addEventListener("click", () => {
    const next = profile.powerdialer_enabled !== true;
    save(next ? { powerdialer_enabled: true, autodial_enabled: false } : { powerdialer_enabled: false });
  });
}
