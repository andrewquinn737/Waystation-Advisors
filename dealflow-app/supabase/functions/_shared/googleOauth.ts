// Google Workspace sign-in for IMAP/SMTP (XOAUTH2) through a service account with domain-wide delegation.
// Secret: GOOGLE_SA_JSON (the service account key file). Each Workspace admin authorises its client id for GOOGLE_SCOPE.
// Tokens are per mailbox and cached in the isolate for ~50 minutes.
import { xoauth2String } from "./msOauth.ts";

const GOOGLE_SCOPE = "https://mail.google.com/";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_IMAP = "imap.gmail.com", GOOGLE_SMTP = "smtp.gmail.com";

type Mailbox = {
  auth_method?: string | null; email_address?: string | null; username?: string | null;
  imap_host?: string | null; smtp_host?: string | null;
};

const cache = new Map<string, { token: string; exp: number }>();
const low = (s: unknown) => String(s ?? "").trim().toLowerCase();

export function usesGoogleOauth(account: { auth_method?: string | null }): boolean {
  return account.auth_method === "google_oauth";
}

// The key can open any mailbox on an authorised domain, so a token is only issued for the row's own address and only when
// both servers are Google's. Otherwise an edited row could send a token elsewhere or open someone else's mailbox.
export function googleMailboxProblem(a: Mailbox): string | null {
  if (low(a.imap_host) !== GOOGLE_IMAP || low(a.smtp_host) !== GOOGLE_SMTP) return "Google sign-in only works with imap.gmail.com and smtp.gmail.com.";
  if (!low(a.email_address) || low(a.username) !== low(a.email_address)) return "Google sign-in needs the username to be the mailbox's own address.";
  return null;
}

const b64url = (d: Uint8Array | string) => {
  const bytes = typeof d === "string" ? new TextEncoder().encode(d) : d;
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

async function signedJwt(sa: { client_email: string; private_key: string }, sub: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const body = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." +
    b64url(JSON.stringify({ iss: sa.client_email, sub, scope: GOOGLE_SCOPE, aud: TOKEN_URL, iat: now, exp: now + 3600 }));
  const der = Uint8Array.from(atob(sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(body));
  return body + "." + b64url(new Uint8Array(sig));
}

async function getGoogleToken(email: string): Promise<string> {
  const hit = cache.get(email);
  if (hit && hit.exp > Date.now()) return hit.token;
  let sa: { client_email: string; private_key: string };
  try { sa = JSON.parse(Deno.env.get("GOOGLE_SA_JSON") || ""); } catch { throw new Error("Google sign-in is not configured (GOOGLE_SA_JSON)."); }
  if (!sa?.client_email || !sa?.private_key) throw new Error("Google sign-in is not configured (GOOGLE_SA_JSON).");
  let assertion: string;
  try { assertion = await signedJwt(sa, email); } catch { throw new Error("GOOGLE_SA_JSON does not hold a usable private key."); }
  const r = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    signal: AbortSignal.timeout(10_000),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    const why = j.error === "unauthorized_client" ? "the domain's Google admin has not authorised the CRM yet" : String(j.error_description || j.error || r.status).slice(0, 200);
    throw new Error(`Google sign-in failed for ${email}: ${why}`);
  }
  cache.set(email, { token: j.access_token, exp: Date.now() + Math.min(Number(j.expires_in || 3600) - 600, 3000) * 1000 });
  return j.access_token;
}

// The ready-to-send XOAUTH2 string for this mailbox.
export async function googleXoauth(account: Mailbox): Promise<string> {
  const bad = googleMailboxProblem(account);
  if (bad) throw new Error(bad);
  const email = low(account.email_address);
  return xoauth2String(email, await getGoogleToken(email));
}
