/*
 * LOCAL-ONLY emulator regression harness — Set Products P2: immutable set
 * contents in order snapshots, across all four order paths.
 * ---------------------------------------------------------------------------
 *   web COD        app/api/place-order
 *   web online     app/api/create-order -> lib/onlineOrder.ts finalizeOnlineOrder
 *   mobile COD     app/api/mobile/place-order
 *   mobile online  app/api/mobile/create-payment-order
 *                    -> lib/mobileOnlineOrder.ts finalizeMobileOnlineOrder
 *   plus app/api/confirm-order (seller records + tax snapshot), unchanged.
 *
 * Proves: single-product lines are exactly as before (no new keys); a set's
 * lines carry { listingType: "set", setContents } copied and re-validated from
 * the SERVER-read product; a set with missing / invalid stored contents is
 * refused (409) on every path before any order, stock, intent or Razorpay
 * write; client-supplied contents are ignored; later product edits never
 * change an order; online finalisation copies the INTENT's contents (and is
 * idempotent); COD duplicate submits create one order; web COD refuses when
 * the contents change between its pricing read and its transaction; stock,
 * sales and money are unchanged by being a set; seller records carry the
 * line's contents; the confirm-order tax snapshot shape is unchanged.
 *
 * Firestore EMULATOR only; `razorpay` is aliased to the local fake
 * (scripts/test/mobile-variant/tsconfig.harness.json). No production
 * credentials, no real payment API. The Set feature switch is never turned on
 * (it gates seller CREATION only; these sets are written directly).
 *
 * Run:  npm test -- set-order-snapshots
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
    type: "service_account",
    project_id: PROJECT_ID,
    private_key_id: "test-key-id",
    private_key: privateKey,
    client_email: `test@${PROJECT_ID}.iam.gserviceaccount.com`,
    client_id: "000000000000000000000",
    token_uri: "https://oauth2.googleapis.com/token",
  });
}
process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.RAZORPAY_KEY_ID = "rzp_test_LOCALHARNESS";
process.env.RAZORPAY_KEY_SECRET = "test_secret_local_harness";
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
// This suite proves how set orders are SNAPSHOTTED, so set purchasing must be
// possible here: the purchase gate (lib/products/setPurchaseGate.ts, OFF by
// default) is opened inside this test process only. The gate's own OFF
// behaviour is proven by scripts/test/set-purchase-gate.
process.env.YOMICO_SET_PRODUCTS_PURCHASABLE = "true";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input?.url ?? "";
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    let idToken = "";
    try { idToken = JSON.parse(init?.body ?? "{}").idToken ?? ""; } catch {}
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) {
      return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
    }
    return new Response(
      JSON.stringify({ users: [{ localId: parts[1], email: parts[2] || null, emailVerified: parts[3] === "true" }] }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  return realFetch(input, init);
}) as typeof fetch;

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { ADMIN_EMAIL } = await import("../../../lib/adminConfig.ts");
const { POST: webPlaceOrder } = await import("../../../app/api/place-order/route.ts");
const { POST: webCreateOrder } = await import("../../../app/api/create-order/route.ts");
const { POST: mobilePlaceOrder } = await import("../../../app/api/mobile/place-order/route.ts");
const { POST: mobileCreatePaymentOrder } = await import("../../../app/api/mobile/create-payment-order/route.ts");
const { POST: confirmOrder } = await import("../../../app/api/confirm-order/route.ts");
const { finalizeOnlineOrder } = await import("../../../lib/onlineOrder.ts");
const { finalizeMobileOnlineOrder } = await import("../../../lib/mobileOnlineOrder.ts");
const { stableStringify } = await import("../../../lib/products/sellerProductFields.ts");
const { DocumentReference } = await import("firebase-admin/firestore");
const { control } = await import("../mobile-variant/control.mjs");

const db = getAdminDb();

type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const COLLECTIONS = ["products", "orders", "sellerOrders", "cart", "paymentIntents", "coupons", "couponRedemptions",
  "counters", "rateLimits", "settings", "notifications", "users", "rewardTransactions", "deliveryJobs",
  "unmatchedPayments", "vendors", "vendors_public", "audit_logs", "adminLogs", "productTaxPrivate", "orderTaxPrivate"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const ADMIN_UID = "admin_set_orders";
const VENDOR = "vendor_set_orders";
const START_STOCK = 100;

function req(url: string, body: unknown, uid: string, email = `${uid}@example.com`) {
  return new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer test:${uid}:${email}:true`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function json(res: Response): Promise<any> { return res.json().catch(() => ({})); }

// ---- products ----
const LIVE = { active: true, approved: true, approvalStatus: "approved", archived: false, vendorId: VENDOR, vendorName: "Set Traders", sales: 0 };
const CONTENTS = [
  { name: "Kurti", qty: 1, description: "Cotton" },
  { name: "Pant", qty: 1 },
  { name: "Dupatta", qty: 1 },
];
const P = {
  single: { ...LIVE, title: "Brass Lamp", name: "Brass Lamp", sellingPrice: 1000, mrp: 1500, stock: START_STOCK, thumbnail: "https://x/l.jpg" },
  set: { ...LIVE, title: "Kurti Set", name: "Kurti Set", sellingPrice: 1299, mrp: 1999, stock: START_STOCK, thumbnail: "https://x/k.jpg",
    listingType: "set", setContents: CONTENTS },
  stray: { ...LIVE, title: "Stray Lamp", name: "Stray Lamp", sellingPrice: 900, mrp: 1200, stock: START_STOCK,
    setContents: [{ name: "Ghost", qty: 3 }] },
};
const BAD: Record<string, Record<string, unknown>> = {
  bad_missing: { listingType: "set" },
  bad_null: { listingType: "set", setContents: null },
  bad_notarray: { listingType: "set", setContents: { name: "Kurti", qty: 2 } },
  bad_qty0: { listingType: "set", setContents: [{ name: "Kurti", qty: 0 }, { name: "Pant", qty: 2 }] },
  bad_onepiece: { listingType: "set", setContents: [{ name: "Kurti", qty: 1 }] },
  bad_extrakey: { listingType: "set", setContents: [{ name: "Kurti", qty: 2, price: 5 }] },
  bad_invisible: { listingType: "set", setContents: [{ name: `Kur${String.fromCodePoint(0x200b)}ti`, qty: 2 }] },
};
async function seed() {
  await db.collection("settings").doc("global").set({
    commissionEnabled: false, commissionRate: 0, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  await db.collection("vendors").add({ uid: VENDOR, status: "Approved", kycStatus: "Approved", businessName: "Set Traders",
    taxProfile: { gstStatus: "UNREGISTERED" } });
  for (const [id, doc] of Object.entries(P)) await db.collection("products").doc(`p_${id}`).set(doc);
  for (const [id, extra] of Object.entries(BAD)) {
    await db.collection("products").doc(`p_${id}`).set({ ...P.single, title: `Bad ${id}`, name: `Bad ${id}`, ...extra });
  }
}
async function getP(id: string) { return (await db.collection("products").doc(id).get()).data() as any; }
async function ordersOf(uid: string) {
  return (await db.collection("orders").where("userId", "==", uid).get()).docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
}
async function intentsOf(uid: string) { return (await db.collection("paymentIntents").where("uid", "==", uid).get()).size; }

// ---- the four paths ----
const BODY = { customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road" };
let n = 0;
const key = () => `setkey${++n}x${Date.now()}`;

async function webCod(uid: string, items: unknown[], idempotencyKey = key()) {
  const res = await webPlaceOrder(req("http://x/api/place-order", { ...BODY, paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey, items }, uid));
  return { status: res.status, body: await json(res), orderId: `${uid}_${idempotencyKey}` };
}
async function setCart(uid: string, lines: Record<string, unknown>[]) {
  for (const d of (await db.collection("cart").where("userId", "==", uid).get()).docs) await d.ref.delete();
  for (const l of lines) await db.collection("cart").add({ userId: uid, savedForLater: false, quantity: 1, name: "x", price: 1, ...l });
}
async function mobileCod(uid: string, lines: Record<string, unknown>[], idempotencyKey = key(), keepCart = false) {
  if (!keepCart) await setCart(uid, lines);
  const res = await mobilePlaceOrder(req("http://x/api/mobile/place-order", { ...BODY, deliverySlot: "", idempotencyKey }, uid));
  return { status: res.status, body: await json(res), orderId: `${uid}_${idempotencyKey}` };
}
async function webIntent(uid: string, items: unknown[]) {
  control.reset();
  const res = await webCreateOrder(req("http://x/api/create-order", { ...BODY, items }, uid));
  const body = await json(res);
  const intent = res.status === 200 && body.id ? (await db.collection("paymentIntents").doc(body.id).get()).data() as any : null;
  return { status: res.status, body, razorpayOrderId: body.id as string, intent, rzpCalls: control.calls.ordersCreate };
}
async function mobileIntent(uid: string, lines: Record<string, unknown>[]) {
  await setCart(uid, lines);
  control.reset();
  const res = await mobileCreatePaymentOrder(req("http://x/api/mobile/create-payment-order", { ...BODY, deliverySlot: "" }, uid));
  const body = await json(res);
  const intent = res.status === 200 && body.razorpayOrderId
    ? (await db.collection("paymentIntents").doc(body.razorpayOrderId).get()).data() as any : null;
  return { status: res.status, body, razorpayOrderId: body.razorpayOrderId as string, intent, rzpCalls: control.calls.ordersCreate };
}
const webFinalize = (i: { razorpayOrderId: string; intent: any }, paymentId: string, source = "browser") =>
  finalizeOnlineOrder({ razorpayPaymentId: paymentId, razorpayOrderId: i.razorpayOrderId, intent: i.intent, capturedAmountPaise: i.intent.expectedAmountPaise, source });
const mobileFinalize = (i: { razorpayOrderId: string; intent: any }, paymentId: string, source = "mobile-app") =>
  finalizeMobileOnlineOrder({ razorpayPaymentId: paymentId, razorpayOrderId: i.razorpayOrderId, intent: i.intent, capturedAmountPaise: i.intent.expectedAmountPaise, source });
async function confirm(orderId: string) {
  const res = await confirmOrder(req("http://x/api/confirm-order", { orderId }, ADMIN_UID, ADMIN_EMAIL));
  return { status: res.status, body: await json(res) };
}

// ---- expectations ----
const WEB_SINGLE_KEYS = "color,id,image,lineTotal,mrp,name,price,qty,returnDays,size,vendorId,vendorName";
const MOBILE_SINGLE_KEYS = "discountPercent,gstPercent,id,image,mrp,name,price,productId,qty,quantity,returnDays,savedForLater,userId,vendorId,vendorName";
const keysOf = (o: object) => Object.keys(o).sort().join(",");
const EXPECTED_CONTENTS = stableStringify(CONTENTS);
const hasSet = (line: any) => line?.listingType === "set" && stableStringify(line?.setContents) === EXPECTED_CONTENTS;
const noSet = (line: any) => !("listingType" in (line || {})) && !("setContents" in (line || {}));

// One hook on the Admin SDK's NON-transactional DocumentReference.get, used to
// change a product between web COD's pricing read (ref.get) and its
// transaction read (tx.get, which does not go through this method).
let afterNextGet: { path: string; fn: () => Promise<void> } | null = null;
const origGet = DocumentReference.prototype.get;
(DocumentReference.prototype as any).get = async function (this: any, ...args: any[]) {
  const snap = await origGet.apply(this, args as []);
  if (afterNextGet && this.path === afterNextGet.path) {
    const hook = afterNextGet;
    afterNextGet = null;
    await hook.fn();
  }
  return snap;
};

try {
  await clearAll();
  await seed();

  // ============ 1. Single products: lines exactly as before, all four paths ============
  const s1 = await webCod("buyer_s_webcod", [{ id: "p_single", qty: 1 }]);
  const s1o = (await ordersOf("buyer_s_webcod"))[0];
  const s2i = await webIntent("buyer_s_webon", [{ id: "p_single", qty: 1 }]);
  await webFinalize(s2i, "pay_s_web");
  const s2o = (await ordersOf("buyer_s_webon"))[0];
  const s3 = await mobileCod("buyer_s_mobcod", [{ productId: "p_single" }]);
  const s3o = (await ordersOf("buyer_s_mobcod"))[0];
  const s4i = await mobileIntent("buyer_s_mobon", [{ productId: "p_single" }]);
  await mobileFinalize(s4i, "pay_s_mob");
  const s4o = (await ordersOf("buyer_s_mobon"))[0];
  record("1  single products: order lines carry exactly the pre-P2 keys and no set fields on all four paths (web COD, web online intent + order, mobile COD, mobile online intent + order)",
    s1.status === 200 && keysOf(s1o.items[0]) === WEB_SINGLE_KEYS && noSet(s1o.items[0]) &&
    s2i.status === 200 && keysOf(s2i.intent.pricing.items[0]) === WEB_SINGLE_KEYS && keysOf(s2o.items[0]) === WEB_SINGLE_KEYS &&
    s3.status === 200 && keysOf(s3o.items[0]) === MOBILE_SINGLE_KEYS && noSet(s3o.items[0]) &&
    s4i.status === 200 && noSet(s4i.intent.items[0]) && keysOf(s4o.items[0]) === MOBILE_SINGLE_KEYS,
    `web=${keysOf(s1o?.items?.[0] || {})} | mob=${keysOf(s3o?.items?.[0] || {})} | statuses ${s1.status}/${s2i.status}/${s3.status}/${s4i.status}`);

  // ============ 2. Stray setContents on a single product is ignored ============
  const st1 = await webCod("buyer_stray_web", [{ id: "p_stray", qty: 1 }]);
  const st2 = await mobileCod("buyer_stray_mob", [{ productId: "p_stray" }]);
  const st1o = (await ordersOf("buyer_stray_web"))[0];
  const st2o = (await ordersOf("buyer_stray_mob"))[0];
  record("2  a single product carrying a stray setContents orders normally and its lines carry NO set fields (web + mobile COD)",
    st1.status === 200 && st2.status === 200 && noSet(st1o.items[0]) && noSet(st2o.items[0]) &&
    keysOf(st1o.items[0]) === WEB_SINGLE_KEYS && keysOf(st2o.items[0]) === MOBILE_SINGLE_KEYS,
    `${st1.status}/${st2.status}`);

  // ============ 3. Valid set: snapshot on all four paths ============
  const v1 = await webCod("buyer_v_webcod", [{ id: "p_set", qty: 2 }]);
  const v1o = (await ordersOf("buyer_v_webcod"))[0];
  const v2i = await webIntent("buyer_v_webon", [{ id: "p_set", qty: 1 }]);
  const v3 = await mobileCod("buyer_v_mobcod", [{ productId: "p_set", quantity: 2 }]);
  const v3o = (await ordersOf("buyer_v_mobcod"))[0];
  const v4i = await mobileIntent("buyer_v_mobon", [{ productId: "p_set" }]);
  record("3  a valid set: web COD order line, web online intent line, mobile COD order line and mobile online intent line carry { listingType: \"set\", setContents } equal to the stored (cleaned) contents",
    v1.status === 200 && hasSet(v1o.items[0]) && keysOf(v1o.items[0]) === `${WEB_SINGLE_KEYS},listingType,setContents`.split(",").sort().join(",") &&
    v2i.status === 200 && hasSet(v2i.intent.pricing.items[0]) &&
    v3.status === 200 && hasSet(v3o.items[0]) &&
    v4i.status === 200 && hasSet(v4i.intent.items[0]),
    `web=${JSON.stringify(v1o?.items?.[0]?.setContents)} statuses ${v1.status}/${v2i.status}/${v3.status}/${v4i.status}`);

  // ============ 4. Stock and money unchanged by being a set ============
  const setAfterV = await getP("p_set");
  record("4  stock / sales / money: the set behaves exactly like a product at the same price — web COD qty 2 at ₹1299 -> lineTotal 2598, total 2598, no shipping (above threshold); stock and sales moved by whole sets (2 web + 2 mobile COD; online intents take no stock)",
    v1o.items[0].price === 1299 && v1o.items[0].lineTotal === 2598 && v1o.total === 2598 && v1o.finalTotal === 2598 &&
    v3o.items[0].price === 1299 && v3o.items[0].qty === 2 &&
    setAfterV.stock === START_STOCK - 4 && setAfterV.sales === 4,
    `stock=${setAfterV.stock} sales=${setAfterV.sales} total=${v1o?.total} final=${v1o?.finalTotal}`);

  // ============ 5. Online: product edited after intent, before payment finalisation ============
  await db.collection("products").doc("p_set").update({ setContents: [{ name: "EDITED", qty: 5 }] });
  const f2 = await webFinalize(v2i, "pay_v_web");
  const f4 = await mobileFinalize(v4i, "pay_v_mob");
  const v2o = (await ordersOf("buyer_v_webon")).filter((o) => !o.duplicateIntentPayment);
  const v4o = (await ordersOf("buyer_v_mobon")).filter((o) => !o.duplicateIntentPayment);
  record("5  online finalisation copies the INTENT's contents: the product was edited after the intent was created, yet the web and mobile online orders carry the contents the customer paid for",
    f2.kind === "created" && f4.kind === "created" && v2o.length === 1 && v4o.length === 1 &&
    hasSet(v2o[0].items[0]) && hasSet(v4o[0].items[0]),
    `web=${f2.kind}/${JSON.stringify(v2o[0]?.items?.[0]?.setContents)} mob=${f4.kind}/${JSON.stringify(v4o[0]?.items?.[0]?.setContents)}`);

  // ============ 6. Online replay: same payment again (webhook after callback) ============
  const r2 = await webFinalize(v2i, "pay_v_web", "webhook");
  const r4 = await mobileFinalize(v4i, "pay_v_mob", "webhook");
  const v2o2 = (await ordersOf("buyer_v_webon"));
  const v4o2 = (await ordersOf("buyer_v_mobon"));
  const dup2 = await webFinalize(v2i, "pay_v_web_second");
  const v2o3 = await ordersOf("buyer_v_webon");
  const dupOrder = v2o3.find((o) => o.duplicateIntentPayment);
  record("6  online replay: re-finalising the same payment is idempotent (one order, contents unchanged); a SECOND payment on the finalised intent creates only the inert review record with items: []",
    r2.kind !== "created" && r4.kind !== "created" && v2o2.length === 1 && v4o2.length === 1 &&
    hasSet(v2o2[0].items[0]) && hasSet(v4o2[0].items[0]) &&
    dup2.kind !== "created" && v2o3.filter((o) => !o.duplicateIntentPayment).length === 1 &&
    !!dupOrder && Array.isArray(dupOrder.items) && dupOrder.items.length === 0,
    `replay=${r2.kind}/${r4.kind} orders=${v2o2.length}/${v4o2.length} second=${dup2.kind} dup=${!!dupOrder}`);

  // ============ 7. Product edited after the COD orders: orders unchanged ============
  const v1oAfter = (await ordersOf("buyer_v_webcod"))[0];
  const v3oAfter = (await ordersOf("buyer_v_mobcod"))[0];
  record("7  editing the product after ordering never changes an order (web + mobile COD lines still hold the original contents)",
    hasSet(v1oAfter.items[0]) && hasSet(v3oAfter.items[0]));
  await db.collection("products").doc("p_set").update({ setContents: CONTENTS });

  // ============ 8. Malformed stored contents: refused on every path, nothing written ============
  const malformed: Record<string, string> = {};
  let malformedClean = true;
  for (const id of Object.keys(BAD)) {
    const pid = `p_${id}`;
    const before = await getP(pid);
    const u = (p: string) => `buyer_${id}_${p}`;
    const a = await webCod(u("wc"), [{ id: pid, qty: 1 }]);
    const b = await webIntent(u("wo"), [{ id: pid, qty: 1 }]);
    const c = await mobileCod(u("mc"), [{ productId: pid }]);
    const d = await mobileIntent(u("mo"), [{ productId: pid }]);
    const after = await getP(pid);
    const writes =
      (await ordersOf(u("wc"))).length + (await ordersOf(u("wo"))).length + (await ordersOf(u("mc"))).length + (await ordersOf(u("mo"))).length +
      (await intentsOf(u("wo"))) + (await intentsOf(u("mo"))) + b.rzpCalls + d.rzpCalls;
    malformed[id] = `${a.status}/${b.status}/${c.status}/${d.status} writes=${writes} stock=${after.stock}`;
    if (![a, b, c, d].every((r) => r.status === 409) || writes !== 0 || after.stock !== before.stock || after.sales !== before.sales) {
      malformedClean = false;
    }
  }
  record("8  a product marked \"set\" whose stored contents are missing / null / not a list / qty 0 / one piece / unknown keys / invisible characters is refused 409 on ALL four paths — no order, no stock or sales change, no payment intent, no Razorpay order",
    malformedClean, JSON.stringify(malformed));

  // ============ 9. Client-supplied contents are ignored ============
  const forged = [{ name: "FORGED", qty: 9 }];
  const c1 = await webCod("buyer_forge_web", [{ id: "p_single", qty: 1, listingType: "set", setContents: forged }]);
  const c1o = (await ordersOf("buyer_forge_web"))[0];
  const c2 = await webCod("buyer_forge_web2", [{ id: "p_set", qty: 1, setContents: forged }]);
  const c2o = (await ordersOf("buyer_forge_web2"))[0];
  const c3 = await mobileCod("buyer_forge_mob", [{ productId: "p_single", listingType: "set", setContents: forged }]);
  const c3o = (await ordersOf("buyer_forge_mob"))[0];
  const c4 = await mobileCod("buyer_forge_mob2", [{ productId: "p_set", setContents: forged }]);
  const c4o = (await ordersOf("buyer_forge_mob2"))[0];
  const c5 = await mobileIntent("buyer_forge_mob3", [{ productId: "p_set", listingType: "set", setContents: forged }]);
  record("9  client-supplied listingType / setContents (web request items, mobile cart documents) never reach an order or intent: single stays single, a set keeps the product's own contents",
    c1.status === 200 && noSet(c1o.items[0]) && c2.status === 200 && hasSet(c2o.items[0]) &&
    c3.status === 200 && noSet(c3o.items[0]) && c4.status === 200 && hasSet(c4o.items[0]) &&
    c5.status === 200 && hasSet(c5.intent.items[0]),
    `${c1.status}/${c2.status}/${c3.status}/${c4.status}/${c5.status}`);

  // ============ 10. COD duplicate submit ============
  const before10 = await getP("p_set");
  const k10 = key();
  const d1 = await webCod("buyer_dup_web", [{ id: "p_set", qty: 1 }], k10);
  const d2 = await webCod("buyer_dup_web", [{ id: "p_set", qty: 1 }], k10);
  const k10b = key();
  const [d3, d4] = await Promise.all([
    webCod("buyer_dup_web2", [{ id: "p_set", qty: 1 }], k10b),
    webCod("buyer_dup_web2", [{ id: "p_set", qty: 1 }], k10b),
  ]);
  await setCart("buyer_dup_mob", [{ productId: "p_set" }]);
  const k10c = key();
  const [m1, m2] = await Promise.all([
    mobileCod("buyer_dup_mob", [], k10c, true),
    mobileCod("buyer_dup_mob", [], k10c, true),
  ]);
  const after10 = await getP("p_set");
  const dw = await ordersOf("buyer_dup_web");
  const dw2 = await ordersOf("buyer_dup_web2");
  const dm = await ordersOf("buyer_dup_mob");
  record("10 COD duplicate submit (same key, sequential and concurrent; web and mobile) creates ONE order each with the contents once, and takes stock once per order",
    d1.status === 200 && d2.status === 200 && d2.body.alreadyPlaced === true && dw.length === 1 && hasSet(dw[0].items[0]) &&
    [d3, d4].every((r) => r.status === 200) && dw2.length === 1 && hasSet(dw2[0].items[0]) &&
    [m1, m2].every((r) => r.status === 200) && dm.length === 1 && hasSet(dm[0].items[0]) && dm[0].items.length === 1 &&
    after10.stock === before10.stock - 3,
    `web=${dw.length} web2=${dw2.length} mob=${dm.length} stock ${before10.stock}->${after10.stock} (${d2.body.alreadyPlaced}) m=${m1.status}/${m2.status}`);

  // ============ 11. Web COD transaction consistency ============
  const before11 = await getP("p_set");
  afterNextGet = {
    path: "products/p_set",
    fn: async () => { await db.collection("products").doc("p_set").update({ setContents: [{ name: "Kurti", qty: 2 }] }); },
  };
  const t1 = await webCod("buyer_tx_changed", [{ id: "p_set", qty: 1 }]);
  const hookFired1 = afterNextGet === null;
  await db.collection("products").doc("p_set").update({ setContents: CONTENTS });
  afterNextGet = {
    path: "products/p_set",
    fn: async () => { await db.collection("products").doc("p_set").update({ setContents: [{ name: "Kurti", qty: 0 }] }); },
  };
  const t2 = await webCod("buyer_tx_invalid", [{ id: "p_set", qty: 1 }]);
  const hookFired2 = afterNextGet === null;
  afterNextGet = null;
  await db.collection("products").doc("p_set").update({ setContents: CONTENTS });
  afterNextGet = {
    path: "products/p_set",
    fn: async () => { await db.collection("products").doc("p_set").update({ title: "Kurti Set (renamed)" }); },
  };
  const t3 = await webCod("buyer_tx_other", [{ id: "p_set", qty: 1 }]);
  afterNextGet = null;
  const after11 = await getP("p_set");
  const t3o = (await ordersOf("buyer_tx_other"))[0];
  record("11 web COD: contents changed (or made invalid) between the pricing read and the transaction -> 409, no order, no stock change; a change to an unrelated field (title) does not trip the set check",
    hookFired1 && hookFired2 && t1.status === 409 && t2.status === 409 &&
    // The refusal is the set-consistency check itself, not another gate.
    /has changed since you started checking out/.test(String(t1.body.error)) &&
    /has changed since you started checking out/.test(String(t2.body.error)) &&
    (await ordersOf("buyer_tx_changed")).length === 0 && (await ordersOf("buyer_tx_invalid")).length === 0 &&
    t3.status === 200 && hasSet(t3o?.items?.[0]) && after11.stock === before11.stock - 1,
    `changed=${t1.status} invalid=${t2.status} other=${t3.status} stock ${before11.stock}->${after11.stock} hooks=${hookFired1}/${hookFired2}`);

  // ============ 12. Seller records + unchanged tax snapshot ============
  // confirm-order resolves a Combo's GST rate strictly (never a 0% default):
  // give the Combo a valid private tax record, as create-product writes one.
  {
    const now = { seconds: 1_700_000_000, nanoseconds: 0 };
    await db.collection("productTaxPrivate").doc("p_set").set({
      vendorId: VENDOR, combo: { hsn: "6204", gstRate: 5 }, items: {},
      comboTaxReview: { status: "UNVERIFIED", updatedAt: now }, updatedAt: now,
    });
  }
  const cs = await confirm(s1.orderId);
  const cv = await confirm(v1.orderId);
  const cm = await confirm(v3.orderId);
  const so = await db.collection("orders").doc(s1.orderId).get();
  const vo = await db.collection("orders").doc(v1.orderId).get();
  const mo = await db.collection("orders").doc(v3.orderId).get();
  const sellerV = (await db.collection("sellerOrders").where("orderId", "==", v1.orderId).get()).docs.map((d) => d.data() as any);
  const sellerM = (await db.collection("sellerOrders").where("orderId", "==", v3.orderId).get()).docs.map((d) => d.data() as any);
  const sellerS = (await db.collection("sellerOrders").where("orderId", "==", s1.orderId).get()).docs.map((d) => d.data() as any);
  const taxKeys = (o: any) => keysOf(o?.data()?.taxSnapshot?.items?.[0] || {});
  record("12 confirm-order: seller records copy the set line's contents (web + mobile) and single lines stay without them; the tax snapshot line has the SAME keys for a set as for a single product and carries no set fields",
    cs.status === 200 && cv.status === 200 && cm.status === 200 &&
    sellerV.length === 1 && hasSet(sellerV[0].items[0]) && sellerM.length === 1 && hasSet(sellerM[0].items[0]) &&
    sellerS.length === 1 && noSet(sellerS[0].items[0]) &&
    taxKeys(so) !== "" && taxKeys(vo) === taxKeys(so) && taxKeys(mo) === taxKeys(so) &&
    noSet(vo.data()?.taxSnapshot?.items?.[0]),
    `confirm=${cs.status}/${cv.status}/${cm.status} taxKeys=${taxKeys(so)} | ${taxKeys(vo)}`);
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

(DocumentReference.prototype as any).get = origGet;
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
