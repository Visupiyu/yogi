/*
 * LOCAL-ONLY emulator harness — Combo products, Stage 4 ORDERS & INVENTORY
 * (stored listingType "set"; customers see "Combo").
 * ---------------------------------------------------------------------------
 * Through the real web COD, web online, mobile COD and mobile online routes
 * and the real cancel-order route, proves:
 *   - order-time Rs 499 minimum on COMBO lines only: a Combo (or its chosen
 *     variant) priced below Rs 499 is refused 409 on all four paths with
 *     nothing written; exactly Rs 499 orders; a legacy single product below
 *     Rs 499 still orders exactly as before;
 *   - the server re-prices: a client price / listingType in the request or in
 *     the mobile cart document never reaches the order;
 *   - one Combo takes ONE from the Combo's own stock, N Combos take N; a
 *     single product named like an item, and every other product, keep their
 *     stock; insufficient Combo stock is refused with nothing written;
 *   - concurrent orders cannot oversell a Combo (web and mobile);
 *   - cancelling restores the Combo's stock exactly once (repeat and
 *     concurrent cancels restore nothing more); item-named products untouched;
 *   - with the purchase gate OFF both MOBILE routes refuse a Combo with the
 *     explicit Combo 409 message (and nothing written), while single products
 *     still order on mobile.
 *
 * Firestore EMULATOR only (demo-* project); `razorpay` aliased to the local
 * fake. The purchase gate is opened inside this process only where a test
 * needs a Combo to be orderable, and both switches end OFF.
 *
 * Run:  npm test -- set-orders-stage4
 */
import crypto from "node:crypto";

const hostPort = process.env.FIRESTORE_EMULATOR_HOST;
if (!hostPort || !/^(127\.0\.0\.1|localhost):\d+$/.test(hostPort)) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST is not a local emulator. Run under `firebase emulators:exec`.");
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
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
const GATE = "YOMICO_SET_PRODUCTS_PURCHASABLE";
const gateOn = () => { process.env[GATE] = "true"; };
const gateOff = () => { delete process.env[GATE]; };

// Identity Toolkit lookups are answered locally; anything else that is not the
// local emulator is refused and recorded.
const realFetch = globalThis.fetch;
const outbound: string[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    let idToken = "";
    try { idToken = JSON.parse(init?.body ?? "{}").idToken ?? ""; } catch {}
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
    return new Response(
      JSON.stringify({ users: [{ localId: parts[1], email: parts[2] || null, emailVerified: parts[3] === "true" }] }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)) return realFetch(input, init);
  outbound.push(url);
  return new Response(JSON.stringify({ error: "blocked by test" }), { status: 599 });
}) as typeof fetch;

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { POST: webPlaceOrder } = await import("../../../app/api/place-order/route.ts");
const { POST: webCreateOrder } = await import("../../../app/api/create-order/route.ts");
const { POST: mobilePlaceOrder } = await import("../../../app/api/mobile/place-order/route.ts");
const { POST: mobileCreatePaymentOrder } = await import("../../../app/api/mobile/create-payment-order/route.ts");
const { POST: cancelRoute } = await import("../../../app/api/cancel-order/route.ts");
const { SET_PURCHASE_UNAVAILABLE_MESSAGE } = await import("../../../lib/products/setPurchaseGate.ts");
const { COMBO_PRICE_BELOW_MINIMUM_MESSAGE } = await import("../../../lib/products/setContents.ts");
const { control } = await import("../mobile-variant/control.mjs");

const db = getAdminDb();
type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = JSON.stringify;

const COLLECTIONS = ["products", "orders", "sellerOrders", "cart", "paymentIntents", "coupons", "couponRedemptions",
  "counters", "rateLimits", "settings", "notifications", "users", "rewardTransactions", "deliveryJobs",
  "unmatchedPayments", "vendors", "vendors_public", "audit_logs", "adminLogs"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const VENDOR = "vendor_s4";
const LIVE = { active: true, approved: true, approvalStatus: "approved", archived: false, vendorId: VENDOR, vendorName: "Combo Traders", sales: 0 };
const CONTENTS = [{ name: "Kurti", qty: 1, description: "Cotton" }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }];
const combo = (extra: Record<string, unknown> = {}) => ({ ...LIVE, title: "KPD Combo", name: "KPD Combo", sellingPrice: 599, mrp: 999, stock: 20, thumbnail: "https://x/c.jpg", listingType: "set", setContents: CONTENTS, ...extra });
const single = (title: string, extra: Record<string, unknown> = {}) => ({ ...LIVE, title, name: title, sellingPrice: 799, mrp: 999, stock: 20, thumbnail: "https://x/s.jpg", ...extra });

function req(url: string, body: unknown, uid: string) {
  return new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer test:${uid}:${uid}@example.com:true`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function json(res: Response): Promise<any> { return res.json().catch(() => ({})); }
const BODY = { customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road" };
let n = 0;
const key = () => `s4key${++n}x${Date.now()}`;
async function webCod(uid: string, items: unknown[], idempotencyKey = key()) {
  const res = await webPlaceOrder(req("http://x/api/place-order", { ...BODY, paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey, items }, uid));
  return { status: res.status, body: await json(res), orderId: `${uid}_${idempotencyKey}` };
}
async function webOnline(uid: string, items: unknown[]) {
  control.reset();
  const res = await webCreateOrder(req("http://x/api/create-order", { ...BODY, items }, uid));
  return { status: res.status, body: await json(res), rzp: control.calls.ordersCreate };
}
async function setCart(uid: string, lines: Record<string, unknown>[]) {
  for (const d of (await db.collection("cart").where("userId", "==", uid).get()).docs) await d.ref.delete();
  for (const l of lines) await db.collection("cart").add({ userId: uid, savedForLater: false, quantity: 1, name: "x", price: 1, ...l });
}
async function mobileCod(uid: string, lines: Record<string, unknown>[], idempotencyKey = key()) {
  await setCart(uid, lines);
  const res = await mobilePlaceOrder(req("http://x/api/mobile/place-order", { ...BODY, deliverySlot: "", idempotencyKey }, uid));
  return { status: res.status, body: await json(res), orderId: `${uid}_${idempotencyKey}` };
}
async function mobileOnline(uid: string, lines: Record<string, unknown>[]) {
  await setCart(uid, lines);
  control.reset();
  const res = await mobileCreatePaymentOrder(req("http://x/api/mobile/create-payment-order", { ...BODY, deliverySlot: "" }, uid));
  return { status: res.status, body: await json(res), rzp: control.calls.ordersCreate };
}
async function cancel(uid: string, orderId: string) {
  const res = await cancelRoute(req("http://x/api/cancel-order", { orderId }, uid));
  return { status: res.status, body: await json(res) };
}
const stock = async (id: string) => Number(((await db.collection("products").doc(id).get()).data() as any)?.stock);
const orderCount = async () => (await db.collection("orders").get()).size;
const intentCount = async () => (await db.collection("paymentIntents").get()).size;
const order = async (id: string) => (await db.collection("orders").doc(id).get()).data() as any;

async function seed() {
  await db.collection("settings").doc("global").set({
    commissionEnabled: false, commissionRate: 0, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  await db.collection("vendors").add({ uid: VENDOR, status: "Approved", kycStatus: "Approved", businessName: "Combo Traders",
    taxProfile: { gstStatus: "UNREGISTERED" } });
  const put = (id: string, d: Record<string, unknown>) => db.collection("products").doc(id).set(d);
  await put("c_ok", combo());
  await put("c_499", combo({ title: "Combo 499", sellingPrice: 499 }));
  await put("c_low", combo({ title: "Legacy Low Combo", sellingPrice: 450 }));
  await put("c_var", combo({ title: "Sized Combo", stock: 0, variants: [
    { id: "v_ok", attributes: { Size: "M" }, stock: 10, price: 649 },
    { id: "v_low", attributes: { Size: "S" }, stock: 10, price: 450 },
  ] }));
  await put("c_tight", combo({ title: "Tight Combo", stock: 2 }));
  await put("c_race_web", combo({ title: "Race Web", stock: 3 }));
  await put("c_race_mob", combo({ title: "Race Mobile", stock: 2 }));
  await put("c_cancel", combo({ title: "Cancel Combo", stock: 10 }));
  await put("s_kurti", single("Kurti"));              // a separately listed product named like an item
  await put("s_pant", single("Pant"));
  await put("s_low", single("Legacy Low Lamp", { sellingPrice: 300 }));
  await put("s_lamp", single("Brass Lamp"));
}

try {
  await clearAll();
  await seed();
  gateOn(); // most cases need a Combo to be orderable (in this process only)

  // ============ 1. Rs 499 on Combo lines, all four paths ============
  const o0 = await orderCount(); const i0 = await intentCount(); const st0 = await stock("c_low");
  const lowWeb = await webCod("buyer_a", [{ id: "c_low", qty: 1 }]);
  const lowWebOnline = await webOnline("buyer_a", [{ id: "c_low", qty: 1 }]);
  const lowMob = await mobileCod("buyer_m1", [{ productId: "c_low", quantity: 1 }]);
  const lowMobOnline = await mobileOnline("buyer_m1", [{ productId: "c_low", quantity: 1 }]);
  const writesAfterLow = { orders: (await orderCount()) - o0, intents: (await intentCount()) - i0, stock: (await stock("c_low")) - st0 };
  const all409 = [lowWeb, lowWebOnline, lowMob, lowMobOnline].every((r) => r.status === 409 && r.body.error === COMBO_PRICE_BELOW_MINIMUM_MESSAGE);
  record("1  a Combo priced below Rs 499 (stored before the rule) is refused 409 with the Combo message on web COD, web online, mobile COD and mobile online — no order, intent, Razorpay order or stock change",
    all409 && J(writesAfterLow) === '{"orders":0,"intents":0,"stock":0}' && lowWebOnline.rzp === 0 && lowMobOnline.rzp === 0,
    J({ s: [lowWeb.status, lowWebOnline.status, lowMob.status, lowMobOnline.status], writesAfterLow }));

  // ============ 2. Variant price, exactly Rs 499, legacy single unaffected ============
  const varLowWeb = await webCod("buyer_b", [{ id: "c_var", qty: 1, variantId: "v_low" }]);
  const varLowMob = await mobileCod("buyer_m2", [{ productId: "c_var", quantity: 1, variantId: "v_low" }]);
  const varOk = await webCod("buyer_b", [{ id: "c_var", qty: 1, variantId: "v_ok" }]);
  const at499 = await webCod("buyer_b", [{ id: "c_499", qty: 1 }]);
  const singleLow = await webCod("buyer_b", [{ id: "s_low", qty: 1 }]);
  const varOkLine = varOk.status === 200 ? (await order(varOk.orderId))?.items?.[0] : null;
  record("2  a Combo variant priced below Rs 499 is refused (web + mobile COD, 409 Combo message); a Rs 649 variant orders at its own price; exactly Rs 499 orders; a legacy SINGLE product at Rs 300 still orders as before (no new single-product check)",
    varLowWeb.status === 409 && varLowWeb.body.error === COMBO_PRICE_BELOW_MINIMUM_MESSAGE &&
    varLowMob.status === 409 && varLowMob.body.error === COMBO_PRICE_BELOW_MINIMUM_MESSAGE &&
    varOk.status === 200 && varOkLine?.price === 649 && varOkLine?.variantId === "v_ok" &&
    at499.status === 200 && singleLow.status === 200,
    J({ varLowWeb: varLowWeb.status, varLowMob: varLowMob.status, varOk: varOk.status, price: varOkLine?.price, at499: at499.status, singleLow: singleLow.status }));

  // ============ 3. Server re-prices; client fields never reach the order ============
  const tamperWeb = await webCod("buyer_c", [{ id: "c_ok", qty: 1, price: 1, listingType: "single", setContents: [{ name: "Free", qty: 9 }] }]);
  const tamperMob = await mobileCod("buyer_m3", [{ productId: "c_ok", quantity: 1, price: 1, listingType: "single", setContents: [] }]);
  const tw = tamperWeb.status === 200 ? (await order(tamperWeb.orderId)) : null;
  const tm = tamperMob.status === 200 ? (await order(tamperMob.orderId)) : null;
  const okLine = (o: any) => o?.items?.[0]?.price === 599 && o?.items?.[0]?.listingType === "set" &&
    J(o?.items?.[0]?.setContents) === J(CONTENTS) && o?.items?.length === 1;
  record("3  the server re-prices from the product: a client price of Rs 1 and a forged listingType / setContents (web request, mobile cart document) never reach the order — the line is the complete Combo at Rs 599 with its real contents, one line, no item lines",
    tamperWeb.status === 200 && tamperMob.status === 200 && okLine(tw) && okLine(tm) && tw.total === 599 && tm.total === 599,
    J({ web: tw?.items?.[0]?.price, mob: tm?.items?.[0]?.price, webTotal: tw?.total }));

  // ============ 4. Stock: one / many Combos; item-named products untouched ============
  const before4 = { combo: await stock("c_ok"), kurti: await stock("s_kurti"), pant: await stock("s_pant"), lamp: await stock("s_lamp") };
  const one = await webCod("buyer_d", [{ id: "c_ok", qty: 1 }]);
  const afterOne = await stock("c_ok");
  const three = await mobileCod("buyer_m4", [{ productId: "c_ok", quantity: 3 }]);
  const afterThree = await stock("c_ok");
  const mixed = await webCod("buyer_d", [{ id: "c_ok", qty: 2 }, { id: "s_lamp", qty: 1 }]);
  const after4 = { combo: await stock("c_ok"), kurti: await stock("s_kurti"), pant: await stock("s_pant"), lamp: await stock("s_lamp") };
  record("4  one Combo takes ONE from the Combo's own stock, three take THREE, and a mixed cart (2 Combos + 1 single) takes 2 from the Combo and 1 from the single; the separately listed 'Kurti' and 'Pant' products keep their stock",
    one.status === 200 && three.status === 200 && mixed.status === 200 &&
    afterOne === before4.combo - 1 && afterThree === afterOne - 3 && after4.combo === afterThree - 2 &&
    after4.lamp === before4.lamp - 1 && after4.kurti === before4.kurti && after4.pant === before4.pant,
    J({ before4, afterOne, afterThree, after4 }));

  // ============ 5. Insufficient Combo stock ============
  const o5 = await orderCount();
  const tooMany = await webCod("buyer_e", [{ id: "c_tight", qty: 3 }]);
  const tooManyMob = await mobileCod("buyer_m5", [{ productId: "c_tight", quantity: 3 }]);
  // Web COD keeps its existing insufficient-stock status (400); mobile COD its existing 409.
  record("5  ordering more complete Combos than the Combo's stock (3 of 2) is refused on web COD (existing 400) and mobile COD (existing 409); no order is written and the stock stays 2",
    tooMany.status === 400 && /insufficient stock/i.test(String(tooMany.body.error)) && tooManyMob.status === 409 && (await orderCount()) === o5 && (await stock("c_tight")) === 2,
    J({ web: [tooMany.status, tooMany.body.error], mob: [tooManyMob.status, tooManyMob.body.error] }));

  // ============ 6. Concurrent orders cannot oversell ============
  const raceWeb = await Promise.all(Array.from({ length: 6 }, (_, i) => webCod(`racer_w${i}`, [{ id: "c_race_web", qty: 1 }])));
  const raceMob = await Promise.all(Array.from({ length: 5 }, async (_, i) => mobileCod(`racer_m${i}`, [{ productId: "c_race_mob", quantity: 1 }])));
  const okWeb = raceWeb.filter((r) => r.status === 200).length;
  const okMob = raceMob.filter((r) => r.status === 200).length;
  const sWeb = await stock("c_race_web");
  const sMob = await stock("c_race_mob");
  record("6  concurrent orders cannot oversell a Combo: 6 simultaneous web orders for a Combo with 3 in stock -> exactly 3 succeed, stock 0; 5 simultaneous mobile orders for 2 in stock -> exactly 2 succeed, stock 0; the rest are refused, never negative",
    okWeb === 3 && sWeb === 0 && okMob === 2 && sMob === 0 &&
    raceWeb.filter((r) => r.status !== 200).every((r) => r.status === 409) &&
    raceMob.filter((r) => r.status !== 200).every((r) => r.status === 409),
    J({ okWeb, sWeb, okMob, sMob, webStatuses: raceWeb.map((r) => r.status), mobStatuses: raceMob.map((r) => r.status) }));

  // ============ 7. Cancellation restores Combo stock exactly once ============
  const kurti7 = await stock("s_kurti");
  const s7 = await stock("c_cancel");
  const placed = await webCod("buyer_f", [{ id: "c_cancel", qty: 2 }]);
  const afterPlace = await stock("c_cancel");
  const c1 = await cancel("buyer_f", placed.orderId);
  const afterCancel = await stock("c_cancel");
  const c2 = await cancel("buyer_f", placed.orderId);
  const afterRepeat = await stock("c_cancel");
  const placed2 = await webCod("buyer_g", [{ id: "c_cancel", qty: 3 }]);
  const afterPlace2 = await stock("c_cancel");
  const concurrent = await Promise.all([cancel("buyer_g", placed2.orderId), cancel("buyer_g", placed2.orderId), cancel("buyer_g", placed2.orderId)]);
  const afterConcurrent = await stock("c_cancel");
  const cancelledOrder = await order(placed.orderId);
  record("7  cancelling a Combo order restores the Combo's own stock exactly once (+2); a repeat cancel restores nothing; three CONCURRENT cancels of another order restore its 3 exactly once; the item-named 'Kurti' product is untouched; the order keeps its Combo snapshot",
    placed.status === 200 && afterPlace === s7 - 2 && c1.status === 200 && afterCancel === s7 &&
    afterRepeat === s7 && placed2.status === 200 && afterPlace2 === s7 - 3 && afterConcurrent === s7 &&
    concurrent.every((r) => r.status === 200) && (await stock("s_kurti")) === kurti7 &&
    cancelledOrder?.status === "Cancelled" && J(cancelledOrder?.items?.[0]?.setContents) === J(CONTENTS),
    J({ s7, afterPlace, c1: c1.status, afterCancel, c2: [c2.status, c2.body?.message || c2.body?.error], afterRepeat, afterPlace2, concurrent: concurrent.map((r) => r.status), afterConcurrent }));

  // ============ 8. Gate OFF: explicit Combo 409 on both MOBILE routes; single unaffected ============
  gateOff();
  const o8 = await orderCount(); const i8 = await intentCount(); const s8 = await stock("c_ok");
  const offCod = await mobileCod("buyer_m6", [{ productId: "c_ok", quantity: 1 }]);
  const offOnline = await mobileOnline("buyer_m6", [{ productId: "c_ok", quantity: 1 }]);
  const offMixed = await mobileCod("buyer_m6", [{ productId: "s_lamp", quantity: 1 }, { productId: "c_ok", quantity: 1 }]);
  const offCodWrites = { orders: (await orderCount()) - o8, intents: (await intentCount()) - i8, stock: (await stock("c_ok")) - s8 };
  const singleMobOff = await mobileCod("buyer_m7", [{ productId: "s_lamp", quantity: 1 }]);
  const singleMobOnlineOff = await mobileOnline("buyer_m7", [{ productId: "s_lamp", quantity: 1 }]);
  record("8  gate OFF: mobile COD and mobile online refuse a Combo — alone or mixed with a single product — with 409 and the explicit Combo message, writing no order, intent, Razorpay order or stock change; single products still order on mobile COD and online",
    [offCod, offOnline, offMixed].every((r) => r.status === 409 && r.body.error === SET_PURCHASE_UNAVAILABLE_MESSAGE) &&
    J(offCodWrites) === '{"orders":0,"intents":0,"stock":0}' && offOnline.rzp === 0 &&
    singleMobOff.status === 200 && singleMobOnlineOff.status === 200,
    J({ s: [offCod.status, offOnline.status, offMixed.status], msg: offCod.body.error, offCodWrites, single: [singleMobOff.status, singleMobOnlineOff.status] }));

  // ============ 9. Gate OFF on web too, and nothing left the machine ============
  const offWeb = await webCod("buyer_h", [{ id: "c_ok", qty: 1 }]);
  const offWebOnline = await webOnline("buyer_h", [{ id: "c_ok", qty: 1 }]);
  record("9  gate OFF: web COD and web online refuse the Combo with the same explicit 409; both switches end OFF; no request left the machine",
    offWeb.status === 409 && offWeb.body.error === SET_PURCHASE_UNAVAILABLE_MESSAGE &&
    offWebOnline.status === 409 && offWebOnline.body.error === SET_PURCHASE_UNAVAILABLE_MESSAGE &&
    process.env[GATE] === undefined && process.env.YOMICO_SET_PRODUCTS_ENABLED === undefined && outbound.length === 0,
    J({ web: offWeb.status, online: offWebOnline.status, outbound }));
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

gateOff();
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
