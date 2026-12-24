// node --test tools/testenv/google_oauth.test.mjs : Google mailbox sign-in helper (throwaway key, fake token endpoint)
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const shared = join(dirname(fileURLToPath(import.meta.url)), "../../dealflow-app/supabase/functions/_shared");
const dir = mkdtempSync(join(tmpdir(), "goauth-"));
for (const f of ["googleOauth.ts", "msOauth.ts"]) writeFileSync(join(dir, f), readFileSync(join(shared, f)));

const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const env = { GOOGLE_SA_JSON: JSON.stringify({ client_email: "crm@x.iam.gserviceaccount.com", private_key: privateKey }) };
globalThis.Deno = { env: { get: (k) => env[k] } };
let calls = [], reply = { status: 200, body: { access_token: "tok", expires_in: 3599 } };
globalThis.fetch = async (url, o) => { calls.push({ url, body: o.body }); return new Response(JSON.stringify(reply.body), { status: reply.status }); };
const g = await import(join(dir, "googleOauth.ts"));
const box = (over = {}) => ({ auth_method: "google_oauth", email_address: "a@d.com", username: "a@d.com", imap_host: "imap.gmail.com", smtp_host: "smtp.gmail.com", ...over });

test("signs a valid assertion for the mailbox and caches the token", async () => {
  const s = atob(await g.googleXoauth(box()));
  assert.equal(s, "user=a@d.com\x01auth=Bearer tok\x01\x01");
  const [h, p, sig] = calls[0].body.get("assertion").split(".");
  const v = createVerify("RSA-SHA256"); v.update(`${h}.${p}`);
  assert.ok(v.verify(publicKey, Buffer.from(sig, "base64url")));
  const c = JSON.parse(Buffer.from(p, "base64url"));
  assert.equal(c.sub, "a@d.com"); assert.equal(c.scope, "https://mail.google.com/"); assert.equal(c.aud, "https://oauth2.googleapis.com/token");
  await g.googleXoauth(box()); assert.equal(calls.length, 1);
  await g.googleXoauth(box({ email_address: "b@d.com", username: "b@d.com" })); assert.equal(calls.length, 2);
});
test("never issues a token for another server or another person's address", async () => {
  calls = [];
  for (const o of [{ imap_host: "evil.com" }, { smtp_host: "evil.com" }, { imap_host: "imap.gmail.com.evil.com" }, { username: "boss@d.com" }, { username: "", email_address: "" }])
    await assert.rejects(g.googleXoauth(box(o)));
  assert.equal(calls.length, 0);
});
test("a refused domain reads clearly", async () => {
  reply = { status: 401, body: { error: "unauthorized_client" } };
  await assert.rejects(g.googleXoauth(box({ email_address: "c@d.com", username: "c@d.com" })), /has not authorised/);
});
