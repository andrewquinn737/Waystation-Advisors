import { createClient } from "npm:@supabase/supabase-js@2";
import { simpleParser } from "npm:mailparser@3";
import { Buffer } from "node:buffer";
import { getMailboxPassword } from "../_shared/mailboxSecret.ts";
import { usesMsOauth, getMsToken, xoauth2String } from "../_shared/msOauth.ts";
import { usesGoogleOauth, googleXoauth } from "../_shared/googleOauth.ts";
import { hostIsPrivate } from "../_shared/hostGuard.ts";
import { imapConnect, imapLogin, imapAuthXoauth2, imapSelect, imapSearchUidsSince, imapFetchRaw, imapLogout, type ImapConn } from "./imap.ts";

const CRON_SHARED_SECRET = Deno.env.get("CRON_SHARED_SECRET") ?? "";
// Mailboxes are claimed from the database a few at a time (claim_email_accounts:
// stalest first, with a lease so two runs never read the same one) and read
// SYNC_CONCURRENCY at once. pg_cron starts several runs a minute (see the
// email-sync-poll job), so more mailboxes means more runs, not one longer run.
const SYNC_CONCURRENCY = 5;
const RUN_BUDGET_MS = 50_000; // stop claiming new mailboxes after this
const SOFT_ACCOUNT_MS = 20_000; // stop reading a busy mailbox and save progress
const HARD_ACCOUNT_MS = 35_000; // give up on a mailbox that stopped answering
const LEASE_SECONDS = 60; // must outlast HARD_ACCOUNT_MS
const CRON_FRESH_SECONDS = 25; // background, owner on the site now: leave a mailbox read this recently alone
const CRON_IDLE_SECONDS = 300; // background, owner not on the site
const USER_FRESH_SECONDS = 20; // same, when a person opens Messages or taps Sync now
// Kept small deliberately — a single invocation has a real memory/CPU
// budget (a 200-message-per-account backfill across several accounts hit
// WORKER_RESOURCE_LIMIT in testing). Each run resumes from the last_uid
// watermark, so a low cap only slows a fresh mailbox's first backfill.
const INITIAL_BACKFILL_COUNT = 15;
const MAX_MESSAGES_PER_RUN = 25;
// Only a preview is stored, so read just the start of each message: headers and
// text come first, attachments after. Keeps memory flat with several at once.
const PREVIEW_BYTES = 256 * 1024;
// Warm-up spam is checked by fetching just the Subject header (a few hundred
// bytes) so it costs almost nothing and never eats into the real-message cap
// above — otherwise a flood of warm-up mail would delay genuine replies.
const MAX_HEADER_SCANS_PER_RUN = 150;
// The warm-up software stamps every fake email's subject with this tag. Such
// mail is dropped before it is stored, so it never reaches the inbox and never
// triggers a notification. (A DB trigger on email_messages is the backstop.)
const WARMUP_SPAM_TAG = "BPMPVM7";
// Stored mail is a lightweight PREVIEW only (sender, recipients, subject,
// date, a 200-char snippet). The full body and attachments are read live from
// the mailbox when a message is opened (see email-live), and previews older
// than this many days are cleaned up daily (see runCleanup).
const RETENTION_DAYS = 30;

function isWarmupSpam(subject: string | undefined | null): boolean {
  return !!subject && subject.toUpperCase().includes(WARMUP_SPAM_TAG);
}

// verify_jwt is off for this function (the cron path has no user JWT), so
// the browser's Sync now button hits it cross-origin with a plain CORS
// preflight nothing else answers — without these headers/OPTIONS handling
// the preflight 405s and supabase-js reports "Failed to send a request to
// the Edge Function" before the real request is ever made.
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-secret",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } });
}

function normalizeSubject(subject: string | undefined | null): string {
  return (subject || "").replace(/^\s*(re|fwd?|fw)\s*:\s*/i, "").trim().toLowerCase();
}

function addrList(list: unknown): { address: string; name?: string }[] {
  if (!list) return [];
  const arr = Array.isArray(list) ? list : [list];
  const out: { address: string; name?: string }[] = [];
  for (const a of arr as any[]) {
    for (const v of a?.value || []) {
      if (v?.address) out.push({ address: v.address, name: v.name || undefined });
    }
  }
  return out;
}

// `held` lets the caller close the connection when the hard time limit passes.
interface Held { conn?: ImapConn; expired?: boolean }

async function syncOneAccount(admin: ReturnType<typeof createClient>, account: Record<string, any>, held: Held) {
  const startedAt = Date.now();
  if (await hostIsPrivate(account.imap_host)) throw new Error("Mail server resolves to a private address; sync is blocked.");
  const password = await getMailboxPassword(admin as any, account as any);
  const c = await imapConnect(account.imap_host, account.imap_port);
  held.conn = c;
  try {
    if (held.expired) throw new Error("Timed out connecting to the mail server.");
    if (usesGoogleOauth(account)) await imapAuthXoauth2(c, await googleXoauth(account)); else if (usesMsOauth(account)) await imapAuthXoauth2(c, xoauth2String(account.username, await getMsToken(account.username))); else await imapLogin(c, account.username, password);
    const { exists, uidValidity } = await imapSelect(c, "INBOX");

    let sinceUid = account.last_uid as number;
    if (account.uidvalidity && account.uidvalidity !== uidValidity) {
      sinceUid = 0;
    }

    // "n:*" always returns the newest message even when it is older than n, so
    // drop what was already read; otherwise every idle mailbox re-reads one email.
    const uids = (await imapSearchUidsSince(c, sinceUid)).filter((u) => u > sinceUid);
    const cap = sinceUid === 0 ? INITIAL_BACKFILL_COUNT : MAX_MESSAGES_PER_RUN;

    let maxUidSeen = sinceUid;
    let inserted = 0;
    let processed = 0;
    let scanned = 0;
    let skippedSpam = 0;
    let truncated = false;
    for (const uid of uids) {
      if (scanned >= MAX_HEADER_SCANS_PER_RUN || processed >= cap || Date.now() - startedAt > SOFT_ACCOUNT_MS) {
        truncated = true;
        break;
      }
      scanned += 1;

      // Cheap pre-check: Subject header only. Tagged warm-up mail is skipped
      // here (watermark still advances so it is never fetched again).
      const head = await imapFetchRaw(c, uid, "HEADER.FIELDS (SUBJECT)");
      if (head.length > 0) {
        // Only decode the header when it is actually encoded.
        const rawHead = new TextDecoder().decode(head).replace(/\r?\n[ \t]/g, "");
        const subject = rawHead.includes("=?") ? ((await simpleParser(Buffer.from(head))).subject as string | undefined) : rawHead;
        if (isWarmupSpam(subject)) {
          skippedSpam += 1;
          maxUidSeen = Math.max(maxUidSeen, uid);
          continue;
        }
      }
      processed += 1;

      const raw = await imapFetchRaw(c, uid, "", PREVIEW_BYTES);
      if (raw.length === 0) {
        maxUidSeen = Math.max(maxUidSeen, uid);
        continue;
      }
      const parsed = await simpleParser(Buffer.from(raw));

      if (isWarmupSpam(parsed.subject as string | undefined)) {
        skippedSpam += 1;
        maxUidSeen = Math.max(maxUidSeen, uid);
        continue;
      }

      const fromAddr = parsed.from?.value?.[0]?.address || "unknown";
      const fromName = parsed.from?.value?.[0]?.name || null;
      const toAddrs = addrList(parsed.to);
      const ccAddrs = addrList(parsed.cc);
      const messageId = parsed.messageId || null;
      const inReplyTo = parsed.inReplyTo || null;
      const references: string[] = Array.isArray(parsed.references)
        ? parsed.references
        : parsed.references
          ? [parsed.references]
          : [];

      let threadId: string | null = null;
      const candidateIds = [inReplyTo, ...references].filter(Boolean) as string[];
      if (candidateIds.length) {
        const { data: linked } = await admin
          .from("email_messages")
          .select("thread_id")
          .eq("account_id", account.id)
          .in("message_id", candidateIds)
          .limit(1)
          .maybeSingle();
        if (linked) threadId = linked.thread_id;
      }
      if (!threadId) {
        const normSubj = normalizeSubject(parsed.subject as string | undefined);
        if (normSubj) {
          const { data: recent } = await admin
            .from("email_messages")
            .select("thread_id, subject, from_address, to_addresses")
            .eq("account_id", account.id)
            .gte("sent_at", new Date(Date.now() - 1000 * 60 * 60 * 24 * 120).toISOString())
            .order("sent_at", { ascending: false })
            .limit(50);
          const participants = new Set([fromAddr, ...toAddrs.map((a) => a.address)].map((s) => s.toLowerCase()));
          const match = (recent || []).find((r: any) => {
            if (normalizeSubject(r.subject) !== normSubj) return false;
            const rParticipants = [r.from_address, ...(r.to_addresses || []).map((a: any) => a.address)].map((s: string) => s.toLowerCase());
            return rParticipants.some((p) => participants.has(p));
          });
          if (match) threadId = match.thread_id;
        }
      }

      let clientId: string | null = null;
      for (const addr of [fromAddr, ...toAddrs.map((a) => a.address), ...ccAddrs.map((a) => a.address)]) {
        const { data: matchId } = await admin.rpc("match_email_to_client", { p_address: addr });
        if (matchId) {
          clientId = matchId as string;
          break;
        }
      }

      // Out-of-office / auto-replies: Auto-Submitted (anything but "no"), X-Autoreply / X-Autorespond, Precedence: auto_reply.
      // The database also recognises the usual subjects; this catches the ones that only announce themselves in headers.
      const hdr = (n: string) => String(parsed.headers?.get(n) ?? "").toLowerCase();
      const isAutoReply = (hdr("auto-submitted") !== "" && hdr("auto-submitted") !== "no") || parsed.headers?.has("x-autoreply") || parsed.headers?.has("x-autorespond") || /auto[_-]?reply/.test(hdr("precedence"));

      const plain = ((parsed.text as string) || (typeof parsed.html === "string" ? parsed.html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ") : "")).replace(/[ \t]+/g, " ").trim();
      const snippet = plain.replace(/\s+/g, " ").slice(0, 200);
      // Bounce notices name the failed address in a machine-readable part; keep it next to the text.
      const isBounce = /^(mailer-daemon|postmaster|mail-daemon)@/i.test(fromAddr || "") || /undeliver|delivery status notification|delivery has failed|returned mail|failure notice/i.test(parsed.subject || "");
      const dsn = isBounce ? (Buffer.from(raw).toString("latin1").match(/^(Final-Recipient|Original-Recipient|Status|Action|Diagnostic-Code|X-Failed-Recipients):.*$/gim) || []).join("\n").slice(0, 2000) : "";

      // Preview only: the body is on the row just long enough for the database to spot bounces and
      // "please stop" replies (AFTER INSERT triggers), then cleared below. Opening the message reads it
      // live from the mailbox by imap_uid (email-live).
      const insertPayload: Record<string, unknown> = {
        account_id: account.id,
        imap_uid: uid,
        message_id: messageId,
        in_reply_to: inReplyTo,
        direction: "inbound",
        from_address: fromAddr,
        from_name: fromName,
        to_addresses: toAddrs,
        cc_addresses: ccAddrs,
        subject: parsed.subject || null,
        body_text: (dsn ? dsn + "\n" : "") + plain.slice(0, 8000) || null,
        body_html: null,
        snippet,
        client_id: clientId,
        sent_at: parsed.date ? new Date(parsed.date).toISOString() : new Date().toISOString(),
      };
      if (threadId) insertPayload.thread_id = threadId;
      if (isAutoReply) insertPayload.is_auto_reply = true;

      let { error: insertErr } = await admin.from("email_messages").insert(insertPayload);
      if (insertErr && !/duplicate key/i.test(insertErr.message)) {
        // One retry: a busy moment must not lose the email (the watermark moves on).
        await new Promise((done) => setTimeout(done, 750));
        ({ error: insertErr } = await admin.from("email_messages").insert(insertPayload));
      }
      if (insertErr) {
        if (!/duplicate key/i.test(insertErr.message)) {
          console.error(`email-sync: insert failed for account ${account.id} uid ${uid}:`, insertErr.message);
        }
      } else {
        inserted += 1;
        // cleared again right away; the nightly cleanup catches any miss
        await admin.from("email_messages").update({ body_text: null }).eq("account_id", account.id).eq("imap_uid", uid).eq("direction", "inbound");
      }
      maxUidSeen = Math.max(maxUidSeen, uid);
    }

    await admin
      .from("email_accounts")
      .update({ last_uid: maxUidSeen, uidvalidity: uidValidity, last_synced_at: new Date().toISOString(), last_sync_error: null, sync_lease_until: null })
      .eq("id", account.id);

    return { account_id: account.id, label: account.label, exists, synced: processed, inserted, skippedSpam, truncated };
  } finally {
    await imapLogout(c);
  }
}

async function syncWithLimit(admin: ReturnType<typeof createClient>, account: Record<string, any>) {
  const held: Held = {};
  let timer: number | undefined;
  try {
    return await Promise.race([
      syncOneAccount(admin, account, held),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          held.expired = true;
          try { held.conn?.conn.close(); } catch { /* already closed */ }
          reject(new Error("The mail server took too long to answer."));
        }, HARD_ACCOUNT_MS);
      }),
    ]);
  } catch (e) {
    const message = String(e);
    console.error(`email-sync: account ${account.id} (${account.label}) failed:`, message);
    await admin.from("email_accounts").update({ last_sync_error: message, last_synced_at: new Date().toISOString(), sync_lease_until: null }).eq("id", account.id);
    return { account_id: account.id, label: account.label, error: message };
  } finally {
    clearTimeout(timer);
  }
}

// Daily housekeeping (pg_cron -> { cleanup: true }). Keeps stored mail a
// small preview set:
//  - inbound previews older than RETENTION_DAYS and NOT linked to a client are
//    deleted (with any stored attachment files). The real email stays in the
//    mailbox, and the UID watermark means it is never re-synced.
//  - everything else that old (client-linked inbound, all outbound) keeps its
//    row but loses any stored body, so threads, follow-up detection and the
//    daily send cap keep working.
async function runCleanup(admin: ReturnType<typeof createClient>) {
  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400000).toISOString();
  let deletedRows = 0;
  let removedFiles = 0;
  const { data: old } = await admin
    .from("email_messages")
    .select("id")
    .eq("direction", "inbound")
    .is("client_id", null)
    .lt("sent_at", cutoff)
    .limit(500);
  const ids = (old || []).map((r: any) => r.id);
  if (ids.length) {
    const { data: atts } = await admin.from("email_attachments").select("storage_path").in("message_id", ids);
    const paths = (atts || []).map((a: any) => a.storage_path).filter(Boolean);
    if (paths.length) {
      await admin.storage.from("email-attachments").remove(paths);
      removedFiles = paths.length;
    }
    await admin.from("email_attachments").delete().in("message_id", ids);
    await admin.from("email_messages").delete().in("id", ids);
    deletedRows = ids.length;
  }
  const { data: stripped } = await admin
    .from("email_messages")
    .update({ body_text: null, body_html: null })
    .lt("sent_at", cutoff)
    .or("body_text.not.is.null,body_html.not.is.null")
    .select("id");
  return { deletedRows, removedFiles, bodiesStripped: (stripped || []).length };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS_HEADERS });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
  const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  let body: { account_id?: string; cleanup?: boolean } = {};
  try {
    body = await req.json();
  } catch {
    // no body is fine — defaults apply
  }

  const cronSecret = req.headers.get("x-cron-secret");
  let ownerFilter: string | null = null;
  let fromCron = true;

  if (CRON_SHARED_SECRET && cronSecret === CRON_SHARED_SECRET && body.cleanup) {
    return jsonResponse({ ok: true, cleanup: await runCleanup(admin) });
  }

  if (!CRON_SHARED_SECRET || cronSecret !== CRON_SHARED_SECRET) {
    fromCron = false;
    const authHeader = req.headers.get("Authorization") || "";
    const jwt = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!jwt) return jsonResponse({ error: "Missing authorization." }, 401);
    const { data: callerData, error: callerErr } = await admin.auth.getUser(jwt);
    if (callerErr || !callerData?.user) return jsonResponse({ error: "Your session isn't valid." }, 401);
    const { data: callerProfile } = await admin.from("profiles").select("role").eq("id", callerData.user.id).single();
    if (!callerProfile || !["team_lead", "admin", "intern", "independent_lead"].includes(callerProfile.role)) {
      return jsonResponse({ error: "You can't sync mail." }, 403);
    }
    if (callerProfile.role !== "admin") ownerFilter = callerData.user.id;
  }

  const startedAt = Date.now();
  const results: unknown[] = [];
  let claimError: string | null = null;
  async function worker() {
    while (!claimError && Date.now() - startedAt < RUN_BUDGET_MS) {
      const { data, error } = await admin.rpc("claim_email_accounts", {
        p_limit: 1,
        p_owner: ownerFilter,
        p_account: body.account_id ?? null,
        // Grows with the run's age, so a mailbox read in this run is never due again before the run ends.
        p_fresh_seconds: body.account_id ? 5 : (fromCron ? CRON_FRESH_SECONDS : USER_FRESH_SECONDS) + Math.ceil((Date.now() - startedAt) / 1000),
        p_lease_seconds: LEASE_SECONDS,
        p_idle_seconds: fromCron ? CRON_IDLE_SECONDS : 0,
      });
      if (error) { claimError = error.message; return; }
      const account = (data as Record<string, any>[] | null)?.[0];
      if (!account) return;
      results.push(await syncWithLimit(admin, account));
      if (body.account_id) return;
    }
  }
  await Promise.all(Array.from({ length: body.account_id ? 1 : SYNC_CONCURRENCY }, worker));
  if (claimError) return jsonResponse({ error: claimError }, 500);

  return jsonResponse({ ok: true, results });
});
