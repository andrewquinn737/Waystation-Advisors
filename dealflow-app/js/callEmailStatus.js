// Lead card: one line saying what happened with this lead's automatic after-call emails (waiting, sent, or not sent and why).
import { supabase } from "./supabaseClient.js";
import { escapeHtml } from "./clientForm.js";
import { prettyDate } from "./copyCommon.js";

export function callEmailLine(rows) {
  const e = [...(rows || [])].sort((a, b) => b.step - a.step)[0];
  if (!e) return null;
  const nth = e.step === 1 ? "1st" : "2nd";
  if (e.replied_at) return { text: `Replied to the ${nth} after-call email`, tone: "good" };
  if (e.bounced_at) return { text: "After-call email bounced", tone: "bad" };
  if (e.status === "sent") return { text: `${nth} after-call email sent ${prettyDate(e.sent_at)}`, tone: "active" };
  if (e.status === "waiting" || e.status === "queued") return { text: `${nth} after-call email waiting to send`, tone: "wait", why: e.reason };
  return { text: `${nth} after-call email not sent`, tone: "stop", why: e.reason };
}
export async function showCallEmailStatus(dialId) {
  const { data, error } = await supabase.from("call_emails").select("step,status,reason,sent_at,replied_at,bounced_at").eq("dial_id", dialId);
  const el = document.getElementById("callEmailStatus");   // the card may have been redrawn, or moved to another lead, while this loaded
  if (error || !el || el.dataset.dial !== dialId) return;
  const line = callEmailLine(data);
  if (!line) return;
  el.innerHTML = `<span class="seq-badge seq-${line.tone}">${escapeHtml(line.text)}</span>${line.why ? ` <span class="seq-reason">${escapeHtml(line.why)}</span>` : ""}`;
  el.classList.remove("hidden");
}
