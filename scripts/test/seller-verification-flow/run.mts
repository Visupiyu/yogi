/*
 * LOCAL-ONLY emulator harness — seller email verification, end to end on the
 * REAL Firebase Auth emulator (not a fake):
 *
 *   register (Auth emulator account) -> app/api/auth/send-verification-email
 *   generates the verification link ON THE EMULATOR (and, in emulator mode,
 *   stops at the Resend boundary: nothing is mailed) -> the link is read from
 *   the emulator's own oobCodes list -> opening it sets emailVerified ->
 *   a fresh sign-in, and lib/serverAuth.ts, see the account as verified.
 *
 * Accounts are LOCAL emulator accounts that only reuse the two support-case
 * addresses; no real account is read and no email is sent. Every fetch to a
 * non-local host is refused and fails the run.
 *
 * Run (via scripts/test/run-all.mjs):
 *   npx firebase emulators:exec --only firestore,auth --project demo-yomico-test \
 *     "npx tsx --tsconfig scripts/test/mobile-variant/tsconfig.harness.json scripts/test/seller-verification-flow/run.mts"
 */

const PROJECT_ID = "demo-yomico-test";
const FS_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? "";
const AUTH_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "";
const isLocal = (h: string) => /^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(h);
if (!isLocal(FS_HOST) || !isLocal(AUTH_HOST)) {
  console.error("REFUSING TO RUN: needs local FIRESTORE_EMULATOR_HOST and FIREBASE_AUTH_EMULATOR_HOST (firebase emulators:exec --only firestore,auth).");
  process.exit(2);
}

// Nothing here may reach a real project, real credentials or a real mailer.
for (const k of [
  "FIREBASE_SERVICE_ACCOUNT_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "RESEND_BASE_URL", "NEXT_PUBLIC_SITE_URL",
  "VERCEL", "VERCEL_ENV", "NEXT_PUBLIC_VERCEL_ENV", "YOMICO_TEST_FAKE_AUTH_HOST",
]) delete process.env[k];
process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS = "true"; // explicit emulator mode (lib/firebaseAdminEmulatorConfig.ts)
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = PROJECT_ID; // lib/firebase.ts refuses emulator mode without a demo-* project
process.env.RESEND_API_KEY = "re_test_LOCALHARNESS"; // present, so the route reaches its emulator-mode Resend boundary
// Emulator mode expects the full emulator host set (Firestore, Auth, Storage).
// This suite needs no Storage, so — as in scripts/test/verification-email —
// a dummy local host is configured; it is never contacted (checked in F11).
const STORAGE_HOST = "127.0.0.1:59997";
process.env.FIREBASE_STORAGE_EMULATOR_HOST = STORAGE_HOST;

// ---- network guard: only the local emulators ----
const nonLocal: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (!isLocal(url.host) || url.host === STORAGE_HOST) {
    nonLocal.push(url.host);
    throw new Error("network refused by harness");
  }
  return realFetch(input, init);
}) as typeof fetch;

let pass = 0;
let fail = 0;
function record(name: string, ok: boolean, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const AUTH = `http://${AUTH_HOST}`;
const KEY = "fake-api-key";
const json = { "Content-Type": "application/json" };

async function signUp(email: string, password: string) {
  const r = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=${KEY}`, {
    method: "POST", headers: json, body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`signUp failed: ${r.status}`);
  return { uid: d.localId as string, idToken: d.idToken as string };
}
async function signIn(email: string, password: string) {
  const r = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${KEY}`, {
    method: "POST", headers: json, body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(`signIn failed: ${r.status}`);
  return d.idToken as string;
}
async function emailVerifiedOf(uid: string): Promise<boolean> {
  const r = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:lookup`, {
    method: "POST", headers: { ...json, Authorization: "Bearer owner" }, body: JSON.stringify({ localId: [uid] }),
  });
  const d = await r.json();
  return d.users?.[0]?.emailVerified === true;
}
type Oob = { email: string; requestType: string; oobCode: string; oobLink: string };
async function oobCodesFor(email: string): Promise<Oob[]> {
  const r = await fetch(`${AUTH}/emulator/v1/projects/${PROJECT_ID}/oobCodes`);
  const d = await r.json();
  return ((d.oobCodes ?? []) as Oob[]).filter((o) => o.email === email && o.requestType === "VERIFY_EMAIL");
}

const { POST } = await import("../../../app/api/auth/send-verification-email/route.ts");
const { verifyRequestUser } = await import("../../../lib/serverAuth.ts");
const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const db = getAdminDb();

const send = async (idToken: string) => {
  const res = await POST(new Request("http://localhost/api/auth/send-verification-email", {
    method: "POST", headers: { Authorization: `Bearer ${idToken}` },
  }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};
const whoami = (idToken: string) =>
  verifyRequestUser(new Request("http://localhost/x", { headers: { Authorization: `Bearer ${idToken}` } }));

async function snapshot(collections: string[]) {
  const out: Record<string, unknown> = {};
  for (const c of collections) {
    const s = await db.collection(c).get();
    out[c] = s.docs.map((d) => [d.id, d.data()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }
  return JSON.stringify(out);
}

const SELLER_A = "seller-one@example.test";
const SELLER_B = "seller-two@example.test";
const PASSWORD = "Local-Emulator-Only-1";

try {
  await realFetch(`${AUTH}/emulator/v1/projects/${PROJECT_ID}/accounts`, { method: "DELETE" });
  for (const c of ["rateLimits", "vendors", "vendors_public", "users", "adminRoles"]) await db.recursiveDelete(db.collection(c));

  // Two newly registered sellers (pending KYC, as after app/vendor-register).
  const a = await signUp(SELLER_A, PASSWORD);
  const b = await signUp(SELLER_B, PASSWORD);
  for (const [s, email, name] of [[a, SELLER_A, "Sun Sports Gaurang"], [b, SELLER_B, "Sun Sports Games"]] as const) {
    await db.collection("vendors").add({ uid: s.uid, email, fullName: name, businessName: name, status: "Pending", kycStatus: "Pending" });
    await db.collection("vendors_public").doc(s.uid).set({ uid: s.uid, businessName: name, status: "Pending" });
  }
  const sellerDataBefore = await snapshot(["vendors", "vendors_public", "users", "adminRoles"]);

  record("F1 new seller accounts start unverified (emulator)",
    !(await emailVerifiedOf(a.uid)) && !(await emailVerifiedOf(b.uid)) && (await whoami(a.idToken))?.emailVerified === false);

  // ---- seller A: request -> link on the emulator -> open -> verified ----
  const r1 = await send(a.idToken);
  const codesA = await oobCodesFor(SELLER_A);
  record("F2 the send route generates ONE verification link on the Auth emulator for the account's own address; in emulator mode it stops at the Resend boundary (NOT_CONFIGURED) and returns no link",
    r1.status === 500 && r1.body.code === "NOT_CONFIGURED" && codesA.length === 1 && !JSON.stringify(r1.body).includes(codesA[0].oobCode),
    `${r1.status} ${r1.body.code} codes=${codesA.length}`);

  const opened = await realFetch(codesA[0].oobLink);
  const verifiedA = await emailVerifiedOf(a.uid);
  record("F3 opening the verification link sets emailVerified=true on the Auth account (the Firebase action handler applies it)",
    opened.ok && verifiedA, `open=${opened.status} verified=${verifiedA}`);

  const freshToken = await signIn(SELLER_A, PASSWORD);
  const who = await whoami(freshToken);
  record("F4 after verifying, a fresh sign-in is verified: lib/serverAuth.ts reports emailVerified=true for the same uid (what the seller login gate checks)",
    who?.uid === a.uid && who?.emailVerified === true, JSON.stringify({ uid: who?.uid === a.uid, emailVerified: who?.emailVerified }));

  // The emulator drops a code once it has been applied, so compare the list
  // before and after the request rather than against a fixed count.
  const codesBeforeR2 = (await oobCodesFor(SELLER_A)).map((o) => o.oobCode).sort().join(",");
  const r2 = await send(freshToken);
  const codesAfterR2 = (await oobCodesFor(SELLER_A)).map((o) => o.oobCode).sort().join(",");
  record("F5 a verified account is never sent another link: 200 ALREADY_VERIFIED, no new code generated on the emulator",
    r2.status === 200 && r2.body.code === "ALREADY_VERIFIED" && codesAfterR2 === codesBeforeR2,
    `${r2.status} ${r2.body.code} codes before=${codesBeforeR2.split(",").filter(Boolean).length} after=${codesAfterR2.split(",").filter(Boolean).length}`);

  // ---- seller B: stays unverified until its OWN link is opened ----
  record("F6 verifying seller A did not verify seller B", !(await emailVerifiedOf(b.uid)));

  const r3 = await send(b.idToken);
  const r4 = await send(b.idToken);
  const codesB = await oobCodesFor(SELLER_B);
  record("F7 the existing cooldown applies on the emulator path too: a second request within 60s → 429 COOLDOWN with retryAfterSec; still exactly one link",
    r3.body.code === "NOT_CONFIGURED" && r4.status === 429 && r4.body.code === "COOLDOWN" && typeof r4.body.retryAfterSec === "number" && codesB.length === 1,
    `${r3.body.code} then ${r4.status} ${r4.body.code} codes=${codesB.length}`);
  record("F8 seller B remains unverified while its link is unopened", !(await emailVerifiedOf(b.uid)));

  await realFetch(codesB[0].oobLink);
  record("F9 opening seller B's own link verifies seller B", await emailVerifiedOf(b.uid));

  record("F10 verification changes NO seller data: vendors, vendors_public (status / kycStatus), users and adminRoles byte-identical",
    (await snapshot(["vendors", "vendors_public", "users", "adminRoles"])) === sellerDataBefore);

  record("F11 no request left this machine (only the local Firestore and Auth emulators were contacted; nothing reached Resend, Google or the dummy Storage host)",
    nonLocal.length === 0, nonLocal.join(","));
} catch (error) {
  record("harness crashed", false, error instanceof Error ? `${error.name}: ${error.message}` : String(error));
}

console.log(`\n${pass}/${pass + fail} seller-verification-flow checks passed`);
process.exit(fail === 0 ? 0 : 1);
