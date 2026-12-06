/*
 * LOCAL-ONLY emulator harness — verification email send policy
 * (app/api/auth/send-verification-email, lib/verificationEmailPolicy.ts).
 *
 * Firestore EMULATOR only (the per-uid rateLimits document). Nothing leaves
 * this process:
 *   - Sections 0–14 drive the route's PRODUCTION branch (no Auth emulator):
 *     the Admin app uses a throwaway, locally generated service-account key
 *     (the existing harness pattern) whose credential's getAccessToken() is
 *     replaced — verified before any request — by a fake returning a fixed
 *     test string, and Identity Toolkit
 *     (ID-token lookups, accounts:sendOobCode) and Resend
 *     (POST https://api.resend.com/emails) are answered by the fake fetch.
 *   - Section 16 switches on Auth-emulator mode (the fake, never-contacted
 *     host, or the NEXT_PUBLIC emulator flag) and proves the route stops at
 *     the Resend boundary: no Resend request, NOT_CONFIGURED (finding H1).
 *   - EVERY other fetch is refused and recorded as a failure (no real network).
 *   - No real Google access token can be minted (fake mint, throwaway key,
 *     unroutable token_uri); the generated "links" are fixed fake strings.
 * Elapsed time is simulated by shifting the stored timestamps back.
 *
 * Run:
 *   npx firebase emulators:exec --only firestore --project demo-yomico-test \
 *     "npx tsx --tsconfig scripts/test/mobile-variant/tsconfig.harness.json scripts/test/verification-email/run.mts"
 */

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST is not set. Run under `firebase emulators:exec`.");
  process.exit(2);
}

const PROJECT_ID = "demo-yomico-test";
const AUTH_HOST = "127.0.0.1:59998"; // intercepted below, never contacted
process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.RESEND_API_KEY = "re_test_LOCALHARNESS";
for (const k of [
  "FIREBASE_SERVICE_ACCOUNT_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "RESEND_BASE_URL",
  "NEXT_PUBLIC_SITE_URL", "VERCEL", "VERCEL_ENV", "NEXT_PUBLIC_VERCEL_ENV", "NEXT_PUBLIC_USE_FIREBASE_EMULATORS",
  "FIREBASE_AUTH_EMULATOR_HOST", "FIREBASE_STORAGE_EMULATOR_HOST", "YOMICO_TEST_FAKE_AUTH_HOST",
]) delete process.env[k];

// Admin credential for the production branch — the existing harness pattern
// (admin-access, customer-account, …): a THROWAWAY RSA key generated here, so
// firebase-admin builds a real ServiceAccountCredential, which is what its
// Firestore client accepts (an arbitrary credential object is refused). The
// Firestore client talks only to the emulator and never uses it to mint.
// The route's own token mint (credential.getAccessToken) is replaced below,
// before any request, with a fake returning a fixed test string; the harness
// refuses to run unless that replacement is verified. token_uri points at an
// unroutable loopback port as a second guard against any real token request.
const FAKE_ACCESS_TOKEN = "fake-access-token-TEST";
let tokenMints = 0;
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

// ---------------------------------------------------------------- results
let pass = 0, fail = 0;
function record(name: string, ok: boolean, detail = "") {
  // stdout directly: console.* is captured for the log-safety checks.
  process.stdout.write(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}\n`);
  ok ? pass++ : fail++;
}

// ---------------------------------------------------------------- log capture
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

// ---------------------------------------------------------------- fake network
const FAKE_LINK_PREFIX = "https://fake-oob.invalid/verify?oobCode=FAKEOOB-";
const SENTINEL = "SENTINEL-FREE-TEXT";
let linkSeq = 0;
let msgSeq = 0;

type Scripted = () => Response | Promise<Response>;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const okOob: Scripted = () => json(200, { kind: "identitytoolkit#GetOobConfirmationCodeResponse", oobLink: `${FAKE_LINK_PREFIX}${++linkSeq}` });
const okResend: Scripted = () => json(200, { id: `re-msg-${String(++msgSeq).padStart(4, "0")}` });
let oobScript: Scripted = okOob;
let resendScript: Scripted = okResend;

const calls = {
  lookup: 0,
  oob: [] as { auth: string | null; base: "emulator" | "production"; body: any }[],
  resend: [] as { body: any }[],
  refused: [] as string[],
};
const seenLinks: string[] = [];

function headerOf(init: any, name: string): string | null {
  const h = init?.headers;
  if (!h) return null;
  if (typeof h.get === "function") return h.get(name);
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? String(h[key]) : null;
}

globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url ?? "";
  const emulatorBase = `http://${AUTH_HOST}/identitytoolkit.googleapis.com/`;
  const productionBase = "https://identitytoolkit.googleapis.com/";
  const authBase = url.startsWith(emulatorBase) ? emulatorBase : url.startsWith(productionBase) ? productionBase : null;
  if (authBase && url.includes("/accounts:lookup")) {
    calls.lookup++;
    let body: any = {};
    try { body = JSON.parse(init?.body ?? "{}"); } catch {}
    const parts = String(body.idToken ?? "").split(":");
    if (parts[0] !== "test" || !parts[1]) return json(400, { error: { message: "INVALID_ID_TOKEN" } });
    return json(200, { users: [{ localId: parts[1], email: parts[2] || undefined, emailVerified: parts[3] === "true" }] });
  }
  if (authBase && url === `${authBase}v1/projects/${PROJECT_ID}/accounts:sendOobCode`) {
    let body: any = {};
    try { body = JSON.parse(init?.body ?? "{}"); } catch {}
    calls.oob.push({ auth: headerOf(init, "authorization"), base: authBase === emulatorBase ? "emulator" : "production", body });
    const res = await oobScript();
    try { const l = (await res.clone().json())?.oobLink; if (typeof l === "string") seenLinks.push(l); } catch {}
    return res;
  }
  if (url === "https://api.resend.com/emails") {
    let body: any = {};
    try { body = JSON.parse(init?.body ?? "{}"); } catch {}
    calls.resend.push({ body });
    return resendScript();
  }
  calls.refused.push(url.replace(/\?.*$/, "?…"));
  throw new Error("TEST HARNESS: unexpected network call refused");
}) as typeof fetch;

// ---------------------------------------------------------------- app under test
const { POST } = await import("../../../app/api/auth/send-verification-email/route.ts");
const { getAdminApp, getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { EMAIL_FROM } = await import("../../../lib/siteConfig.ts");
const policy = await import("../../../lib/verificationEmailPolicy.ts");
const { VERIFICATION_EMAIL_LIMITS: L } = policy;

// Replace the token mint on the credential instance the route will use, and
// verify it took effect before anything can call it. app.options returns
// credential instances by reference, so the route sees this same object.
{
  const credential = getAdminApp().options.credential as { getAccessToken: () => Promise<unknown> } | undefined;
  if (!credential) {
    process.stderr.write("REFUSING TO RUN: the Admin app has no credential.\n");
    process.exit(2);
  }
  const fakeMint = async () => {
    tokenMints++;
    return { access_token: FAKE_ACCESS_TOKEN, expires_in: 3600 };
  };
  credential.getAccessToken = fakeMint;
  const seen = getAdminApp().options.credential as { getAccessToken?: unknown } | undefined;
  if (seen !== credential || seen?.getAccessToken !== fakeMint) {
    process.stderr.write("REFUSING TO RUN: could not confirm the fake token mint is in place.\n");
    process.exit(2);
  }
}
const db = getAdminDb();

const emailOf = (uid: string) => `${uid}@seller.example.test`;
const tokenOf = (uid: string, verified = false) => `test:${uid}:${emailOf(uid)}:${verified}`;
const usedEmails: string[] = [];
const usedTokens: string[] = [];

async function call(token: string | null, body?: unknown) {
  if (token) {
    usedTokens.push(token);
    const email = token.split(":")[2];
    if (email) usedEmails.push(email);
  }
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await POST(new Request("http://localhost/api/auth/send-verification-email", {
    method: "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  const text = await res.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch {}
  return { status: res.status, body: parsed, text, retryAfter: res.headers.get("retry-after") };
}

const rateRef = (uid: string) => db.collection("rateLimits").doc(`verify-email_${uid}`);
async function rate(uid: string): Promise<Record<string, any> | null> {
  const s = await rateRef(uid).get();
  return s.exists ? (s.data() as Record<string, any>) : null;
}
/** Simulate elapsed time: move the named stored timestamps back by `ms`. */
async function age(uid: string, ms: number, fields = ["windowStart", "lastAttemptAt", "providerBlockedUntil"]) {
  const d = (await rate(uid)) || {};
  const patch: Record<string, number> = {};
  for (const f of fields) if (typeof d[f] === "number") patch[f] = d[f] - ms;
  if (Object.keys(patch).length) await rateRef(uid).set(patch, { merge: true });
}
function snapshotCalls() {
  return { oob: calls.oob.length, resend: calls.resend.length };
}
function delta(before: { oob: number; resend: number }) {
  return { oob: calls.oob.length - before.oob, resend: calls.resend.length - before.resend };
}
const toList = (to: unknown) => (Array.isArray(to) ? to : [to]);

try {
  // ============ 0. Pure policy ============
  {
    const now = 1_000_000_000_000;
    const a = policy.admitVerificationAttempt(null, now);
    const cool = policy.admitVerificationAttempt({ windowStart: now, count: 1, lastAttemptAt: now }, now + 10_000);
    const capped = policy.admitVerificationAttempt({ windowStart: now, count: 5, lastAttemptAt: now }, now + 120_000);
    const blocked = policy.admitVerificationAttempt({ windowStart: now, count: 5, lastAttemptAt: now, providerBlockedUntil: now + L.providerBackoffMs }, now + 1_000);
    const reset = policy.admitVerificationAttempt({ windowStart: now, count: 5, lastAttemptAt: now }, now + L.windowMs + 1);
    record("0a policy: first attempt admitted; cooldown, cap and provider block refuse in that precedence; window resets after 15 min",
      a.admitted && !cool.admitted && cool.code === "COOLDOWN" && cool.retryAfterSec === 50 &&
      !capped.admitted && capped.code === "RATE_LIMITED" &&
      !blocked.admitted && blocked.code === "PROVIDER_THROTTLED" &&
      reset.admitted && reset.next.count === 1,
      JSON.stringify({ cool, capped: !capped.admitted && capped.code, blocked: !blocked.admitted && blocked.code }));
    record("0b limits: 60s cooldown, 5 per 15 min (unchanged), 15 min provider backoff",
      L.cooldownMs === 60_000 && L.maxPerWindow === 5 && L.windowMs === 900_000 && L.providerBackoffMs === 900_000);
    const yes = ["TOO_MANY_ATTEMPTS_TRY_LATER", "TOO_MANY_ATTEMPTS_TRY_LATER : We have blocked all requests", " TOO_MANY_ATTEMPTS_TRY_LATER"];
    const no = ["EMAIL_NOT_FOUND", "INVALID_CONTINUE_URI : x", "QUOTA_EXCEEDED", "TOO_MANY_ATTEMPTS_TRY_LATERX", "x TOO_MANY_ATTEMPTS_TRY_LATER", "", null, 400];
    record("0c throttle detection: only Firebase's TOO_MANY_ATTEMPTS_TRY_LATER identifier, never another error",
      yes.every((m) => policy.isProviderThrottle(m)) && no.every((m) => !policy.isProviderThrottle(m)));
  }

  // ============ 1. Success ============
  {
    const uid = "ve_ok";
    const before = snapshotCalls();
    const r = await call(tokenOf(uid));
    const d = delta(before);
    const oob = calls.oob.at(-1);
    const mail = calls.resend.at(-1);
    const doc = await rate(uid);
    record("1  success (production branch): 200 SENT; one sendOobCode on the real host (VERIFY_EMAIL, returnOobLink, server continue URL, token's email, the Admin credential's access token); one Resend send to the token's email from YOMICO carrying the link; link never in the response",
      r.status === 200 && r.body?.success === true && r.body?.code === "SENT" &&
      d.oob === 1 && d.resend === 1 && tokenMints >= 1 &&
      oob?.body?.requestType === "VERIFY_EMAIL" && oob?.body?.returnOobLink === true &&
      oob?.body?.continueUrl === "https://yomico.in" && oob?.body?.email === emailOf(uid) &&
      oob?.base === "production" && oob?.auth === `Bearer ${FAKE_ACCESS_TOKEN}` &&
      toList(mail?.body?.to).length === 1 && toList(mail?.body?.to)[0] === emailOf(uid) && mail?.body?.from === EMAIL_FROM &&
      typeof mail?.body?.html === "string" && mail.body.html.includes(seenLinks.at(-1) ?? "\u0000") &&
      !r.text.includes("FAKEOOB") && !r.text.includes(emailOf(uid)) &&
      doc?.count === 1 && typeof doc?.lastAttemptAt === "number",
      JSON.stringify({ status: r.status, code: r.body?.code, d }));
    record("1b the SENT log line carries the uid and the Resend message id (no address)",
      logLines.some((l) => l.includes('"code":"SENT"') && l.includes(`"uid":"${uid}"`) && /"resendId":"re-msg-\d{4}"/.test(l)));
  }

  // ============ 2. Already verified ============
  {
    const uid = "ve_verified";
    const before = snapshotCalls();
    const r = await call(tokenOf(uid, true));
    record("2  already verified: 200 ALREADY_VERIFIED; no link request, no email, no rate-limit write",
      r.status === 200 && r.body?.code === "ALREADY_VERIFIED" && r.body?.alreadyVerified === true &&
      delta(before).oob === 0 && delta(before).resend === 0 && (await rate(uid)) === null,
      JSON.stringify(r.body));
  }

  // ============ 3. Cooldown ============
  {
    const uid = "ve_cooldown";
    const first = await call(tokenOf(uid));
    const before = snapshotCalls();
    const second = await call(tokenOf(uid));
    const doc = await rate(uid);
    record("3  cooldown: a second request within 60s → 429 COOLDOWN with retryAfterSec (and Retry-After); no Firebase/Resend call; nothing consumed",
      first.body?.code === "SENT" && second.status === 429 && second.body?.code === "COOLDOWN" &&
      second.body?.retryAfterSec >= 1 && second.body?.retryAfterSec <= 60 && second.retryAfter === String(second.body?.retryAfterSec) &&
      delta(before).oob === 0 && delta(before).resend === 0 && doc?.count === 1,
      JSON.stringify(second.body));
    await age(uid, 61_000);
    const third = await call(tokenOf(uid));
    record("3b after the cooldown has passed the next request is admitted",
      third.status === 200 && third.body?.code === "SENT" && (await rate(uid))?.count === 2, JSON.stringify(third.body));
  }

  // ============ 4. Window cap (5 per 15 minutes) ============
  {
    const uid = "ve_cap";
    const codes: string[] = [];
    for (let i = 0; i < 5; i++) {
      codes.push((await call(tokenOf(uid))).body?.code);
      await age(uid, 61_000);
    }
    const before = snapshotCalls();
    const sixth = await call(tokenOf(uid));
    const doc = await rate(uid);
    record("4  count limit: 5 admitted (cooldown respected), the 6th in the window → 429 RATE_LIMITED; no provider call; count not consumed",
      codes.every((c) => c === "SENT") && sixth.status === 429 && sixth.body?.code === "RATE_LIMITED" &&
      sixth.body?.retryAfterSec >= 1 && sixth.body?.retryAfterSec <= 900 &&
      delta(before).oob === 0 && delta(before).resend === 0 && doc?.count === 5,
      JSON.stringify({ codes, sixth: sixth.body }));
    await age(uid, L.windowMs);
    const later = await call(tokenOf(uid));
    record("4b once the 15-minute window has passed, the count resets and a request is admitted",
      later.body?.code === "SENT" && (await rate(uid))?.count === 1, JSON.stringify(later.body));
  }

  // ============ 5–6. Firebase throttling and provider backoff ============
  {
    const uid = "ve_throttle";
    oobScript = () => json(400, { error: { code: 400, message: `TOO_MANY_ATTEMPTS_TRY_LATER : ${SENTINEL} throttle`, status: "INVALID_ARGUMENT" } });
    const before = snapshotCalls();
    const t0 = Date.now();
    const r = await call(tokenOf(uid));
    const doc = await rate(uid);
    oobScript = okOob;
    record("5  Firebase TOO_MANY_ATTEMPTS_TRY_LATER → 429 PROVIDER_THROTTLED, retryAfterSec ≈ 15 min, backoff stored (~now + 15 min), Resend not reached, no provider text in the response",
      r.status === 429 && r.body?.code === "PROVIDER_THROTTLED" &&
      r.body?.retryAfterSec >= 890 && r.body?.retryAfterSec <= 900 &&
      typeof doc?.providerBlockedUntil === "number" &&
      doc.providerBlockedUntil >= t0 + L.providerBackoffMs - 5_000 && doc.providerBlockedUntil <= Date.now() + L.providerBackoffMs &&
      delta(before).oob === 1 && delta(before).resend === 0 &&
      !r.text.includes(SENTINEL) && !r.text.includes("TOO_MANY"),
      JSON.stringify({ body: r.body, d: delta(before) }));
    record("5b the throttle log line keeps Firebase's identifier but not its free text",
      logLines.some((l) => l.includes('"code":"PROVIDER_THROTTLED"') && l.includes('"firebaseError":"TOO_MANY_ATTEMPTS_TRY_LATER"')) &&
      !logLines.some((l) => l.includes(SENTINEL)));

    // Past the 60s cooldown, but still inside the provider block.
    await age(uid, 120_000, ["windowStart", "lastAttemptAt"]);
    const blockedUntil = (await rate(uid))?.providerBlockedUntil;
    const before2 = snapshotCalls();
    const during = await Promise.all([call(tokenOf(uid)), call(tokenOf(uid)), call(tokenOf(uid))]);
    const after = await rate(uid);
    record("6  during the backoff (incl. 3 concurrent requests): every request 429 PROVIDER_THROTTLED, zero Firebase/Resend calls, block not extended, count not consumed",
      during.every((x) => x.status === 429 && x.body?.code === "PROVIDER_THROTTLED" && x.body?.retryAfterSec > 0) &&
      delta(before2).oob === 0 && delta(before2).resend === 0 &&
      after?.providerBlockedUntil === blockedUntil && after?.count === doc?.count,
      JSON.stringify({ codes: during.map((x) => x.body?.code), d: delta(before2) }));

    await age(uid, L.providerBackoffMs + 1_000);
    const recovered = await call(tokenOf(uid));
    record("6b once the backoff has expired a request is admitted again and succeeds",
      recovered.status === 200 && recovered.body?.code === "SENT", JSON.stringify(recovered.body));
  }

  // ============ 7. Other Firebase 400s are not throttling ============
  {
    const results: { code: string; blocked: boolean; resend: number }[] = [];
    for (const [i, message] of ["INVALID_CONTINUE_URI", "QUOTA_EXCEEDED", "TOO_MANY_ATTEMPTS_TRY_LATERX"].entries()) {
      const uid = `ve_other400_${i}`;
      oobScript = () => json(400, { error: { code: 400, message: `${message} : ${SENTINEL}` } });
      const before = snapshotCalls();
      const r = await call(tokenOf(uid));
      results.push({ code: `${r.status} ${r.body?.code}`, blocked: typeof (await rate(uid))?.providerBlockedUntil === "number", resend: delta(before).resend });
    }
    oobScript = okOob;
    record("7  other Firebase 400s (INVALID_CONTINUE_URI, QUOTA_EXCEEDED, a look-alike identifier) → 502 LINK_FAILED, no provider backoff stored, Resend not reached",
      results.every((x) => x.code === "502 LINK_FAILED" && !x.blocked && x.resend === 0), JSON.stringify(results));
  }

  // ============ 8. Firebase 401 / request failure ============
  {
    oobScript = () => json(401, { error: { code: 401, message: `CREDENTIAL_MISSING ${SENTINEL}`, status: "UNAUTHENTICATED" } });
    const before = snapshotCalls();
    const r401 = await call(tokenOf("ve_fb401"));
    oobScript = () => { throw new Error(`socket hang up ${SENTINEL}`); };
    const rNet = await call(tokenOf("ve_fbnet"));
    oobScript = okOob;
    record("8  Firebase 401 and a failed link request → 502 LINK_FAILED with the generic message; no backoff; Resend not reached; no provider text returned",
      r401.status === 502 && r401.body?.code === "LINK_FAILED" && rNet.status === 502 && rNet.body?.code === "LINK_FAILED" &&
      r401.body?.error === "Couldn't create the verification link." &&
      delta(before).resend === 0 && !r401.text.includes(SENTINEL) && !rNet.text.includes(SENTINEL) &&
      typeof (await rate("ve_fb401"))?.providerBlockedUntil !== "number",
      JSON.stringify({ a: r401.body, b: rNet.body }));
  }

  // ============ 9. Resend rejection ============
  {
    const uid = "ve_resend401";
    resendScript = () => json(401, { statusCode: 401, name: "restricted_api_key", message: `This API key is restricted ${SENTINEL} ${emailOf(uid)}` });
    const r = await call(tokenOf(uid));
    resendScript = okResend;
    record("9  Resend 401 → 502 SEND_FAILED; logged with Resend's error name and status only (not its message); nothing provider-specific returned",
      r.status === 502 && r.body?.code === "SEND_FAILED" && r.body?.error === "Couldn't send the verification email." &&
      !r.text.includes(SENTINEL) && !r.text.includes("restricted") &&
      logLines.some((l) => l.includes('"code":"SEND_FAILED"') && l.includes('"resendStatusCode":401') && l.includes('"resendErrorName":"restricted_api_key"')),
      JSON.stringify(r.body));
  }

  // ============ 10. Missing Resend configuration ============
  {
    const saved = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;
    const lookupsBefore = calls.lookup;
    const before = snapshotCalls();
    const r = await call(tokenOf("ve_noconfig"));
    process.env.RESEND_API_KEY = saved;
    record("10 missing RESEND_API_KEY → 500 NOT_CONFIGURED before any token lookup, link request, email or rate-limit write",
      r.status === 500 && r.body?.code === "NOT_CONFIGURED" && calls.lookup === lookupsBefore &&
      delta(before).oob === 0 && delta(before).resend === 0 && (await rate("ve_noconfig")) === null,
      JSON.stringify(r.body));
  }

  // ============ 11. Authentication ============
  {
    const before = snapshotCalls();
    const none = await call(null);
    const bad = await call("not-a-real-token");
    record("11 missing / invalid ID token → 401 UNAUTHENTICATED (existing message kept); no link request, no email",
      none.status === 401 && none.body?.code === "UNAUTHENTICATED" && none.body?.error === "Please sign in first." &&
      bad.status === 401 && bad.body?.code === "UNAUTHENTICATED" &&
      delta(before).oob === 0 && delta(before).resend === 0,
      JSON.stringify({ none: none.body, bad: bad.body }));
  }

  // ============ 12. The request body cannot redirect the email ============
  {
    const uid = "ve_body";
    const r = await call(tokenOf(uid), {
      email: "attacker@evil.example.test", uid: "ve_victim", continueUrl: "https://evil.example.test", to: "attacker@evil.example.test",
    });
    const oob = calls.oob.at(-1);
    const mail = calls.resend.at(-1);
    record("12 body fields (email, uid, continueUrl, to) are ignored: link and email go to the token's address, continue URL is the server's, the token uid is rate-limited",
      r.body?.code === "SENT" && oob?.body?.email === emailOf(uid) && oob?.body?.continueUrl === "https://yomico.in" &&
      toList(mail?.body?.to)[0] === emailOf(uid) && (await rate(uid))?.count === 1 && (await rate("ve_victim")) === null,
      JSON.stringify({ code: r.body?.code }));
  }

  // ============ 14. Concurrency ============
  {
    const uid = "ve_concurrent";
    const before = snapshotCalls();
    const rs = await Promise.all([1, 2, 3, 4].map(() => call(tokenOf(uid))));
    const codes = rs.map((x) => `${x.status} ${x.body?.code}`).sort();
    const sent = codes.filter((c) => c === "200 SENT").length;
    record("14 4 concurrent requests for one uid: exactly one admitted (one link request, one email); the rest refused with 429 COOLDOWN",
      sent === 1 && codes.filter((c) => c === "429 COOLDOWN").length === 3 &&
      delta(before).oob === 1 && delta(before).resend === 1 && (await rate(uid))?.count === 1,
      JSON.stringify(codes));
  }

  // ============ 16. H1: Auth-emulator mode never reaches Resend ============
  {
    const saved = {
      auth: process.env.FIREBASE_AUTH_EMULATOR_HOST,
      fake: process.env.YOMICO_TEST_FAKE_AUTH_HOST,
      flag: process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS,
      storage: process.env.FIREBASE_STORAGE_EMULATOR_HOST,
    };
    const restore = () => {
      for (const [k, v] of [
        ["FIREBASE_AUTH_EMULATOR_HOST", saved.auth], ["YOMICO_TEST_FAKE_AUTH_HOST", saved.fake],
        ["NEXT_PUBLIC_USE_FIREBASE_EMULATORS", saved.flag], ["FIREBASE_STORAGE_EMULATOR_HOST", saved.storage],
      ] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    };
    try {
      // (a) The Auth emulator host (the test-harness fake-host mode).
      process.env.FIREBASE_AUTH_EMULATOR_HOST = AUTH_HOST;
      process.env.YOMICO_TEST_FAKE_AUTH_HOST = "true";
      const mintsBefore = tokenMints;
      const beforeA = snapshotCalls();
      const a = await call(tokenOf("ve_h1_emuhost"));
      const oobA = calls.oob.at(-1);
      record("16a H1 Auth-emulator host: link generated on the EMULATOR (owner bearer, no access token minted), then NOT_CONFIGURED — Resend is never called, RESEND_API_KEY notwithstanding",
        a.status === 500 && a.body?.code === "NOT_CONFIGURED" && a.body?.success === false &&
        delta(beforeA).oob === 1 && oobA?.base === "emulator" && oobA?.auth === "Bearer owner" &&
        tokenMints === mintsBefore && delta(beforeA).resend === 0 && !!process.env.RESEND_API_KEY &&
        !a.text.includes("FAKEOOB"),
        JSON.stringify({ body: a.body, d: delta(beforeA) }));

      // (b) The emulator flag the local .env.local uses (with its full host set).
      delete process.env.YOMICO_TEST_FAKE_AUTH_HOST;
      process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS = "true";
      process.env.FIREBASE_STORAGE_EMULATOR_HOST = "127.0.0.1:59997"; // never contacted
      const beforeB = snapshotCalls();
      const b = await call(tokenOf("ve_h1_flag"));
      record("16b H1 NEXT_PUBLIC_USE_FIREBASE_EMULATORS=true: NOT_CONFIGURED and zero Resend requests",
        b.status === 500 && b.body?.code === "NOT_CONFIGURED" && delta(beforeB).resend === 0,
        JSON.stringify({ body: b.body, d: delta(beforeB) }));

      // (c) Identity and the send policy still apply before the boundary.
      const beforeC = snapshotCalls();
      const unauth = await call(null);
      const verified = await call(tokenOf("ve_h1_verified", true));
      const cooled = await call(tokenOf("ve_h1_flag"));
      record("16c H1 emulator mode keeps identity and policy: 401 without a token, ALREADY_VERIFIED short-circuit, COOLDOWN on a repeat — and still zero Resend requests",
        unauth.status === 401 && verified.body?.code === "ALREADY_VERIFIED" &&
        cooled.status === 429 && cooled.body?.code === "COOLDOWN" && delta(beforeC).resend === 0,
        JSON.stringify({ unauth: unauth.status, verified: verified.body?.code, cooled: cooled.body?.code }));

      record("16d H1 the emulator-mode refusal is logged with its reason and no link",
        logLines.some((l) => l.includes('"reason":"local-auth-emulator"') && l.includes('"code":"NOT_CONFIGURED"') && !l.includes("FAKEOOB")));
    } finally {
      restore();
    }
    const beforeE = snapshotCalls();
    const e = await call(tokenOf("ve_h1_after"));
    record("16e outside emulator mode the production send path is unchanged (SENT, one Resend request)",
      e.body?.code === "SENT" && delta(beforeE).resend === 1, JSON.stringify(e.body));
  }

  // ============ 13. Log safety (all lines captured during this run) ============
  {
    const all = logLines.join("\n");
    const leaks = [
      ...new Set(usedEmails), "attacker@evil.example.test", "FAKEOOB", "fake-oob.invalid", "oobCode",
      ...new Set(usedTokens), "re_test_LOCALHARNESS", "Bearer", FAKE_ACCESS_TOKEN, "PRIVATE KEY", SENTINEL,
    ].filter((s) => s && all.includes(s));
    record("13 logs contain no email address, verification link / OOB code, ID token, API key, bearer or provider free text",
      leaks.length === 0 && logLines.length > 0, leaks.length ? `LEAKED: ${leaks.length} distinct value(s)` : `${logLines.length} log lines checked`);
  }

  record("15 no network: every fetch was one of the three faked endpoints (nothing refused)",
    calls.refused.length === 0, calls.refused.length ? `refused: ${calls.refused.join(", ")}` : "");
} catch (error) {
  record("harness crashed", false, error instanceof Error ? `${error.name}: ${error.message}` : String(error));
}

process.stdout.write(`\n${pass}/${pass + fail} verification-email checks passed\n`);
process.exit(fail ? 1 : 0);
