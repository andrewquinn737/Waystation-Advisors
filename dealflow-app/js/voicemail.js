// Does what the other side just said sound like a voicemail greeting (or a call screener)? Used by the Powerdialer to hang up the
// moment a machine starts talking, instead of waiting for the beep. It reads the live transcript, so it only works on calls that
// are being transcribed. The phrases are deliberately the ones a person almost never says when picking up their own phone; a plain
// "not available" is NOT here, since a person can say that too.
const PATTERNS = [
  /leave (me |us )?(a|your|the) (brief |short |detailed )?(message|name|number)/,
  /leave (a )?(brief |short )?(voice ?mail|callback)/,
  /after the (tone|beep)/,
  /at the (tone|beep)/,
  /(wait for|until) the (tone|beep)/,
  /voice ?mail/,
  /voice messag/,
  /mail ?box/,
  /record (a|your|the|my) (message|name|reason)/,
  /(press|hit) (pound|the pound|the hash|#)/,
  /when you (are|re|ve) (finished|done)( recording)?/,
  /(re ?record|start recording|begin recording)/,
  /please record/,
  /(person|party|customer|subscriber|number) you (are|re|have) (trying to reach|calling|called|dialed)/,
  /you (have|ve) reached/,
  /(can ?not|can t|unable to|not able to) (come to|get to|take|answer) (the|your|my) (phone|call)/,
  /(can ?not|can t|unable to) take your call/,
  /(has|have) been forwarded to/,
  /not available to take your call/,
  /(sorry|apologize) (i|we) (missed|am unable|are unable|can t)/,
  /not accepting (any )?(voice ?mail|messages?|calls)/,
  /(has|have) not been set up/,
  /not set up (for|to)/,
  /automated (voice|answering|messaging)/,
  /forwarded to/,
  /(not|no longer) in service/,
  /has been disconnected/,
];
export function looksLikeVoicemail(text) {
  const t = String(text || "").toLowerCase().replace(/['’`]/g, " ").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  if (t.length < 8) return false;
  return PATTERNS.some((re) => re.test(t));
}
