/*
 * LOCAL-ONLY emulator harness — ADMIN seller verification-email resend
 * (app/api/admin/sellers/[uid]/verification-email,
 *  app/api/admin/sellers/verification-status).
 *
 * Firestore EMULATOR only. Same isolation pattern as
 * scripts/test/verification-email/run.mts: a throwaway service-account key
 * whose token mint is replaced by a fake; Identity Toolkit (ID-token lookup,
 * accounts:lookup by localId, accounts:sendOobCode) and Resend are answered
 * by an in-process fake fetch; EVERY other fetch is refused and fails the run.
 * The two seller accounts are FAKE accounts that only reuse the two support
 * case addresses — nothing is mailed, no real account is read.
 *
 * Run (via scripts/test/run-all.mjs):
 *   npx firebase emulators:exec --only firestore --project demo-yomico-test \
 *     "npx tsx --tsconfig scripts/test/mobile-variant/tsconfig.harness.json scripts/test/admin-seller-verification/run.mts"
 */

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST is not set. Run under `firebase emulators:exec`.");
  process.exit(2);
}

const PROJECT_ID = "demo-yomico-test";
process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.RESEND_API_KEY = "re_test_LOCALHARNESS";
for (const k of [
  "FIREBASE_SERVICE_ACCOUNT_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "RESEND_BASE_URL",
  "NEXT_PUBLIC_SITE_URL", "VERCEL", "VERCEL_ENV", "NEXT_PUBLIC_VERCEL_ENV", "NEXT_PUBLIC_USE_FIREBASE_EMULATORS",
  "FIREBASE_AUTH_EMULATOR_HOST", "FIREBASE_STORAGE_EMULATOR_HOST", "YOMICO_TEST_FAKE_AUTH_HOST",
]) delete process.env[k];

const FAKE_ACCESS_TOKEN = "fake-access-token-TEST";
{
  const { generateKeyPairSync } = await import("node:crypto");
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  process.env.FIREBASE_SERVICE_ACCOUNT_KEY = JSON.stringify({
    type: "service_account", project_id: PROJECT_ID, private_key_id: "throwaway", private_key: privateKey,
    client_email: `test@${PROJECT_ID}.iam.gserviceaccount.com`, client_id: "0",
    token_uri: "http://127.0.0.1:9/token",
  });
}

let pass = 0, fail = 0;
function record(name: string, ok: boolean, detail = "") {
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}\n`);
  ok ? pass++ : fail++;
}

// ---- log capture (for the no-address / no-link log checks) ----
const logLines: string[] = [];
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
  (console as any)[level] = (...args: unknown[]) => {
    logLines.push(args.map((a) => {
      if (a instanceof Error) return `${a.name}: ${a.message}\n${a.stack ?? ""}`;
      if (typeof a === "string") return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(" "));
  };
}

// ---- fake Auth accounts (by uid) ----
type FakeAccount = { email?: string; emailVerified: boolean; disabled?: boolean };
const accounts = new Map<string, FakeAccount>();
const SELLER_A = "seller-one@example.test";
const SELLER_B = "seller-two@example.test";
const ADMIN_EMAIL = "staff-admin@admin.example.test";

// ---- fake network ----
const FAKE_LINK_PREFIX = "https://fake-oob.invalid/verify?oobCode=FAKEOOB-";
let linkSeq = 0, msgSeq = 0;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
type Scripted = () => Response | Promise<Response>;
const okOob: Scripted = () => json(200, { oobLink: `${FAKE_LINK_PREFIX}${++linkSeq}` });
const okResend: Scripted = () => json(200, { id: `re-msg-${String(++msgSeq).padStart(4, "0")}` });
let oobScript: Scripted = okOob;
let resendScript: Scripted = okResend;
let lookupFails = false;
const calls = { idTokenLookup: 0, uidLookup: [] as string[][], oob: [] as any[], resend: [] as any[], refused: [] as string[] };
const seenLinks: string[] = [];
// Dummy Auth emulator host for E1 — the same value and role as in
// scripts/test/verification-email (section 16a): intercepted below, never contacted.
const AUTH_HOST = "127.0.0.1:59998";
const emulatorBase = `http://${AUTH_HOST}/identitytoolkit.googleapis.com/`;
const productionBase = "https://identitytoolkit.googleapis.com/";
// Where each link request went, and with which bearer.
const oobMeta: { base: "emulator" | "production"; auth: string | null }[] = [];
let tokenMints = 0;
function headerOf(init: any, name: string): string | null {
  const h = init?.headers;
  if (!h) return null;
  if (typeof h.get === "function") return h.get(name);
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? String(h[key]) : null;
}

globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? "";
  // Identity Toolkit is answered by this fake whether the app addresses
  // Google's endpoint or the (dummy) Auth emulator host.
  const base = url.startsWith(emulatorBase) ? emulatorBase : url.startsWith(productionBase) ? productionBase : null;
  let body: any = {};
  try { body = JSON.parse(init?.body ?? "{}"); } catch {}
  if (base && url.includes("/accounts:lookup")) {
    if (body.idToken !== undefined) {
      // ID token "test:<uid>" → the fake account's current state.
      calls.idTokenLookup++;
      const [t, uid] = String(body.idToken).split(":");
      const a = accounts.get(uid ?? "");
      if (t !== "test" || !a) return json(400, { error: { message: "INVALID_ID_TOKEN" } });
      return json(200, { users: [{ localId: uid, email: a.email, emailVerified: a.emailVerified }] });
    }
    calls.uidLookup.push(body.localId ?? []);
    if (lookupFails) return json(500, { error: { message: "INTERNAL" } });
    const users = (body.localId ?? []).filter((u: string) => accounts.has(u)).map((u: string) => {
      const a = accounts.get(u)!;
      return { localId: u, email: a.email, emailVerified: a.emailVerified, disabled: a.disabled === true };
    });
    return json(200, users.length ? { users } : {});
  }
  if (base && url === `${base}v1/projects/${PROJECT_ID}/accounts:sendOobCode`) {
    calls.oob.push(body);
    oobMeta.push({ base: base === emulatorBase ? "emulator" : "production", auth: headerOf(init, "authorization") });
    const res = await oobScript();
    try { const l = (await res.clone().json())?.oobLink; if (typeof l === "string") seenLinks.push(l); } catch {}
    return res;
  }
  if (url === "https://api.resend.com/emails") {
    calls.resend.push(body);
    return resendScript();
  }
  calls.refused.push(url.replace(/\?.*$/, "?…"));
  throw new Error("TEST HARNESS: unexpected network call refused");
}) as typeof fetch;

// ---- app under test ----
const sendRoute = await import("../../../app/api/admin/sellers/[uid]/verification-email/route.ts");
const statusRoute = await import("../../../app/api/admin/sellers/verification-status/route.ts");
const { getAdminApp, getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { clearAdminRoleCache } = await import("../../../lib/adminAccess.ts");
{
  const credential = getAdminApp().options.credential as { getAccessToken: () => Promise<unknown> } | undefined;
  if (!credential) { process.stderr.write("REFUSING TO RUN: no credential.\n"); process.exit(2); }
  const fakeMint = async () => {
    tokenMints++;
    return { access_token: FAKE_ACCESS_TOKEN, expires_in: 3600 };
  };
  credential.getAccessToken = fakeMint;
  if ((getAdminApp().options.credential as any)?.getAccessToken !== fakeMint) {
    process.stderr.write("REFUSING TO RUN: fake token mint not in place.\n"); process.exit(2);
  }
}
const db = getAdminDb();

const tok = (uid: string) => `test:${uid}`;
async function resend(token: string | null, uid: string, body?: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await sendRoute.POST(
    new Request(`http://localhost/api/admin/sellers/${encodeURIComponent(uid)}/verification-email`, {
      method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ uid }) },
  );
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed, text, retryAfter: res.headers.get("retry-after") };
}
async function status(token: string | null, uids: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await statusRoute.POST(new Request("http://localhost/api/admin/sellers/verification-status", {
    method: "POST", headers, body: JSON.stringify({ uids }),
  }));
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed, text };
}
const snap = () => ({ oob: calls.oob.length, resend: calls.resend.length });
const delta = (b: { oob: number; resend: number }) => ({ oob: calls.oob.length - b.oob, resend: calls.resend.length - b.resend });
const rateRef = (uid: string) => db.collection("rateLimits").doc(`verify-email_${uid}`);
async function age(uid: string, ms: number) {
  const d = ((await rateRef(uid).get()).data() ?? {}) as Record<string, any>;
  const patch: Record<string, number> = {};
  for (const f of ["windowStart", "lastAttemptAt", "providerBlockedUntil"]) if (typeof d[f] === "number") patch[f] = d[f] - ms;
  if (Object.keys(patch).length) await rateRef(uid).set(patch, { merge: true });
}
async function sellerData() {
  const out: Record<string, unknown> = {};
  for (const c of ["vendors", "vendors_public", "users", "adminRoles"]) {
    const s = await db.collection(c).get();
    out[c] = s.docs.map((d) => [d.id, d.data()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }
  return JSON.stringify(out);
}
async function auditFor(targetId: string) {
  const s = await db.collection("audit_logs").where("targetId", "==", targetId).get();
  return s.docs.map((d) => d.data());
}

try {
  for (const c of ["rateLimits", "vendors", "vendors_public", "users", "adminRoles", "audit_logs"]) await db.recursiveDelete(db.collection(c));
  clearAdminRoleCache();

  // Fake accounts. Admin: verified email + active adminRoles record.
  accounts.set("admin1", { email: ADMIN_EMAIL, emailVerified: true });
  accounts.set("adminUnverified", { email: "unverified-admin@admin.example.test", emailVerified: false });
  accounts.set("sellerA", { email: SELLER_A, emailVerified: false });
  accounts.set("sellerB", { email: SELLER_B, emailVerified: false });
  accounts.set("sellerVerified", { email: "verified-seller@seller.example.test", emailVerified: true });
  accounts.set("sellerDisabled", { email: "disabled-seller@seller.example.test", emailVerified: false, disabled: true });
  accounts.set("sellerNoEmail", { emailVerified: false });
  accounts.set("customer1", { email: "customer@customer.example.test", emailVerified: false });
  // sellerNoAccount: a vendors record but no Auth account.
  await db.collection("adminRoles").doc("admin1").set({ role: "admin", active: true, email: ADMIN_EMAIL });
  await db.collection("adminRoles").doc("adminUnverified").set({ role: "admin", active: true });
  for (const uid of ["sellerA", "sellerB", "sellerVerified", "sellerDisabled", "sellerNoEmail", "sellerNoAccount"]) {
    await db.collection("vendors").add({
      uid, email: accounts.get(uid)?.email ?? "", fullName: `Name ${uid}`, businessName: `Biz ${uid}`,
      status: "Pending", kycStatus: "Pending",
    });
    await db.collection("vendors_public").doc(uid).set({ uid, businessName: `Biz ${uid}`, status: "Pending" });
  }
  const dataBefore = await sellerData();
  const ADMIN = tok("admin1");

  // ============ authorization ============
  {
    const b = snap();
    const noAuth = await resend(null, "sellerA");
    const seller = await resend(tok("sellerB"), "sellerA");
    const customer = await resend(tok("customer1"), "sellerA");
    const selfSeller = await resend(tok("sellerA"), "sellerA");
    const unverifiedAdmin = await resend(tok("adminUnverified"), "sellerA");
    record("A1 no token → 401 UNAUTHENTICATED", noAuth.status === 401 && noAuth.body?.code === "UNAUTHENTICATED");
    record("A2 a seller, a customer, the seller themself and an UNVERIFIED admin are all refused 403 FORBIDDEN",
      [seller, customer, selfSeller, unverifiedAdmin].every((r) => r.status === 403 && r.body?.code === "FORBIDDEN"),
      [seller, customer, selfSeller, unverifiedAdmin].map((r) => r.status).join(","));
    record("A3 refused callers trigger no link, no email, no per-seller budget use",
      delta(b).oob === 0 && delta(b).resend === 0 && !(await rateRef("sellerA").get()).exists);
    const sNoAuth = await status(null, ["sellerA"]);
    const sSeller = await status(tok("sellerA"), ["sellerA"]);
    record("A4 status endpoint: 401 without a token, 403 for a non-admin", sNoAuth.status === 401 && sSeller.status === 403);
  }

  // ============ status endpoint ============
  {
    const r = await status(ADMIN, ["sellerA", "sellerB", "sellerVerified", "sellerDisabled", "sellerNoEmail", "sellerNoAccount", "customer1", "admin1"]);
    const s = r.body?.statuses ?? {};
    record("S1 admin gets per-seller states: UNVERIFIED / VERIFIED / DISABLED / NO_EMAIL / NO_ACCOUNT",
      r.status === 200 && s.sellerA === "UNVERIFIED" && s.sellerB === "UNVERIFIED" && s.sellerVerified === "VERIFIED" &&
      s.sellerDisabled === "DISABLED" && s.sellerNoEmail === "NO_EMAIL" && s.sellerNoAccount === "NO_ACCOUNT", JSON.stringify(s));
    record("S2 non-seller uids (a customer, an admin) are left out — sellers only",
      !("customer1" in s) && !("admin1" in s));
    record("S3 the status response contains no email address", !r.text.includes("@"));
    const tooMany = await status(ADMIN, Array.from({ length: 101 }, (_, i) => `u${i}`));
    const empty = await status(ADMIN, []);
    const bad = await status(ADMIN, ["ok", "a/b"]);
    record("S4 invalid input → 400 (more than 100, empty, an invalid id)",
      tooMany.status === 400 && empty.status === 400 && bad.status === 400);
  }

  // ============ refusals before any provider call ============
  {
    const b = snap();
    const notSeller = await resend(ADMIN, "customer1");
    const unknown = await resend(ADMIN, "nobody");
    const invalid = await resend(ADMIN, "a/b");
    record("R1 a uid without a vendors record (customer, unknown, invalid) → 404 SELLER_NOT_FOUND",
      [notSeller, unknown, invalid].every((r) => r.status === 404 && r.body?.code === "SELLER_NOT_FOUND"));
    const verified = await resend(ADMIN, "sellerVerified");
    record("R2 a VERIFIED seller is never sent an email: 200 ALREADY_VERIFIED, success, accurate message",
      verified.status === 200 && verified.body?.code === "ALREADY_VERIFIED" && verified.body?.success === true &&
      /already verified/i.test(verified.body?.message ?? ""));
    const disabled = await resend(ADMIN, "sellerDisabled");
    const noEmail = await resend(ADMIN, "sellerNoEmail");
    const noAccount = await resend(ADMIN, "sellerNoAccount");
    record("R3 disabled → 409 ACCOUNT_DISABLED; no email → 400 NO_EMAIL; no Auth account → 404 ACCOUNT_NOT_FOUND",
      disabled.status === 409 && disabled.body?.code === "ACCOUNT_DISABLED" &&
      noEmail.status === 400 && noEmail.body?.code === "NO_EMAIL" &&
      noAccount.status === 404 && noAccount.body?.code === "ACCOUNT_NOT_FOUND");
    record("R4 none of these generated a link, sent an email or used a per-seller budget",
      delta(b).oob === 0 && delta(b).resend === 0 &&
      !(await rateRef("sellerVerified").get()).exists && !(await rateRef("sellerDisabled").get()).exists);
    lookupFails = true;
    const lf = await resend(ADMIN, "sellerA");
    lookupFails = false;
    record("R5 an Auth lookup failure → 502 LOOKUP_FAILED, nothing sent", lf.status === 502 && lf.body?.code === "LOOKUP_FAILED" && delta(b).resend === 0);
  }

  // ============ success path (seller A) ============
  {
    const b = snap();
    const r = await resend(ADMIN, "sellerA", { email: "attacker@evil.example.test", to: "attacker@evil.example.test" });
    const mail = calls.resend.at(-1);
    const oob = calls.oob.at(-1);
    record("P1 admin resend for an unverified seller → 200 SENT with an accurate message",
      r.status === 200 && r.body?.code === "SENT" && r.body?.success === true && /sent/i.test(r.body?.message ?? ""), `${r.status} ${r.body?.code}`);
    const toList = Array.isArray(mail?.to) ? mail.to : [mail?.to];
    record("P2 exactly one link and one email, to the seller's REGISTERED address; the body's address is ignored",
      delta(b).oob === 1 && delta(b).resend === 1 && oob?.email === SELLER_A && oob?.requestType === "VERIFY_EMAIL" && oob?.returnOobLink === true &&
      toList.length === 1 && toList[0] === SELLER_A && !JSON.stringify(calls.oob.concat(calls.resend)).includes("evil.example"),
      `to=${JSON.stringify(mail?.to)}`);
    record("P3 the email carries the fresh link; the response NEVER contains the link, the code or the address",
      typeof mail?.html === "string" && mail.html.includes(seenLinks.at(-1)!) &&
      !r.text.includes("FAKEOOB") && !r.text.includes("fake-oob") && !r.text.includes("@"));
    const state = (await rateRef("sellerA").get()).data() as any;
    record("P4 the SHARED per-seller budget (rateLimits/verify-email_sellerA) was used", state?.count === 1 && typeof state?.lastAttemptAt === "number");
    const audit = await auditFor("sellerA");
    const sentAudit = audit.find((a) => a.details?.code === "SENT");
    record("P5 audit_logs: actor, target, action and code SENT (with the Resend id), no seller address or link",
      !!sentAudit && sentAudit.actorUid === "admin1" && sentAudit.action === "seller_verification_email_resend" &&
      /^re-msg-/.test(sentAudit.details?.resendId ?? "") &&
      !JSON.stringify(audit).includes(SELLER_A) && !JSON.stringify(audit).includes("FAKEOOB"));
  }

  // ============ cooldown / rate limit / shared budget ============
  {
    const b = snap();
    const again = await resend(ADMIN, "sellerA");
    record("C1 a second admin resend within 60s → 429 COOLDOWN with retryAfterSec, Retry-After header and a retry-time message; nothing sent",
      again.status === 429 && again.body?.code === "COOLDOWN" && typeof again.body?.retryAfterSec === "number" &&
      again.retryAfter === String(again.body.retryAfterSec) && /try again in \d+ (second|minute)/i.test(again.body?.message ?? "") && again.body.retryAfterSec > 0 && again.body.retryAfterSec <= 60 &&
      delta(b).oob === 0 && delta(b).resend === 0, `${again.status} ${again.body?.message}`);

    // The seller's OWN route shares the budget: after the admin send it is in cooldown too.
    const { POST: selfPOST } = await import("../../../app/api/auth/send-verification-email/route.ts");
    const self = await selfPOST(new Request("http://localhost/api/auth/send-verification-email", {
      method: "POST", headers: { authorization: `Bearer ${tok("sellerA")}` },
    }));
    const selfBody = await self.json();
    record("C2 the budget is shared with the seller's own resend: the seller is in COOLDOWN after the admin send",
      self.status === 429 && selfBody.code === "COOLDOWN" && delta(b).resend === 0);

    // Exhaust the 5-per-15-minute window (cooldown aged away each time).
    for (let i = 0; i < 4; i++) { await age("sellerA", 61_000); await resend(ADMIN, "sellerA"); }
    await age("sellerA", 61_000);
    const capped = await resend(ADMIN, "sellerA");
    record("C3 after 5 sends in 15 minutes → 429 RATE_LIMITED with a retry time in minutes; exactly 4 more emails were sent",
      capped.status === 429 && capped.body?.code === "RATE_LIMITED" && /try again in \d+ minute/i.test(capped.body?.message ?? "") &&
      delta(b).resend === 4, `${capped.body?.code} sent=${delta(b).resend}`);
  }

  // ============ provider throttle and failures (seller B) ============
  {
    oobScript = () => json(400, { error: { message: "TOO_MANY_ATTEMPTS_TRY_LATER" } });
    const b = snap();
    const t = await resend(ADMIN, "sellerB");
    oobScript = okOob;
    record("T1 Firebase TOO_MANY_ATTEMPTS_TRY_LATER → 429 PROVIDER_THROTTLED with retry time; nothing mailed; backoff recorded",
      t.status === 429 && t.body?.code === "PROVIDER_THROTTLED" && typeof t.body?.retryAfterSec === "number" && delta(b).resend === 0 &&
      typeof ((await rateRef("sellerB").get()).data() as any)?.providerBlockedUntil === "number");
    await db.collection("rateLimits").doc("verify-email_sellerB").delete();

    oobScript = () => json(400, { error: { message: "INVALID_CONTINUE_URI : SENTINEL-FREE-TEXT" } });
    const lf = await resend(ADMIN, "sellerB");
    oobScript = okOob;
    record("T2 link failure → 502 LINK_FAILED; provider free text is never returned",
      lf.status === 502 && lf.body?.code === "LINK_FAILED" && !lf.text.includes("SENTINEL"));
    await db.collection("rateLimits").doc("verify-email_sellerB").delete();

    resendScript = () => json(422, { name: "validation_error", message: "SENTINEL-FREE-TEXT", statusCode: 422 });
    const sf = await resend(ADMIN, "sellerB");
    resendScript = okResend;
    record("T3 Resend failure → 502 SEND_FAILED with a failure message; provider text never returned",
      sf.status === 502 && sf.body?.code === "SEND_FAILED" && sf.body?.success === false && !sf.text.includes("SENTINEL"));
    await db.collection("rateLimits").doc("verify-email_sellerB").delete();

    const ok = await resend(ADMIN, "sellerB");
    record("T4 seller B (second target address) gets SENT to its own registered address",
      ok.body?.code === "SENT" && JSON.stringify(calls.resend.at(-1)?.to).includes(SELLER_B) && !JSON.stringify(calls.resend.at(-1)?.to).includes(SELLER_A));
  }

  // ============ emulator boundary ============
  {
    const envKeys = [
      "NEXT_PUBLIC_USE_FIREBASE_EMULATORS", "NEXT_PUBLIC_FIREBASE_PROJECT_ID",
      "FIREBASE_AUTH_EMULATOR_HOST", "FIREBASE_STORAGE_EMULATOR_HOST",
    ] as const;
    const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
    try {
      // The full local emulator host set, as in scripts/test/verification-email
      // (16a/16b). Firestore is the real emulator (firebase emulators:exec);
      // Auth and Storage are dummy local hosts that are never contacted — Auth
      // requests are answered by the fake fetch above, and any other request
      // is refused and recorded (see I4).
      process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS = "true";
      process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = PROJECT_ID;
      process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
      process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:59997";
      await db.collection("rateLimits").doc("verify-email_sellerB").delete();
      const b = snap();
      const mintsBefore = tokenMints;
      const metaBefore = oobMeta.length;
      const r = await resend(ADMIN, "sellerB");
      const linkCalls = oobMeta.slice(metaBefore);
      record("E1 in local emulator mode the admin route NEVER calls Resend: NOT_CONFIGURED, no email; the link request went to the (faked) Auth EMULATOR with the owner bearer and no Google access token was minted",
        r.body?.code === "NOT_CONFIGURED" && delta(b).resend === 0 &&
        linkCalls.length === 1 && linkCalls[0].base === "emulator" && linkCalls[0].auth === "Bearer owner" &&
        tokenMints === mintsBefore && !r.text.includes("FAKEOOB") && !r.text.includes("fake-oob"),
        `${r.status} ${r.body?.code} link=${JSON.stringify(linkCalls)} mints=${tokenMints - mintsBefore}`);
    } finally {
      for (const k of envKeys) {
        if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
      }
    }
  }

  // ============ admin request budget ============
  {
    await db.collection("rateLimits").doc("admin-seller-verify-email_admin1").set({ windowStart: Date.now(), count: 30 });
    const b = snap();
    const r = await resend(ADMIN, "sellerB");
    record("L1 an admin over 30 resends per 10 minutes → 429 ADMIN_RATE_LIMITED, nothing sent",
      r.status === 429 && r.body?.code === "ADMIN_RATE_LIMITED" && delta(b).oob === 0 && delta(b).resend === 0);
  }

  // ============ invariants ============
  record("I1 seller data unchanged: vendors, vendors_public (status, kycStatus), users, adminRoles byte-identical",
    (await sellerData()) === dataBefore);
  record("I2 no seller's verification status was changed by any admin action",
    accounts.get("sellerA")!.emailVerified === false && accounts.get("sellerB")!.emailVerified === false);
  const logs = logLines.join("\n");
  record("I3 logs never contain a seller address, a link, an OOB code, a token or provider free text",
    !logs.includes(SELLER_A) && !logs.includes(SELLER_B) && !logs.includes("FAKEOOB") && !logs.includes("fake-oob") &&
    !logs.includes(FAKE_ACCESS_TOKEN) && !logs.includes("SENTINEL"));
  record("I4 every request stayed in-process (no real network)", calls.refused.length === 0, calls.refused.join(","));
} catch (error) {
  record("harness crashed", false, error instanceof Error ? `${error.name}: ${error.message}` : String(error));
}

process.stdout.write(`\n${pass}/${pass + fail} admin-seller-verification checks passed\n`);
process.exit(fail === 0 ? 0 : 1);
