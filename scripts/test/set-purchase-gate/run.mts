/*
 * LOCAL-ONLY emulator regression harness — Set Products purchase gate
 * (lib/products/setPurchaseGate.ts, YOMICO_SET_PRODUCTS_PURCHASABLE).
 * ---------------------------------------------------------------------------
 * Proves: the gate is OFF by default and opens only for exactly "true";
 * while OFF an approved, valid set is hidden from every storefront rule and
 * refused 409 on all four order paths (web COD, web online, mobile COD,
 * mobile online) with no order, stock, sales, coupon, points, intent or
 * Razorpay side effect — including in a cart mixed with a single product;
 * single products are unaffected; moderation state is unaffected; the gate
 * and the creation switch are independent; an intent created while the gate
 * was ON still finalises after it is turned OFF (the customer has paid).
 *
 * Firestore EMULATOR only; `razorpay` aliased to the local fake. No
 * production credentials. Both switches are set only inside this process.
 *
 * Run:  npm test -- set-purchase-gate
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
// Both switches start OFF whatever the shell has set.
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;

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
const { POST: createProduct } = await import("../../../app/api/seller/create-product/route.ts");
const { POST: moderateRoute } = await import("../../../app/api/admin/products/[id]/moderation/route.ts");
const { finalizeOnlineOrder } = await import("../../../lib/onlineOrder.ts");
const { finalizeMobileOnlineOrder } = await import("../../../lib/mobileOnlineOrder.ts");
const { setPurchasesEnabled, isSetPurchaseBlocked, SET_PURCHASE_GATE_ENV, SET_PURCHASE_UNAVAILABLE_MESSAGE } =
  await import("../../../lib/products/setPurchaseGate.ts");
const { SET_PRODUCTS_FLAG_ENV } = await import("../../../lib/products/setProductsFlag.ts");
const { isProductVisible, isApprovedForSale, productModerationStatus } = await import("../../../lib/products/visibility.ts");
const { isStorefrontVisible } = await import("../../../lib/products/legacyDisplay.ts");
const { toStorefrontProduct } = await import("../../../lib/storefront/publicStorefront.ts");
const { control } = await import("../mobile-variant/control.mjs");

const db = getAdminDb();

type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const COLLECTIONS = ["products", "orders", "sellerOrders", "cart", "paymentIntents", "coupons", "couponRedemptions",
  "counters", "rateLimits", "settings", "notifications", "users", "rewardTransactions", "pointsHolds", "deliveryJobs",
  "unmatchedPayments", "vendors", "vendors_public", "audit_logs", "adminLogs"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const ADMIN_UID = "admin_set_gate";
const VENDOR = "vendor_set_gate";
const START_STOCK = 50;
const gateOn = () => { process.env[SET_PURCHASE_GATE_ENV] = "true"; };
const gateOff = () => { delete process.env[SET_PURCHASE_GATE_ENV]; };

function req(url: string, body: unknown, uid: string, email = `${uid}@example.com`) {
  return new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer test:${uid}:${email}:true`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function json(res: Response): Promise<any> { return res.json().catch(() => ({})); }

const LIVE = { active: true, approved: true, approvalStatus: "approved", archived: false, vendorId: VENDOR, vendorName: "Gate Traders", sales: 0 };
const CONTENTS = [{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }];
// Stage 5A: what the seller form sends on create — each item's HSN + GST rate.
const CONTENTS_INPUT = CONTENTS.map((c) => ({ ...c, hsn: "6204", gstRate: 5 }));
const SINGLE = { ...LIVE, title: "Brass Lamp", name: "Brass Lamp", sellingPrice: 1000, mrp: 1500, stock: START_STOCK, thumbnail: "https://x/l.jpg" };
const SET = { ...LIVE, title: "Kurti Set", name: "Kurti Set", sellingPrice: 1299, mrp: 1999, stock: START_STOCK, thumbnail: "https://x/k.jpg",
  listingType: "set", setContents: CONTENTS };

async function seed() {
  await db.collection("settings").doc("global").set({
    commissionEnabled: false, commissionRate: 0, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  await db.collection("coupons").add({ code: "SAVE10", discount: 10, active: true });
  await db.collection("vendors").add({ uid: VENDOR, status: "Approved", kycStatus: "Approved", businessName: "Gate Traders",
    taxProfile: { gstStatus: "UNREGISTERED" } });
  await db.collection("products").doc("p_single").set(SINGLE);
  await db.collection("products").doc("p_set").set(SET);
}
async function getP(id: string) { return (await db.collection("products").doc(id).get()).data() as any; }
async function ordersOf(uid: string) {
  return (await db.collection("orders").where("userId", "==", uid).get()).docs.map((d) => ({ id: d.id, ...(d.data() as any) }));
}
async function sideEffects(uid: string) {
  const user = (await db.collection("users").doc(uid).get()).data() as any;
  return {
    orders: (await ordersOf(uid)).length,
    intents: (await db.collection("paymentIntents").where("uid", "==", uid).get()).size,
    coupons: (await db.collection("couponRedemptions").where("userId", "==", uid).get()).size,
    ledger: (await db.collection("rewardTransactions").where("userId", "==", uid).get()).size,
    hold: (await db.collection("pointsHolds").doc(uid).get()).exists,
    points: Number(user?.rewardPoints ?? 0),
  };
}

const BODY = { customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road" };
let n = 0;
const key = () => `gatekey${++n}x${Date.now()}`;
async function webCod(uid: string, items: unknown[], extra: Record<string, unknown> = {}) {
  const res = await webPlaceOrder(req("http://x/api/place-order", { ...BODY, paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey: key(), items, ...extra }, uid));
  return { status: res.status, body: await json(res) };
}
async function setCart(uid: string, lines: Record<string, unknown>[]) {
  for (const d of (await db.collection("cart").where("userId", "==", uid).get()).docs) await d.ref.delete();
  for (const l of lines) await db.collection("cart").add({ userId: uid, savedForLater: false, quantity: 1, name: "x", price: 1, ...l });
}
async function mobileCod(uid: string, lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  await setCart(uid, lines);
  const res = await mobilePlaceOrder(req("http://x/api/mobile/place-order", { ...BODY, deliverySlot: "", idempotencyKey: key(), ...extra }, uid));
  return { status: res.status, body: await json(res) };
}
async function webIntent(uid: string, items: unknown[], extra: Record<string, unknown> = {}) {
  control.reset();
  const res = await webCreateOrder(req("http://x/api/create-order", { ...BODY, items, ...extra }, uid));
  const body = await json(res);
  const intent = res.status === 200 && body.id ? (await db.collection("paymentIntents").doc(body.id).get()).data() as any : null;
  return { status: res.status, body, razorpayOrderId: body.id as string, intent, rzpCalls: control.calls.ordersCreate };
}
async function mobileIntent(uid: string, lines: Record<string, unknown>[], extra: Record<string, unknown> = {}) {
  await setCart(uid, lines);
  control.reset();
  const res = await mobileCreatePaymentOrder(req("http://x/api/mobile/create-payment-order", { ...BODY, deliverySlot: "", ...extra }, uid));
  const body = await json(res);
  const intent = res.status === 200 && body.razorpayOrderId
    ? (await db.collection("paymentIntents").doc(body.razorpayOrderId).get()).data() as any : null;
  return { status: res.status, body, razorpayOrderId: body.razorpayOrderId as string, intent, rzpCalls: control.calls.ordersCreate };
}
const webFinalize = (i: { razorpayOrderId: string; intent: any }, paymentId: string) =>
  finalizeOnlineOrder({ razorpayPaymentId: paymentId, razorpayOrderId: i.razorpayOrderId, intent: i.intent, capturedAmountPaise: i.intent.expectedAmountPaise, source: "browser" });
const mobileFinalize = (i: { razorpayOrderId: string; intent: any }, paymentId: string) =>
  finalizeMobileOnlineOrder({ razorpayPaymentId: paymentId, razorpayOrderId: i.razorpayOrderId, intent: i.intent, capturedAmountPaise: i.intent.expectedAmountPaise, source: "mobile-app" });

try {
  await clearAll();
  await seed();

  // ============ 1. Gate value handling ============
  const offDefault = setPurchasesEnabled();
  const loose: Record<string, boolean> = {};
  for (const v of ["TRUE", "True", "1", "yes", "on", "true ", " true", ""]) {
    process.env[SET_PURCHASE_GATE_ENV] = v;
    loose[JSON.stringify(v)] = setPurchasesEnabled() || !isSetPurchaseBlocked(SET);
  }
  gateOn();
  const exactOn = setPurchasesEnabled() && !isSetPurchaseBlocked(SET);
  gateOff();
  record("1  purchase gate is OFF by default; only exactly \"true\" opens it (TRUE / 1 / yes / on / padded / empty stay OFF)",
    offDefault === false && Object.values(loose).every((x) => x === false) && exactOn === true,
    `default=${offDefault} loose=${JSON.stringify(loose)} exact=${exactOn}`);

  // ============ 2. Storefront visibility (gate OFF) ============
  const singleVisible = isProductVisible(SINGLE) && isStorefrontVisible(SINGLE) && toStorefrontProduct("p_single", SINGLE) !== null;
  const setHidden = !isProductVisible(SET) && !isStorefrontVisible(SET) && toStorefrontProduct("p_set", SET) === null;
  const oddTypes = ["single", "SET", "bundle", undefined].every((t) => isProductVisible({ ...SINGLE, listingType: t }));
  record("2  gate OFF: an approved set is hidden by every storefront rule (isProductVisible, isStorefrontVisible, toStorefrontProduct); single products — including ones with a non-\"set\" listingType — stay visible",
    singleVisible && setHidden && oddTypes, `single=${singleVisible} setHidden=${setHidden} oddTypes=${oddTypes}`);

  // ============ 3. Moderation state unaffected ============
  record("3  moderation state is NOT affected by the gate: an approved set is still isApprovedForSale and reads \"live\" to sellers/admins",
    isApprovedForSale(SET) === true && productModerationStatus(SET) === "live", `${isApprovedForSale(SET)}/${productModerationStatus(SET)}`);

  // ============ 4. All four paths refuse a set (gate OFF), no side effects ============
  const setBefore = await getP("p_set");
  for (const u of ["g_wc", "g_wo", "g_mc", "g_mo"]) await db.collection("users").doc(u).set({ rewardPoints: 300 }, { merge: true });
  const a = await webCod("g_wc", [{ id: "p_set", qty: 1 }], { couponCode: "SAVE10", redeemPoints: true });
  const aQuote = await webIntent("g_wq", [{ id: "p_set", qty: 1 }], { paymentMethod: "PAY_ON_DELIVERY_UPI" });
  const b = await webIntent("g_wo", [{ id: "p_set", qty: 1 }], { couponCode: "SAVE10", redeemPoints: true });
  const c = await mobileCod("g_mc", [{ productId: "p_set" }], { couponCode: "SAVE10" });
  const d = await mobileIntent("g_mo", [{ productId: "p_set" }], { couponCode: "SAVE10" });
  const setAfter = await getP("p_set");
  const fx = {
    wc: await sideEffects("g_wc"), wo: await sideEffects("g_wo"), mc: await sideEffects("g_mc"), mo: await sideEffects("g_mo"),
  };
  const clean = Object.values(fx).every((e) => e.orders === 0 && e.intents === 0 && e.coupons === 0 && e.ledger === 0 && !e.hold && e.points === 300);
  record("4  gate OFF: an approved, valid set is refused 409 on web COD, web online (and its COD quote), mobile COD and mobile online — no order, no stock/sales change, no coupon claim, no points movement or hold, no payment intent, no Razorpay order",
    [a, aQuote, b, c, d].every((r) => r.status === 409) &&
    a.body.error === SET_PURCHASE_UNAVAILABLE_MESSAGE && b.body.error === SET_PURCHASE_UNAVAILABLE_MESSAGE &&
    b.rzpCalls === 0 && d.rzpCalls === 0 && clean &&
    setAfter.stock === setBefore.stock && setAfter.sales === setBefore.sales,
    `status=${a.status}/${aQuote.status}/${b.status}/${c.status}/${d.status} rzp=${b.rzpCalls}/${d.rzpCalls} fx=${JSON.stringify(fx)} stock=${setBefore.stock}->${setAfter.stock}`);

  // ============ 5. Mixed cart: the whole order is refused ============
  const singleBefore = await getP("p_single");
  const m1 = await webCod("g_mix_web", [{ id: "p_single", qty: 1 }, { id: "p_set", qty: 1 }]);
  const m2 = await mobileCod("g_mix_mob", [{ productId: "p_single" }, { productId: "p_set" }]);
  const m3 = await webIntent("g_mix_wo", [{ id: "p_single", qty: 1 }, { id: "p_set", qty: 1 }]);
  const m4 = await mobileIntent("g_mix_mo", [{ productId: "p_single" }, { productId: "p_set" }]);
  const singleMid = await getP("p_single");
  const mixWrites = (await ordersOf("g_mix_web")).length + (await ordersOf("g_mix_mob")).length +
    (await sideEffects("g_mix_wo")).intents + (await sideEffects("g_mix_mo")).intents + m3.rzpCalls + m4.rzpCalls;
  record("5  gate OFF: a cart mixing a single product and a set is refused 409 as a whole on all four paths — the single product's stock is untouched and nothing is written",
    [m1, m2, m3, m4].every((r) => r.status === 409) && mixWrites === 0 && singleMid.stock === singleBefore.stock,
    `${m1.status}/${m2.status}/${m3.status}/${m4.status} writes=${mixWrites} stock=${singleBefore.stock}->${singleMid.stock}`);

  // ============ 6. Single products unaffected (gate OFF) ============
  const s1 = await webCod("g_s_wc", [{ id: "p_single", qty: 1 }]);
  const s2 = await webIntent("g_s_wo", [{ id: "p_single", qty: 1 }]);
  const s2f = s2.status === 200 ? await webFinalize(s2, "pay_gate_s_web") : { kind: "none" };
  const s3 = await mobileCod("g_s_mc", [{ productId: "p_single" }]);
  const s4 = await mobileIntent("g_s_mo", [{ productId: "p_single" }]);
  const s4f = s4.status === 200 ? await mobileFinalize(s4, "pay_gate_s_mob") : { kind: "none" };
  const singleAfter = await getP("p_single");
  record("6  gate OFF: single products order normally on all four paths (web COD 200, web online intent + finalised order, mobile COD 200, mobile online intent + finalised order); stock moves by exactly 4",
    s1.status === 200 && s2.status === 200 && (s2f as any).kind === "created" && s3.status === 200 &&
    s4.status === 200 && (s4f as any).kind === "created" &&
    (await ordersOf("g_s_wc")).length === 1 && (await ordersOf("g_s_mc")).length === 1 &&
    singleAfter.stock === singleMid.stock - 4,
    `${s1.status}/${s2.status}:${(s2f as any).kind}/${s3.status}/${s4.status}:${(s4f as any).kind} stock ${singleMid.stock}->${singleAfter.stock}`);

  // ============ 7. Gate ON: a set is visible and orderable ============
  gateOn();
  const on1 = await webCod("g_on_wc", [{ id: "p_set", qty: 1 }]);
  const on2 = await mobileCod("g_on_mc", [{ productId: "p_set" }]);
  const on3 = await webIntent("g_on_wo", [{ id: "p_set", qty: 1 }]);
  const visibleOn = isProductVisible(SET) && toStorefrontProduct("p_set", SET) !== null;
  const on1o = (await ordersOf("g_on_wc"))[0];
  record("7  gate ON (exactly \"true\"): the set is visible and orderable on web COD, mobile COD and web online, with its contents snapshotted",
    visibleOn && on1.status === 200 && on2.status === 200 && on3.status === 200 &&
    on1o?.items?.[0]?.listingType === "set" && on3.intent?.pricing?.items?.[0]?.listingType === "set",
    `visible=${visibleOn} ${on1.status}/${on2.status}/${on3.status}`);

  // ============ 8. Intent created while ON, gate turned OFF before payment ============
  const on4 = await mobileIntent("g_on_mo", [{ productId: "p_set" }]);
  gateOff();
  const f3 = await webFinalize(on3, "pay_gate_on_web");
  const f4 = on4.status === 200 ? await mobileFinalize(on4, "pay_gate_on_mob") : { kind: "none" };
  record("8  an intent created while the gate was ON still finalises after it is turned OFF (the customer has already paid; finalisation never refuses), and the order keeps its set snapshot",
    on4.status === 200 && f3.kind === "created" && (f4 as any).kind === "created" &&
    (await ordersOf("g_on_wo"))[0]?.items?.[0]?.listingType === "set" &&
    (await ordersOf("g_on_mo"))[0]?.items?.[0]?.listingType === "set",
    `${f3.kind}/${(f4 as any).kind}`);

  // ============ 9. Independence of the creation switch and the purchase gate ============
  // Creation ON + purchase OFF: a seller can create a set and an admin can
  // approve it, yet no customer can see or buy it.
  process.env[SET_PRODUCTS_FLAG_ENV] = "true";
  gateOff();
  const created = await createProduct(req("http://x/api/seller/create-product", {
    product: { title: "Gate Set", description: "x", brand: "B", categoryId: "HOME", sellingPrice: 999, mrp: 1499, stock: 5,
      gstRate: 5, hsn: "6204", thumbnail: "https://x/g.jpg", images: ["https://x/g.jpg"], slug: "gate-set", variants: [],
      specifications: {}, warranty: "", returnDays: 7, listingType: "set", setContents: CONTENTS_INPUT },
  }, VENDOR));
  const createdBody = await json(created);
  const newId = createdBody.productId as string;
  const approve = newId
    ? await moderateRoute(req(`http://x/api/admin/products/${newId}/moderation`, { action: "approve" }, ADMIN_UID, ADMIN_EMAIL), { params: Promise.resolve({ id: newId }) })
    : new Response(null, { status: 0 });
  const approvedDoc = newId ? await getP(newId) : null;
  const buyNew = newId ? await webCod("g_ind_buy", [{ id: newId, qty: 1 }]) : { status: 0, body: {} };
  const buyNewMob = newId ? await mobileCod("g_ind_buy_mob", [{ productId: newId }]) : { status: 0, body: {} };
  // Creation OFF + purchase ON: no new sets, but an existing set is orderable.
  delete process.env[SET_PRODUCTS_FLAG_ENV];
  gateOn();
  const createOff = await createProduct(req("http://x/api/seller/create-product", {
    product: { title: "Gate Set 2", description: "x", brand: "B", categoryId: "HOME", sellingPrice: 999, mrp: 1499, stock: 5,
      gstRate: 5, hsn: "6204", thumbnail: "https://x/g.jpg", images: ["https://x/g.jpg"], slug: "gate-set-2", variants: [],
      specifications: {}, warranty: "", returnDays: 7, listingType: "set", setContents: CONTENTS_INPUT },
  }, VENDOR));
  const createOffBody = await json(createOff);
  const buyExisting = await webCod("g_ind_buy2", [{ id: "p_set", qty: 1 }]);
  gateOff();
  record("9  the switches are independent: creation ON + purchase OFF -> a seller creates a set (pending), an admin approves it, yet it stays hidden and both COD paths refuse it 409; creation OFF + purchase ON -> new sets refused (403 SET_PRODUCTS_DISABLED) while an existing set is orderable",
    created.status === 200 && approve.status === 200 && approvedDoc?.approvalStatus === "approved" &&
    approvedDoc?.listingType === "set" && !isProductVisible(approvedDoc) &&
    buyNew.status === 409 && buyNewMob.status === 409 &&
    createOff.status === 403 && createOffBody.code === "SET_PRODUCTS_DISABLED" && buyExisting.status === 200,
    `create=${created.status} approve=${approve.status} status=${approvedDoc?.approvalStatus} buy=${buyNew.status}/${buyNewMob.status} createOff=${createOff.status}/${createOffBody.code} buyExisting=${buyExisting.status}`);

  // ============ 10. Both switches end OFF ============
  record("10 both switches are OFF at the end of the suite",
    process.env[SET_PURCHASE_GATE_ENV] === undefined && process.env[SET_PRODUCTS_FLAG_ENV] === undefined && !setPurchasesEnabled());
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
