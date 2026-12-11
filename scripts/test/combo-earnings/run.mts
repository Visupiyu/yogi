/*
 * LOCAL-ONLY emulator harness — PR #23 end-to-end matrix, section F:
 * a Combo's seller money is computed EXACTLY like a single product's.
 *
 * Two sellers with identical setups: one lists a Combo, the other a single
 * product, at the same price. Through the REAL web COD and mobile online
 * (create-payment-order + the finalize a verified CAPTURED payment triggers)
 * routes and the REAL confirm-order, proves:
 *   E1  every numeric money field on the seller-order record (commission,
 *       commission rate, delivery charge, subtotal ...) is identical for the
 *       Combo and the single product; commission is 0 (lib/commissionPolicy:
 *       YOMICO charges no commission) even with a legacy commission setting
 *   E2  the parent orders' totals / delivery / discount fields are identical
 *   E3  after delivery (status set by FIXTURE — the delivery workflow is not
 *       driven here), the seller payable breakdown (earnings, payable,
 *       available) is identical for both sellers
 *   E4  the item-level return refund basis (refundableForOrderIndex) of the
 *       Combo line equals the single line's — a Combo is returned as ONE line
 *   E5  invoice GST differs ONLY by the declared rate (Combo 12% / single 18%
 *       on their own records) — the seller money does not depend on GST
 *
 * NOT covered (no code exists to test): GST on commission and TCS — the
 * codebase has neither (commission is fixed at 0).
 *
 * Firestore EMULATOR only (demo-* project); no network; `razorpay` is the
 * local fake. The purchase gate is opened inside this process only.
 *
 * Run:  npm test -- combo-earnings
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
    type: "service_account", project_id: PROJECT_ID, private_key_id: "test-key-id", private_key: privateKey,
    client_email: `test@${PROJECT_ID}.iam.gserviceaccount.com`, client_id: "000000000000000000000",
    token_uri: "https://oauth2.googleapis.com/token",
  });
}
process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.RAZORPAY_KEY_ID = "rzp_test_LOCALHARNESS";
process.env.RAZORPAY_KEY_SECRET = "test_secret_local_harness";
delete process.env.RESEND_API_KEY;
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
const GATE = "YOMICO_SET_PRODUCTS_PURCHASABLE";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const realFetch = globalThis.fetch;
const outbound: string[] = [];
globalThis.fetch = (async (input: Loose, init?: Loose) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    let idToken = "";
    try { idToken = JSON.parse(init?.body ?? "{}").idToken ?? ""; } catch {}
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
    return new Response(JSON.stringify({ users: [{ localId: parts[1], email: parts[2] || null, emailVerified: parts[3] === "true" }] }),
      { status: 200, headers: { "content-type": "application/json" } });
  }
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)) return realFetch(input, init);
  outbound.push(url);
  return new Response(JSON.stringify({ error: "blocked by test" }), { status: 599 });
}) as typeof fetch;

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { ADMIN_EMAIL } = await import("../../../lib/adminConfig.ts");
const { POST: webPlaceOrder } = await import("../../../app/api/place-order/route.ts");
const { POST: mobileCreatePaymentOrder } = await import("../../../app/api/mobile/create-payment-order/route.ts");
const { finalizeMobileOnlineOrder } = await import("../../../lib/mobileOnlineOrder.ts");
const { POST: confirmRoute } = await import("../../../app/api/confirm-order/route.ts");
const { loadVendorPayableBreakdown } = await import("../../../lib/vendorPayableServer.ts");
const { refundableForOrderIndex } = await import("../../../lib/itemRequests.ts");
const ct = await import("../../../lib/products/comboTax.ts");
const { control } = await import("../mobile-variant/control.mjs");
const { Timestamp } = await import("firebase-admin/firestore");

const db = getAdminDb();
type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = JSON.stringify;

const TAX = ct.PRODUCT_TAX_PRIVATE_COLLECTION;
const COLLECTIONS = ["orders", "sellerOrders", "products", TAX, ct.ORDER_TAX_PRIVATE_COLLECTION, ct.ORDER_COMBO_ITEMS_PRIVATE_COLLECTION,
  "counters", "paymentIntents", "cart", "coupons", "couponRedemptions", "rateLimits", "settings", "users", "notifications", "deliveryJobs",
  "unmatchedPayments", "vendors", "vendors_public", "audit_logs", "adminLogs", "orderEmails", "rewardTransactions", "vendor_payouts",
  "withdrawals", "itemRequests", "returns"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const VC = "vendor_combo";
const VS = "vendor_single";
const ID1 = "i_00000000000000e1";
const ID2 = "i_00000000000000e2";
const T0 = Timestamp.fromMillis(1_700_000_000_000);
const live = (vendorId: string) => ({ active: true, approved: true, approvalStatus: "approved", archived: false, vendorId, vendorName: vendorId, sales: 0 });
const PRICE = 999;
const comboDoc = { ...live(VC), title: "Earn Combo", name: "Earn Combo", sellingPrice: PRICE, mrp: 1499, stock: 30, thumbnail: "https://x/c.jpg",
  listingType: "set", setContents: [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }] };
const singleDoc = { ...live(VS), title: "Earn Single", name: "Earn Single", sellingPrice: PRICE, mrp: 1499, stock: 30, thumbnail: "https://x/s.jpg", gstRate: 18, hsn: "9405" };
const taxDoc = {
  vendorId: VC, combo: { hsn: "6204", gstRate: 12 },
  items: {
    [ID1]: { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
    [ID2]: { hsn: "6203", gstRate: 12, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
  },
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T0 }, updatedAt: T0,
};

const tok = (uid: string, email = `${uid}@example.com`) => `test:${uid}:${email}:true`;
const post = (url: string, body: unknown, token: string) => new Request(url, {
  method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
});
const out = async (res: Response) => ({ status: res.status, body: (await res.json().catch(() => ({}))) as Loose });
const BODY = { customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road" };
let n = 0;
async function webCod(uid: string, productId: string) {
  const idempotencyKey = `ekey${++n}x${Date.now()}`;
  const r = await out(await webPlaceOrder(post("http://x/api/place-order", { ...BODY, paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey, items: [{ id: productId, qty: 1 }] }, tok(uid))));
  return { ...r, orderId: `${uid}_${idempotencyKey}` };
}
let pay = 0;
async function mobilePaid(uid: string, productId: string) {
  for (const d of (await db.collection("cart").where("userId", "==", uid).get()).docs) await d.ref.delete();
  await db.collection("cart").add({ userId: uid, savedForLater: false, quantity: 1, name: "x", price: 1, productId });
  const r = await out(await mobileCreatePaymentOrder(post("http://x/api/mobile/create-payment-order", { ...BODY, deliverySlot: "" }, tok(uid))));
  const intent = (await db.collection("paymentIntents").doc(r.body.razorpayOrderId).get()).data() as Loose;
  const fin = await finalizeMobileOnlineOrder({ razorpayPaymentId: `pay_E${++pay}`, razorpayOrderId: r.body.razorpayOrderId, intent,
    capturedAmountPaise: intent.expectedAmountPaise, source: "mobile-app" }) as Loose;
  return { orderId: fin.orderId as string };
}
const confirm = async (orderId: string) => out(await confirmRoute(post("http://x/api/confirm-order", { orderId }, tok("admin_e", ADMIN_EMAIL))));
const getOrder = async (id: string) => (await db.collection("orders").doc(id).get()).data() as Loose;
const sellerOrderOf = async (orderId: string) => {
  const s = await db.collection("sellerOrders").where("orderId", "==", orderId).get();
  return s.docs.map((d) => d.data() as Loose);
};
/** Every top-level numeric field (the money on the record). */
const numbers = (o: Loose) => Object.fromEntries(Object.entries(o || {}).filter(([, v]) => typeof v === "number").sort(([a], [b]) => a.localeCompare(b)));
const ORDER_MONEY = ["total", "finalTotal", "itemsSubtotal", "deliveryCharge", "shippingCharge", "discount", "rewardValue", "commission", "commissionRate", "codFee"];
const orderMoney = (o: Loose) => Object.fromEntries(ORDER_MONEY.map((k) => [k, o?.[k] ?? null]));

try {
  await clearAll();
  // A legacy commission setting: the zero-commission policy must ignore it.
  await db.collection("settings").doc("global").set({
    commissionEnabled: true, commissionRate: 10, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  for (const v of [VC, VS]) {
    await db.collection("vendors").add({ uid: v, status: "Approved", kycStatus: "Approved", businessName: v,
      taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" }, taxVerificationStatus: "VERIFIED" });
  }
  await db.collection("products").doc("p_combo").set(comboDoc);
  await db.collection(TAX).doc("p_combo").set(taxDoc);
  await db.collection("products").doc("p_single").set(singleDoc);
  process.env[GATE] = "true";
  control.reset();

  const pairs = [
    { label: "web COD", combo: await webCod("buyer_ec", "p_combo"), single: await webCod("buyer_es", "p_single") },
    { label: "mobile online", combo: await mobilePaid("buyer_mc", "p_combo"), single: await mobilePaid("buyer_ms", "p_single") },
  ];
  const confirms: number[] = [];
  for (const p of pairs) { confirms.push((await confirm(p.combo.orderId)).status, (await confirm(p.single.orderId)).status); }

  const e1: Loose[] = [];
  const e2: Loose[] = [];
  for (const p of pairs) {
    const [sc] = await sellerOrderOf(p.combo.orderId);
    const [ss] = await sellerOrderOf(p.single.orderId);
    e1.push({ path: p.label, same: J(numbers(sc)) === J(numbers(ss)), combo: numbers(sc), single: numbers(ss),
      zeroCommission: [sc, ss].every((x) => (x?.commission ?? 0) === 0 && (x?.commissionRate ?? 0) === 0) });
    const oc = await getOrder(p.combo.orderId), os = await getOrder(p.single.orderId);
    e2.push({ path: p.label, same: J(orderMoney(oc)) === J(orderMoney(os)), combo: orderMoney(oc), zero: (oc.commission ?? 0) === 0 && (oc.commissionRate ?? 0) === 0 });
  }
  record("E1 seller-order record: every numeric money field identical for a Combo and a single product at the same price (web COD and mobile online); commission 0 / rate 0 despite a legacy 10% setting",
    confirms.every((s) => s === 200) && e1.every((x) => x.same && x.zeroCommission), J({ confirms, e1 }));
  record("E2 parent order totals / delivery / discount / commission identical for the Combo and the single product",
    e2.every((x) => x.same && x.zero), J(e2));

  // ---- E3 payable after delivery (FIXTURE: status set directly) ----
  // Delivered 30 days ago: past every product's payout hold (lib/payoutEligibility),
  // so "payable after delivery" means eligible — identically for the Combo and the single product.
  const deliveredLongAgo = Timestamp.fromMillis(Date.now() - 30 * 86_400_000);
  for (const p of pairs) {
    for (const id of [p.combo.orderId, p.single.orderId]) {
      await db.collection("orders").doc(id).update({ status: "Delivered", deliveredAt: deliveredLongAgo });
      for (const d of (await db.collection("sellerOrders").where("orderId", "==", id).get()).docs) {
        await d.ref.update({ status: "Delivered", deliveredAt: deliveredLongAgo });
      }
    }
  }
  const bc = await loadVendorPayableBreakdown(db, VC);
  const bs = await loadVendorPayableBreakdown(db, VS);
  record("E3 after delivery (status set by fixture), the Combo seller's payable breakdown (earnings, payable, available) equals the single-product seller's",
    J(numbers(bc)) === J(numbers(bs)) && Number((bc as Loose).payable) > 0, J({ combo: numbers(bc), single: numbers(bs) }));

  // ---- E4 return refund basis ----
  const rc = refundableForOrderIndex(await getOrder(pairs[0].combo.orderId), 0);
  const rs = refundableForOrderIndex(await getOrder(pairs[0].single.orderId), 0);
  record("E4 item-level return: the Combo is ONE order line whose refund basis equals the same-priced single product's (no per-item partial return of a Combo exists)",
    rc === rs && rc > 0, J({ rc, rs }));

  // ---- E5 GST differs only by declared rate ----
  const gc = (await getOrder(pairs[0].combo.orderId)).taxSnapshot?.items?.[0];
  const gs = (await getOrder(pairs[0].single.orderId)).taxSnapshot?.items?.[0];
  record("E5 invoice GST: Combo 12% / 6204 from its private record, single 18% / 9405 from its own fields — the same gross value; seller money (E1–E3) does not depend on the GST rate",
    gc?.gstRate === 12 && gc?.hsn === "6204" && gs?.gstRate === 18 && gs?.hsn === "9405" && gc?.grossValue === gs?.grossValue,
    J({ gc, gs }));

  record("NET no request left this machine", outbound.length === 0, J(outbound));
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

delete process.env[GATE];
try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
