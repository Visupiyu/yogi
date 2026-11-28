/*
 * LOCAL-ONLY emulator regression harness — Bulk Order Processing route
 * (app/api/seller/bulk-accept-orders).
 *
 * Orders are placed and confirmed through the REAL place-order and
 * confirm-order routes. Proves: gates and request validation; a seller
 * accepts only their OWN items (another seller's items on a shared order,
 * another seller's order, an unknown or unconfirmed order are never touched);
 * accepted items go Confirmed -> Packed through the existing transaction
 * (parent status derived, one audit entry per item); a cancelled order is
 * refused with its reason while the rest succeed (partial failure); repeated
 * and concurrent submissions never process an item twice; Shipped is never
 * reached by the bulk path; a non-approved seller is refused; rate limit.
 *
 * Run:
 *   npx firebase emulators:exec --only firestore --project demo-yomico-test \
 *     "npx tsx --tsconfig scripts/test/mobile-variant/tsconfig.harness.json scripts/test/bulk-orders/route.mts"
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
const { ADMIN_EMAIL } = await import("../../../lib/adminConfig.ts");
const { POST: webPlaceOrder } = await import("../../../app/api/place-order/route.ts");
const { POST: confirmOrder } = await import("../../../app/api/confirm-order/route.ts");
const { POST: cancelOrder } = await import("../../../app/api/cancel-order/route.ts");
const { POST: advanceItem } = await import("../../../app/api/seller/advance-item/route.ts");
const { POST: bulkAccept } = await import("../../../app/api/seller/bulk-accept-orders/route.ts");

const db = getAdminDb();

type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const COLLECTIONS = [
  "cart", "paymentIntents", "orders", "sellerOrders", "products", "notifications", "vendors", "vendors_public",
  "settings", "counters", "rateLimits", "users", "deliveryJobs", "audit_logs", "coupons", "couponRedemptions",
];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const ADMIN_UID = "admin_bulk_1";
const A = "seller_bulk_ord_a", B = "seller_bulk_ord_b", D = "seller_bulk_ord_dup", BUYER = "buyer_bulk_1";

const tok = (uid: string, email = `${uid}@example.com`) => `Bearer test:${uid}:${email}:true`;
function post(url: string, body: unknown, uid: string | null, email?: string) {
  return new Request(url, {
    method: "POST",
    headers: { ...(uid ? { authorization: tok(uid, email) } : {}), "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}
async function json(res: Response): Promise<any> { return res.json().catch(() => ({})); }
async function bulk(uid: string | null, orderIds: unknown) {
  const res = await bulkAccept(post("http://x/api/seller/bulk-accept-orders", typeof orderIds === "string" ? orderIds : { orderIds }, uid));
  return { status: res.status, body: await json(res) };
}
let n = 0;
async function place(items: { id: string; qty: number }[], confirm = true) {
  const placed = await json(await webPlaceOrder(post("http://x/api/place-order", {
    customerName: "Buyer", phone: "9898989898", address: "1 Test Road", paymentMethod: "PAY_ON_DELIVERY_UPI",
    idempotencyKey: `bulkord${++n}x${Date.now()}`, items,
  }, BUYER)));
  const orderId = placed.orderId as string;
  if (!orderId) throw new Error(`place failed: ${JSON.stringify(placed)}`);
  if (confirm) await confirmOrder(post("http://x/api/confirm-order", { orderId }, ADMIN_UID, ADMIN_EMAIL));
  return orderId;
}
async function rec(orderId: string, vendor: string) { return (await db.collection("sellerOrders").doc(`${orderId}_${vendor}`).get()).data() as any; }
const statuses = (r: any) => Object.values(r?.itemFulfilment || {}).map((e: any) => e.status).sort().join(",");
async function audits() { return (await db.collection("audit_logs").where("action", "==", "order_item_advanced").get()).size; }
const statusOf = (res: any) => (res.body.results || []).map((r: any) => `${r.status}:${r.accepted}`).join(",");

async function seed() {
  await db.collection("settings").doc("global").set({ freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49 });
  const vendor = (uid: string, status = "Approved") =>
    db.collection("vendors").add({ uid, email: `${uid}@example.com`, businessName: `Shop ${uid}`, status, kycStatus: status, taxProfile: { gstStatus: "UNREGISTERED" } });
  await vendor(A); await vendor(B); await vendor(D); await vendor(D);
  for (const [id, vendorId, price] of [["pa1", A, 600], ["pa2", A, 700], ["pb", B, 650]] as const) {
    await db.collection("products").doc(id).set({
      title: `Item ${id}`, name: `Item ${id}`, price, sellingPrice: price, mrp: price * 2, gstRate: 0, gstPercent: 0,
      stock: 100, sales: 0, active: true, approvalStatus: "approved", approved: true, vendorId, vendorName: `Shop ${vendorId}`,
    });
  }
}

try {
  await clearAll();
  await seed();
  const M = await place([{ id: "pa1", qty: 1 }, { id: "pb", qty: 1 }]);   // multi-seller: A + B
  const S1 = await place([{ id: "pa1", qty: 1 }, { id: "pa2", qty: 2 }]); // A only, two items
  const S2 = await place([{ id: "pa2", qty: 1 }]);                        // A only
  const C = await place([{ id: "pa1", qty: 1 }]);                         // A only, will be cancelled
  const BO = await place([{ id: "pb", qty: 1 }]);                         // B only
  const PEND = await place([{ id: "pa1", qty: 1 }], false);               // not confirmed
  await cancelOrder(post("http://x/api/cancel-order", { orderId: C }, ADMIN_UID, ADMIN_EMAIL));

  // ============ 1. Gates & validation ============
  const gates = [
    await bulk(null, [S1]),
    await bulk(D, [S1]),
    await bulk(A, "not json"),
    await bulk(A, []),
    await bulk(A, Array.from({ length: 51 }, (_, i) => `o${i}`)),
    await bulk(A, [S1, S1]),
  ];
  record("1 gates: signed out 401; two vendor records 403; bad JSON / no orders / 51 orders / the same order twice -> 400; nothing changed",
    gates.map((g) => g.status).join() === "401,403,400,400,400,400" && statuses(await rec(S1, A)) === "Confirmed,Confirmed",
    gates.map((g) => g.status).join());

  // ============ 2. Mixed selection: partial success ============
  const bBefore = { m: JSON.stringify(await rec(M, B)), bo: JSON.stringify(await rec(BO, B)) };
  const audit0 = await audits();
  const r2 = await bulk(A, [M, S1, S2, C, BO, PEND, "no-such-order"]);
  const byId = new Map((r2.body.results || []).map((r: any) => [r.orderId, r]));
  const res = (id: string) => byId.get(id) as any;
  record("2 one request, seven orders: A's own confirmed orders accepted (M 1 item, S1 2 items, S2 1 item); the rest refused with a reason; one bad order never blocks the others",
    r2.status === 200 && res(M)?.status === "accepted" && res(M)?.accepted === 1 && res(S1)?.accepted === 2 && res(S2)?.accepted === 1 &&
    res(C)?.status === "failed" && /cancelled/i.test(res(C)?.errors?.join(" ")) &&
    [BO, PEND, "no-such-order"].every((id) => res(id)?.status === "failed" && /not one of your confirmed orders/.test(res(id)?.errors?.join(" "))) &&
    JSON.stringify(r2.body.summary) === JSON.stringify({ accepted: 3, partial: 0, already: 0, failed: 4 }),
    `${statusOf(r2)} | ${JSON.stringify(r2.body.summary)}`);

  const mA = await rec(M, A), mOrder = (await db.collection("orders").doc(M).get()).data() as any;
  record("3 seller isolation on a shared order: A's item Packed, B's item and record untouched; parent status stays derived (Confirmed, B not packed)",
    statuses(mA) === "Packed" && JSON.stringify(await rec(M, B)) === bBefore.m && mOrder.status === "Confirmed", `${statuses(mA)} / ${mOrder.status}`);
  const s1Order = (await db.collection("orders").doc(S1).get()).data() as any;
  record("4 the existing transaction ran: S1 items Packed, its order rolls up to Packed, one order_item_advanced audit entry per item (4)",
    statuses(await rec(S1, A)) === "Packed,Packed" && s1Order.status === "Packed" && (await audits()) === audit0 + 4, `audits ${audit0}->${await audits()}`);
  record("5 refused orders unchanged: B's own order, the cancelled order (items still Confirmed, order Cancelled), the unconfirmed order (no record)",
    JSON.stringify(await rec(BO, B)) === bBefore.bo && statuses(await rec(C, A)) === "Confirmed" &&
    ((await db.collection("orders").doc(C).get()).data() as any).status === "Cancelled" && !(await rec(PEND, A)));

  // ============ 6. Repeat / concurrent submissions ============
  const audit1 = await audits();
  const again = await bulk(A, [M, S1, S2]);
  record("6 clicking again / retrying: 'already accepted', nothing advanced (still Packed, never Shipped), no new audit entries",
    statusOf(again) === "already:0,already:0,already:0" && statuses(await rec(S1, A)) === "Packed,Packed" && (await audits()) === audit1, statusOf(again));

  const F = await place([{ id: "pa1", qty: 1 }, { id: "pa2", qty: 1 }]);
  const audit2 = await audits();
  const race = await Promise.all([1, 2, 3].map(() => bulk(A, [F])));
  const totalAccepted = race.reduce((s, r) => s + (r.body.results?.[0]?.accepted || 0), 0);
  record("7 three concurrent requests for the same order: each item accepted exactly once (2 total), no errors, 2 audit entries",
    totalAccepted === 2 && race.every((r) => r.status === 200 && (r.body.results?.[0]?.errors || []).length === 0) &&
    statuses(await rec(F, A)) === "Packed,Packed" && (await audits()) === audit2 + 2,
    race.map((r) => statusOf(r)).join(" | "));

  // ============ 8. Partly accepted order ============
  const G = await place([{ id: "pa1", qty: 1 }, { id: "pa2", qty: 1 }]);
  const gRec = await rec(G, A);
  const firstKey = Object.keys(gRec.itemFulfilment).sort()[0];
  const single = await advanceItem(post("http://x/api/seller/advance-item", { recordId: `${G}_${A}`, itemKey: firstKey, fromStatus: "Confirmed" }, A));
  const r8 = await bulk(A, [G]);
  record("8 an order with one item already accepted singly: bulk accepts only the remaining one (1), single-item route unchanged",
    single.status === 200 && r8.body.results?.[0]?.status === "accepted" && r8.body.results?.[0]?.accepted === 1 && statuses(await rec(G, A)) === "Packed,Packed",
    statusOf(r8));

  // ============ 9. A seller that is no longer approved ============
  const H = await place([{ id: "pb", qty: 1 }]);
  const bVendor = (await db.collection("vendors").where("uid", "==", B).get()).docs[0];
  await bVendor.ref.update({ status: "Blocked" });
  const blocked = await bulk(B, [H]);
  record("9 a Blocked seller is refused (403) and their order stays Confirmed", blocked.status === 403 && statuses(await rec(H, B)) === "Confirmed", `${blocked.status}`);

  await db.collection("rateLimits").doc(`bulk-accept-orders_${A}`).set({ windowStart: Date.now(), count: 30 });
  const limited = await bulk(A, [S2]);
  record("10 rate limit: 30 bulk requests per seller per 10 minutes -> 429", limited.status === 429, String(limited.status));
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
