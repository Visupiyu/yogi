/*
 * LOCAL-ONLY emulator regression harness — Smart Low-Stock Alerts route
 * (app/api/seller/low-stock).
 *
 * Proves: a seller sees only their OWN low / out-of-stock products and
 * variants (variant stock judged per variant); changing an alert level
 * writes only minStock on their own product — never stock, variants,
 * approval or another seller's product; invalid levels are refused; a
 * non-approved seller can view but not change; and nothing in the feature
 * ever changes inventory.
 *
 * Run:
 *   npx firebase emulators:exec --only firestore --project demo-yomico-test \
 *     "npx tsx --tsconfig scripts/test/mobile-variant/tsconfig.harness.json scripts/test/low-stock/route.mts"
 */
import crypto from "node:crypto";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST is not set. Run under `firebase emulators:exec`.");
  process.exit(2);
}

const PROJECT_ID = "demo-yomico-test";
{
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  process.env.FIREBASE_SERVICE_ACCOUNT_KEY = JSON.stringify({
    type: "service_account", project_id: PROJECT_ID, private_key_id: "test-key-id", private_key: privateKey,
    client_email: `test@${PROJECT_ID}.iam.gserviceaccount.com`, client_id: "000000000000000000000",
    token_uri: "https://oauth2.googleapis.com/token",
  });
}
process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.RAZORPAY_KEY_ID = "rzp_test_LOCALHARNESS";
process.env.RAZORPAY_KEY_SECRET = "test_secret_local_harness";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input?.url ?? "";
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    let idToken = "";
    try { idToken = JSON.parse(init?.body ?? "{}").idToken ?? ""; } catch {}
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
    return new Response(JSON.stringify({ users: [{ localId: parts[1], email: parts[2] || null, emailVerified: parts[3] === "true" }] }),
      { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input, init);
}) as typeof fetch;

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { GET: listRoute, POST: thresholdRoute } = await import("../../../app/api/seller/low-stock/route.ts");

const db = getAdminDb();

type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const COLLECTIONS = ["products", "vendors", "rateLimits"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const A = "seller_ls_a", B = "seller_ls_b", P = "seller_ls_pending", D = "seller_ls_dup", X = "not_a_seller";
const auth = (uid: string | null) => (uid ? { authorization: `Bearer test:${uid}:${uid}@example.com:true` } : {});
async function list(uid: string | null) {
  const res = await listRoute(new Request("http://x/api/seller/low-stock", { headers: auth(uid) }));
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}
async function setLevel(uid: string | null, productId: string, threshold: unknown) {
  const res = await thresholdRoute(new Request("http://x/api/seller/low-stock", {
    method: "POST", headers: { ...auth(uid), "content-type": "application/json" }, body: JSON.stringify({ productId, threshold }),
  }));
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}
async function getP(id: string) { return (await db.collection("products").doc(id).get()).data() as any; }

const LIVE = { approvalStatus: "approved", approved: true, active: true, sellingPrice: 799, mrp: 999, gstRate: 12 };
async function seed() {
  const vendor = (uid: string, status = "Approved") => db.collection("vendors").add({ uid, email: `${uid}@example.com`, businessName: `Shop ${uid}`, status, kycStatus: status });
  await vendor(A); await vendor(B); await vendor(P, "Pending"); await vendor(D); await vendor(D);
  const set = (id: string, data: Record<string, unknown>) => db.collection("products").doc(id).set(data);
  await set("a_low", { ...LIVE, vendorId: A, title: "Lamp", productNumber: "PCT000001", sku: "LAMP", stock: 3, minStock: 5 });
  await set("a_ok", { ...LIVE, vendorId: A, title: "Mug", productNumber: "PCT000002", stock: 50, minStock: 5 });
  await set("a_shirt", {
    ...LIVE, vendorId: A, title: "Tee", productNumber: "PCT000003", minStock: 5, stock: 43,
    variants: [
      { id: "m", attributes: { Color: "Black", Size: "M" }, stock: 0, price: 0 },
      { id: "l", attributes: { Color: "Black", Size: "L" }, stock: 40, price: 0 },
      { id: "s", attributes: { Color: "Black", Size: "S" }, stock: 3, price: 0 },
    ],
  });
  await set("a_archived", { ...LIVE, vendorId: A, title: "Old", stock: 0, archived: true, active: false });
  await set("b_low", { ...LIVE, vendorId: B, title: "B's Lamp", stock: 0, minStock: 5 });
  await set("p_low", { ...LIVE, vendorId: P, title: "Pending seller's item", stock: 1, minStock: 5 });
}

try {
  await clearAll();
  await seed();
  const snapshotAll = async () => JSON.stringify(Object.fromEntries((await db.collection("products").get()).docs.map((d) => [d.id, d.data()])));
  const startState = await snapshotAll();

  // ============ 1. Gates ============
  const g = [await list(null), await list(X), await list(D)];
  record("1 gates: signed out 401; not a seller 403; two vendor records 403", g.map((r) => r.status).join() === "401,403,403", g.map((r) => r.status).join());

  // ============ 2. Own alerts, variant-aware ============
  const a = await list(A);
  const keys = (a.body.items || []).map((i: any) => `${i.productId}${i.variantId ? `:${i.variantId}` : ""}:${i.level}`).join(",");
  record("2 seller A sees only their own alerts: Tee M out, Lamp low (3), Tee S low (3) — not B's out-of-stock lamp, not the archived product, not L (40)",
    a.status === 200 && keys === "a_shirt:m:out,a_low:low,a_shirt:s:low" && !JSON.stringify(a.body).includes("b_low"), keys);
  record("3 each alert carries name, product number / SKU, stock remaining and threshold; summary counts",
    a.body.items?.[1]?.title === "Lamp" && a.body.items?.[1]?.productNumber === "PCT000001" && a.body.items?.[1]?.sku === "LAMP" &&
    a.body.items?.[1]?.stock === 3 && a.body.items?.[1]?.threshold === 5 && a.body.items?.[0]?.variantLabel === "Black / M" &&
    JSON.stringify(a.body.summary) === JSON.stringify({ out: 1, low: 2, products: 2 }), JSON.stringify(a.body.summary));

  // ============ 4. Threshold changes ============
  const raise = await setLevel(A, "a_ok", 60);
  const pOk = await getP("a_ok");
  record("4 raising Mug's alert level to 60 saves minStock only (stock 50 untouched, still approved/live) and returns its new alert",
    raise.status === 200 && pOk.minStock === 60 && pOk.stock === 50 && pOk.approvalStatus === "approved" && pOk.active === true &&
    raise.body.items?.length === 1 && raise.body.items[0].level === "low", JSON.stringify(raise.body));
  const variantLevel = await setLevel(A, "a_shirt", 2);
  const afterVariantLevel = await list(A);
  const shirtAlerts = (afterVariantLevel.body.items || []).filter((i: any) => i.productId === "a_shirt").map((i: any) => `${i.variantId}:${i.level}`).join(",");
  const shirt = await getP("a_shirt");
  record("5 lowering Tee's level to 2: S (3) is no longer low, M (0) still out — variants untouched (0/40/3), product.stock untouched (43)",
    variantLevel.status === 200 && shirtAlerts === "m:out" && shirt.variants.map((x: any) => x.stock).join() === "0,40,3" && shirt.stock === 43, shirtAlerts);

  const bBefore = JSON.stringify(await getP("b_low"));
  const foreign = await setLevel(A, "b_low", 1);
  const unknown = await setLevel(A, "nope", 1);
  record("6 another seller's product and an unknown id: the same 404, B's product untouched",
    foreign.status === 404 && unknown.status === 404 && foreign.body.error === unknown.body.error && JSON.stringify(await getP("b_low")) === bBefore);

  const bad = await Promise.all([-1, 2.5, "5", 100001, null].map((t) => setLevel(A, "a_low", t)));
  record("7 invalid levels (-1, 2.5, '5', 100001, null) -> 400, nothing written",
    bad.every((r) => r.status === 400) && (await getP("a_low")).minStock === 5, bad.map((r) => r.status).join());

  const pView = await list(P);
  const pSet = await setLevel(P, "p_low", 9);
  record("8 a Pending seller can view their alerts but not change a level (403)",
    pView.status === 200 && pView.body.items?.length === 1 && pSet.status === 403 && (await getP("p_low")).minStock === 5, `${pView.status}/${pSet.status}`);

  // ============ 9. Inventory never changed ============
  const endState = JSON.parse(await snapshotAll());
  const start = JSON.parse(startState);
  const stockUnchanged = Object.keys(start).every((id) =>
    JSON.stringify(start[id].stock) === JSON.stringify(endState[id].stock) &&
    JSON.stringify((start[id].variants || []).map((x: any) => x.stock)) === JSON.stringify((endState[id].variants || []).map((x: any) => x.stock)));
  const onlyThresholds = Object.keys(start).every((id) => {
    const { minStock: _a, updatedAt: _b, ...s } = start[id];
    const { minStock: _c, updatedAt: _d, ...e } = endState[id];
    return JSON.stringify(s) === JSON.stringify(e);
  });
  record("9 across every call: no product or variant stock changed, and nothing but minStock / updatedAt was written", stockUnchanged && onlyThresholds);

  await db.collection("rateLimits").doc(`seller-low-stock_${A}`).set({ windowStart: Date.now(), count: 120 });
  const limited = await list(A);
  record("10 rate limit: 120 requests per seller per 10 minutes -> 429", limited.status === 429, String(limited.status));
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
