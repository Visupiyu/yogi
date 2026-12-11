/*
 * Firestore-EMULATOR integration — PR #23 payout / commission review:
 *   L  payment lifecycle: the commission stamp is taken at SERVER finalization
 *      of a CAPTURED payment (never checkout start, an authorization, a failed
 *      payment or a client time); duplicate webhooks / callbacks re-stamp nothing.
 *   H  product-level payout eligibility through the ONE payable calculation.
 *   D  payout dates enforced server-side (10th / 20th / 30th IST).
 *   N  payable never negative; internal recovery snapshot.
 *   P  provider refund reversal -> compensating ledger entry.
 *   R  reconciliation decision corrected -> compensation, original kept.
 * Clock: YOMICO_TEST_NOW (emulator + demo-* project + not Vercel only). The
 * commission STAMP uses the real server clock by design and is not pinned.
 * Firestore EMULATOR only; no network; `razorpay` = local fake.
 *
 * Run:  npm test -- payout-commission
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
    modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" },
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
// LOCAL TEST VALUE ONLY — not a real Razorpay webhook secret.
process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_local_payout_commission";
delete process.env.YOMICO_TEST_NOW;
delete process.env.RESEND_API_KEY;
delete process.env.CRON_SECRET;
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
const { POST: cancelRoute } = await import("../../../app/api/cancel-order/route.ts");
const { POST: transitionRoute } = await import("../../../app/api/item-request/transition/route.ts");
const { POST: legacyReturnStatusRoute } = await import("../../../app/api/admin/returns/[id]/status/route.ts");
const { POST: adminReversalRoute } = await import("../../../app/api/admin/orders/[id]/commission-reversal/route.ts");
const { GET: listCasesRoute } = await import("../../../app/api/admin/commission-reconciliation/route.ts");
const { POST: decideCaseRoute } = await import("../../../app/api/admin/commission-reconciliation/[id]/route.ts");
const { itemKeyForOrderIndex, itemRequestId, refundableForOrderIndex } = await import("../../../lib/itemRequests.ts");
const { buildSellerOrderStatement } = await import("../../../lib/sellerOrderStatement.ts");
const { GET: cronRoute } = await import("../../../app/api/cron/settle-commission/route.ts");
const { loadVendorPayableBreakdown } = await import("../../../lib/vendorPayableServer.ts");
const { settleOrderCommission, settleDueCommissions, reverseOrderCommission } = await import("../../../lib/commissionSettlementServer.ts");
const cp = await import("../../../lib/commissionPolicy.ts");
const { COMMISSION_LEDGER_COLLECTION: LEDGER, COMMISSION_RECONCILIATION_COLLECTION: CASES } = await import("../../../lib/commissionSettlement.ts");
const ct = await import("../../../lib/products/comboTax.ts");
const { control } = await import("../mobile-variant/control.mjs");
const { buildSellerOrderSummary } = await import("../../../lib/sellerOrders/sellerOrderView.ts");
const { Timestamp } = await import("firebase-admin/firestore");
const { POST: createOrderRoute } = await import("../../../app/api/create-order/route.ts");
const { POST: finalizeRoute } = await import("../../../app/api/finalize-online-order/route.ts");
const { POST: webhookRoute } = await import("../../../app/api/razorpay/webhook/route.ts");
const { onlineOrderIdFor } = await import("../../../lib/onlineOrder.ts");
const { POST: payoutHoldsRoute } = await import("../../../app/api/admin/payout-holds/route.ts");
const { POST: refundReversalsRoute } = await import("../../../app/api/admin/refund-reversals/route.ts");
const { POST: recordPayoutRoute } = await import("../../../app/api/admin/record-payout/route.ts");
const { POST: settleWithdrawalRoute } = await import("../../../app/api/settle-withdrawal/route.ts");
const { snapshotSellerRecoveries, SELLER_RECOVERY_COLLECTION } = await import("../../../lib/payoutRecoveryServer.ts");
const { REFUND_REVERSAL_COLLECTION } = await import("../../../lib/commissionSettlementServer.ts");
const { listPayoutReview } = await import("../../../lib/payoutHoldsServer.ts");
const { POST: ticketRoute, GET: ticketOrdersRoute } = await import("../../../app/api/support/tickets/route.ts");
const { GET: payoutHoldsListRoute } = await import("../../../app/api/admin/payout-holds/route.ts");
const { POST: logisticsRoute } = await import("../../../app/api/admin/seller-logistics-charges/route.ts");
const { SELLER_LOGISTICS_COLLECTION } = await import("../../../lib/sellerLogisticsServer.ts");

const db = getAdminDb();
type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = JSON.stringify;

const COLLECTIONS = ["orders", "addresses", "sellerOrders", "products", ct.PRODUCT_TAX_PRIVATE_COLLECTION, ct.ORDER_TAX_PRIVATE_COLLECTION,
  ct.ORDER_COMBO_ITEMS_PRIVATE_COLLECTION, "counters", "paymentIntents", "cart", "coupons", "couponRedemptions", "rateLimits", "settings",
  "users", "notifications", "deliveryJobs", "unmatchedPayments", "vendors", "vendors_public", "audit_logs", "adminLogs", "orderEmails",
  "rewardTransactions", "vendor_payouts", "withdrawals", "itemRequests", "returns", LEDGER, CASES, REFUND_REVERSAL_COLLECTION, SELLER_RECOVERY_COLLECTION, "tickets", SELLER_LOGISTICS_COLLECTION];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const VS = "vendor_single";   // single products
const VC = "vendor_combo";    // Combos
const VH = "vendor_hist";     // historical order
const VW = "vendor_withdrew"; // withdrew before a return
const VA = "vendor_a";        // seller A in multi-seller orders
const VB = "vendor_b";        // seller B in multi-seller orders
const ID1 = "i_00000000000000e1";
const ID2 = "i_00000000000000e2";
const T0 = Timestamp.fromMillis(1_700_000_000_000);
const DAY = 86_400_000;
const live = (vendorId: string) => ({ active: true, approved: true, approvalStatus: "approved", archived: false, vendorId, vendorName: vendorId, sales: 0 });
const single = (title: string) => ({ ...live(VS), title, name: title, sellingPrice: 999, mrp: 1499, stock: 50, thumbnail: "https://x/s.jpg", gstRate: 18, hsn: "9405" });
const combo = (title: string) => ({ ...live(VC), title, name: title, sellingPrice: 999, mrp: 1499, stock: 50, thumbnail: "https://x/c.jpg",
  listingType: "set", setContents: [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }] });
const taxDoc = {
  vendorId: VC, combo: { hsn: "6204", gstRate: 12 },
  items: {
    [ID1]: { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
    [ID2]: { hsn: "6203", gstRate: 12, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
  },
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T0 }, updatedAt: T0,
};

const tok = (uid: string, email = `${uid}@example.com`) => `test:${uid}:${email}:true`;
const ADMIN = tok("admin_c", ADMIN_EMAIL);
const post = (url: string, body: unknown, token: string) => new Request(url, {
  method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
});
const out = async (res: Response) => ({ status: res.status, body: (await res.json().catch(() => ({}))) as Loose });
const BODY = { customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road" };
/**
 * FIXTURE: the buyer's own saved address (Gujarat), which checkout sends by id
 * since PR #24 — the server resolves it and freezes the validated delivery
 * state that the GST TCS classification uses (sellers here are registered in
 * Maharashtra, so their sales are inter-state: IGST 0.5%).
 */
async function savedAddress(uid: string) {
  const id = `addr_${uid}`;
  await db.collection("addresses").doc(id).set({ userId: uid, type: "Home", fullName: "Test Buyer", phone: "9898989898",
    addressLine1: "1 Test Road", addressLine2: "", landmark: "", city: "Surat", state: "Gujarat", pincode: "395001", isDefault: true });
  return id;
}
let n = 0;
async function webCod(uid: string, productId: string | { id: string; qty: number }[], qty = 1) {
  const idempotencyKey = `ckey${++n}x${Date.now()}`;
  // The customer profile a refund credits (the refund routes update, never create, it).
  await db.collection("users").doc(uid).set({ email: `${uid}@example.com`, rewardPoints: 0 }, { merge: true });
  const r = await out(await webPlaceOrder(post("http://x/api/place-order", { ...BODY, addressId: await savedAddress(uid), paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey, items: Array.isArray(productId) ? productId : [{ id: productId, qty }] }, tok(uid))));
  if (r.status !== 200) throw new Error(`web COD failed ${r.status} ${J(r.body)}`);
  return `${uid}_${idempotencyKey}`;
}
let pay = 0;
async function mobilePaid(uid: string, productId: string) {
  for (const d of (await db.collection("cart").where("userId", "==", uid).get()).docs) await d.ref.delete();
  await db.collection("cart").add({ userId: uid, savedForLater: false, quantity: 1, name: "x", price: 1, productId });
  const r = await out(await mobileCreatePaymentOrder(post("http://x/api/mobile/create-payment-order", { ...BODY, deliverySlot: "" }, tok(uid))));
  const intent = (await db.collection("paymentIntents").doc(r.body.razorpayOrderId).get()).data() as Loose;
  const fin = await finalizeMobileOnlineOrder({ razorpayPaymentId: `pay_C${++pay}`, razorpayOrderId: r.body.razorpayOrderId, intent,
    capturedAmountPaise: intent.expectedAmountPaise, source: "mobile-app" }) as Loose;
  return fin.orderId as string;
}
const confirm = async (orderId: string) => out(await confirmRoute(post("http://x/api/confirm-order", { orderId }, ADMIN)));
const getOrder = async (id: string) => (await db.collection("orders").doc(id).get()).data() as Loose;
/** FIXTURE: record delivery (the delivery workflow itself is not driven here). */
async function deliver(orderId: string, at: Date) {
  await db.collection("orders").doc(orderId).update({ status: "Delivered", deliveredAt: Timestamp.fromDate(at), paymentStatus: "Paid" });
}
/** FIXTURE: re-stamp as the SHIPPED policy stamps an order placed at the first instant of 5% (see header). */
async function stamp5(orderId: string) {
  await db.collection("orders").doc(orderId).update({ commissionTerms: cp.commissionTermsAt(new Date("2027-04-01T00:01:00+05:30")) });
}
/** FIXTURE: re-stamp as an order placed inside the introductory period. */
async function stampIntro(orderId: string) {
  await db.collection("orders").doc(orderId).update({ commissionTerms: cp.commissionTermsAt(new Date("2027-01-15T12:00:00+05:30")) });
}
const reversalsOf = async (orderId: string) => (await db.collection(LEDGER).where("orderId", "==", orderId).get()).docs
  .map((d) => ({ id: d.id, ...d.data() } as Loose)).filter((l) => l.kind === "reversal");
/**
 * FIXTURE: an item request on the order line selling `productId`, identified
 * exactly as /api/item-request creates it (itemKey, seller, product; doc id
 * itemRequestId(orderId, itemKey) — one request per line). A request for only
 * some of a line's units (not creatable through the app today) gets a suffix.
 */
async function requestDoc(orderId: string, productId: string, fields: Record<string, unknown>, idSuffix = "") {
  const order = await getOrder(orderId);
  const idx = (order.items as Loose[]).findIndex((l) => (l.productId || l.id) === productId);
  const k = itemKeyForOrderIndex(order, idx)!;
  const line = order.items[idx];
  const id = itemRequestId(orderId, k.itemKey) + idSuffix;
  await db.collection("itemRequests").doc(id).set({
    orderId, vendorId: k.vendorId, productId: k.productId, itemKey: k.itemKey, userId: order.userId, userEmail: `${order.userId}@example.com`,
    item: { productId: k.productId, name: "x", unitPrice: Number(line.price), qty: Number(line.qty) }, history: [], ...fields,
  });
  return id;
}
let unitReq = 0;
/** FIXTURE: a return that has reached REFUND_PENDING (the pickup / inspection workflow is not driven). */
async function refundPendingReturn(orderId: string, vendorId: string, uid: string, productId: string, _unitPrice: number, qty: number, opts: { refundAmount?: number } = {}) {
  const order = await getOrder(orderId);
  const idx = (order.items as Loose[]).findIndex((l) => (l.productId || l.id) === productId && l.vendorId === vendorId);
  const line = order.items[idx];
  const lineQty = Number(line.qty);
  const amount = opts.refundAmount ?? (refundableForOrderIndex(order, idx) * qty) / lineQty;
  return requestDoc(orderId, productId, {
    userId: uid, type: "return", status: "REFUND_PENDING", item: { productId, name: "x", unitPrice: Number(line.price), qty },
    refund: { amount, credited: false },
  }, qty < lineQty ? `__u${++unitReq}` : "");
}
const transitionTo = async (requestId: string, toStatus: string, token = ADMIN) =>
  out(await transitionRoute(post("http://x/api/item-request/transition", { requestId, toStatus }, token)));
const adminReverse = async (orderId: string, token?: string) => out(await adminReversalRoute(new Request(`http://x/api/admin/orders/${orderId}/commission-reversal`, {
  method: "POST", headers: token ? { authorization: `Bearer ${token}` } : {} }), { params: Promise.resolve({ id: orderId }) }));
const casesOf = async (orderId: string) => (await db.collection(CASES).where("orderId", "==", orderId).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Loose));
const decideCase = async (caseId: string, body: unknown, token = ADMIN) =>
  out(await decideCaseRoute(post(`http://x/api/admin/commission-reconciliation/${caseId}`, body, token), { params: Promise.resolve({ id: caseId }) }));
const settled5 = async (uid: string, items: string | { id: string; qty: number }[]) => {
  const id = await webCod(uid, items);
  await stamp5(id);
  await confirm(id);
  await deliver(id, new Date("2026-08-01T10:00:00Z"));
  const r = await settleOrderCommission(db, id, new Date("2026-08-09T10:00:00Z"));
  return { id, r };
};
const toRefunded = async (requestId: string, token = ADMIN) =>
  out(await transitionRoute(post("http://x/api/item-request/transition", { requestId, toStatus: "REFUNDED" }, token)));
const CRON = "cron_test_secret_local";
const runCron = async () => out(await cronRoute(new Request("http://x/api/cron/settle-commission", { headers: { authorization: `Bearer ${CRON}` } })));
const ledgerFor = async (vendorId: string) => (await db.collection(LEDGER).where("vendorId", "==", vendorId).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Loose));
const ledgerCount = async () => (await db.collection(LEDGER).get()).size;
const payable = async (v: string) => loadVendorPayableBreakdown(db, v) as Promise<Loose>;
const sellerOrder = async (orderId: string, v: string) => (await db.collection("sellerOrders").doc(`${orderId}_${v}`).get()).data() as Loose;
const { payoutNow } = await import("../../../lib/payoutEligibility.ts");

const KEY_SECRET = "test_secret_local_harness";
const WEBHOOK_SECRET = "whsec_local_payout_commission";
const setNow = (iso: string | null) => { if (iso) process.env.YOMICO_TEST_NOW = iso; else delete process.env.YOMICO_TEST_NOW; };

// ---- fake Razorpay state (local only) ----
type RzpOrder = { id: string; amount: number; currency: string; notes: Record<string, string>; status: string };
const rzpOrders = new Map<string, RzpOrder>();
const rzpPayments = new Map<string, { id: string; order_id: string; amount: number; currency: string; status: string }>();
let rzpSeq = 0;
function installRazorpayFake() {
  control.reset();
  control.ordersCreate = async (o: { amount: number; currency: string; notes: Record<string, string> }) => {
    const order = { id: `order_PC${++rzpSeq}`, amount: o.amount, currency: o.currency, notes: { ...o.notes }, status: "created" };
    rzpOrders.set(order.id, order);
    return order;
  };
  control.ordersFetch = async (id: string) => {
    const order = rzpOrders.get(id);
    if (!order) throw { statusCode: 400, error: { code: "BAD_REQUEST_ERROR", description: "order not found" } };
    return order;
  };
  control.paymentsFetch = async (id: string) => {
    const p = rzpPayments.get(id);
    if (!p) throw { statusCode: 400, error: { code: "BAD_REQUEST_ERROR", description: "payment not found" } };
    return p;
  };
}
const hmac = (secret: string, data: string) => crypto.createHmac("sha256", secret).update(data).digest("hex");
async function createIntent(uid: string) {
  await db.collection("users").doc(uid).set({ email: `${uid}@example.com`, rewardPoints: 0 }, { merge: true });
  const r = await out(await createOrderRoute(post("http://x/api/create-order", { ...BODY, addressId: await savedAddress(uid), items: [{ id: "s1", qty: 1 }] }, tok(uid))));
  if (r.status !== 200 || !r.body.id) throw new Error(`create-order failed ${r.status} ${J(r.body)}`);
  return { rzpOrderId: String(r.body.id), amount: Number(r.body.amount) };
}
const finalizeWeb = async (uid: string, orderId: string, paymentId: string) => out(await finalizeRoute(post("http://x/api/finalize-online-order",
  { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: hmac(KEY_SECRET, `${orderId}|${paymentId}`) }, tok(uid))));
async function webhook(event: string, paymentId: string, orderId: string, amount: number, status: string) {
  const raw = J({ event, payload: { payment: { entity: { id: paymentId, order_id: orderId, amount, currency: "INR", status } } } });
  return out(await webhookRoute(new Request("http://x/api/razorpay/webhook", {
    method: "POST", headers: { "content-type": "application/json", "x-razorpay-signature": hmac(WEBHOOK_SECRET, raw) }, body: raw })));
}
const ordersForRzp = async (rzpOrderId: string) => (await db.collection("orders").where("razorpayOrderId", "==", rzpOrderId).get()).docs;

const holdAction = async (body: Record<string, unknown>, token = ADMIN) => out(await payoutHoldsRoute(post("http://x/api/admin/payout-holds", body, token)));
const lineOf = async (orderId: string, productId: string) => (await getOrder(orderId)).items.findIndex((l: Loose) => (l.productId || l.id) === productId);
const notesFor = async (uid: string) => (await db.collection("notifications").where("userId", "==", uid).get()).docs.map((d) => d.data() as Loose);
const auditsFor = async (action: string) => (await db.collection("audit_logs").where("action", "==", action).get()).docs.map((d) => d.data() as Loose);
const recordPayout = async (vendorUid: string, amount: number, idempotencyKey: string) =>
  out(await recordPayoutRoute(post("http://x/api/admin/record-payout", { vendorUid, amount, idempotencyKey }, ADMIN)));
const settleWithdrawal = async (withdrawalId: string) => out(await settleWithdrawalRoute(post("http://x/api/settle-withdrawal", { withdrawalId }, ADMIN)));
const providerReversal = async (body: Record<string, unknown>, token = ADMIN) => out(await refundReversalsRoute(post("http://x/api/admin/refund-reversals", body, token)));
const compensationsOf = async (orderId: string) => (await db.collection(LEDGER).where("orderId", "==", orderId).get()).docs
  .map((d) => ({ id: d.id, ...d.data() } as Loose)).filter((l) => l.kind === "reversal-compensation");

try {
  await clearAll();
  installRazorpayFake();
  setNow(null);
  await db.collection("settings").doc("global").set({
    commissionEnabled: true, commissionRate: 10, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  for (const v of [VS, VA, VB, VW]) {
    await db.collection("vendors").add({ uid: v, status: "Approved", kycStatus: "Approved", businessName: v,
      taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" }, taxVerificationStatus: "VERIFIED" });
  }
  await db.collection("products").doc("s1").set(single("Lamp"));
  await db.collection("products").doc("a1").set({ ...single("Shirt"), vendorId: VA, vendorName: VA, sellingPrice: 999 });
  await db.collection("products").doc("a2").set({ ...single("Cap"), vendorId: VA, vendorName: VA, sellingPrice: 600 });
  await db.collection("products").doc("b1").set({ ...single("Bag"), vendorId: VB, vendorName: VB, sellingPrice: 800 });

  // =================== V historical delivered orders (READ-ONLY analysis) ===================
  // FIXTURE dataset: delivered orders recorded the way older orders were — some with a
  // trusted delivery time, some without. The analysis must count only the products with
  // NO trusted time, report their unpaid amounts, and write NOTHING.
  const VH1 = "vendor_hist_1";
  const VH2 = "vendor_hist_2";
  for (const v of [VH1, VH2]) await db.collection("vendors").add({ uid: v, status: "Approved", kycStatus: "Approved", businessName: v });
  const longAgo = Timestamp.fromMillis(Date.now() - 60 * DAY);
  const histOrder = async (id: string, items: { id: string; vendorId: string; price: number }[], extra: Record<string, unknown>) => {
    const total = items.reduce((t, i) => t + i.price, 0);
    await db.collection("orders").doc(id).set({ userId: "buyer_hist", vendorIds: [...new Set(items.map((i) => i.vendorId))],
      items: items.map((i) => ({ ...i, qty: 1, name: i.id })), total, shippingCharge: 49, finalTotal: total + 49, deliveryCost: 49, freeDeliveryApplied: false,
      paymentMethod: "COD", createdAt: Timestamp.fromMillis(Date.now() - 90 * DAY), ...extra });
    for (const v of new Set(items.map((i) => i.vendorId))) {
      const mine = items.filter((i) => i.vendorId === v).reduce((t, i) => t + i.price, 0);
      await db.collection("sellerOrders").doc(`${id}_${v}`).set({ orderId: id, vendorId: v, vendorSubtotal: mine, vendorCommission: 0, vendorEarning: mine, sellerDeliveryCharge: 0 });
    }
  };
  await histOrder("hist_1", [{ id: "hp1", vendorId: VH1, price: 800 }], { status: "Delivered", paymentStatus: "Paid", deliveredAt: longAgo }); // trusted
  await histOrder("hist_2", [{ id: "hp2", vendorId: VH1, price: 500 }], { status: "Delivered", paymentStatus: "Paid" });                 // missing
  await histOrder("hist_3", [{ id: "hp3", vendorId: VH1, price: 300 }, { id: "hp4", vendorId: VH2, price: 700 }], { status: "Delivered", paymentStatus: "Paid" }); // missing x2
  await histOrder("hist_4", [{ id: "hp5", vendorId: VH1, price: 400 }, { id: "hp6", vendorId: VH2, price: 600 }], { status: "Delivered", paymentStatus: "Paid" });
  const h4 = await getOrder("hist_4");
  await db.collection("sellerOrders").doc(`hist_4_${VH2}`).update({ itemFulfilment: { [itemKeyForOrderIndex(h4, 1)!.itemKey]: { status: "Delivered", deliveredAt: longAgo } } }); // VH2 line trusted
  await histOrder("hist_5", [{ id: "hp7", vendorId: VH1, price: 900 }], { status: "Shipped", paymentStatus: "Pending" });   // not delivered
  await histOrder("hist_6", [{ id: "hp8", vendorId: VH2, price: 250 }], { status: "Delivered", paymentStatus: "Pending" }); // COD not verified
  const fingerprint = async () => {
    const parts: string[] = [];
    for (const c of ["orders", "sellerOrders", "vendors", "audit_logs", "notifications", "vendor_payouts", "withdrawals"]) {
      for (const d of (await db.collection(c).get()).docs) parts.push(`${c}/${d.id}@${d.updateTime.toMillis()}`);
    }
    return parts.sort().join("|");
  };
  const fp0 = await fingerprint();
  const review = await listPayoutReview(db);
  const listSeller = await out(await payoutHoldsListRoute(new Request("http://x/api/admin/payout-holds", { headers: { authorization: `Bearer ${tok(VH1)}` } })));
  const listAdmin = await out(await payoutHoldsListRoute(new Request("http://x/api/admin/payout-holds", { headers: { authorization: `Bearer ${ADMIN}` } })));
  const fp1 = await fingerprint();
  const dr = review.summary["delivery-review"];
  const drRows = review.rows.filter((r) => r.bucket === "delivery-review").map((r) => `${r.orderId}:${r.vendorId}:${r.amount}`).sort();
  record(`V1 HISTORICAL delivered orders (fixture): the read-only analysis finds ${dr?.lines} product line(s) on ${dr?.orders} order(s) with NO trusted delivery time, Rs ${dr?.amount} unpaid and held for review — exactly hist_2 (500), hist_3 (300 + 700), hist_4's VH1 line (400); the trusted lines, the undelivered order and the unverified COD order are not counted; NOTHING was written; the admin list is admin-only and returns the same figures`,
    dr?.lines === 4 && dr?.orders === 3 && dr?.amount === 1900 &&
      J(drRows) === J(["hist_2:vendor_hist_1:500", "hist_3:vendor_hist_1:300", "hist_3:vendor_hist_2:700", "hist_4:vendor_hist_1:400"]) &&
      fp0 === fp1 && listSeller.status === 403 && listAdmin.status === 200 && listAdmin.body.summary?.["delivery-review"]?.amount === 1900,
    J({ summary: review.summary, drRows, unchanged: fp0 === fp1, list: [listSeller.status, listAdmin.status] }));
  const confirmH2 = await holdAction({ action: "confirm-delivery", orderId: "hist_2", vendorId: VH1, lineIndex: 0,
    deliveredAt: new Date(Date.now() - 45 * DAY).toISOString(), note: "Courier POD #TEST-1 signed by the customer" });
  const review2 = await listPayoutReview(db);
  record("V2 the safe procedure: an admin confirms hist_2's delivery time FROM EVIDENCE (note cites the POD) -> that line leaves the review list (4 -> 3 lines, Rs 1900 -> 1400) and its own 7-day period runs from the confirmed time; the others stay held",
    confirmH2.status === 200 && review2.summary["delivery-review"]?.lines === 3 && review2.summary["delivery-review"]?.amount === 1400,
    J({ st: confirmH2.status, after: review2.summary["delivery-review"] }));
  // Remove the historical fixture so later sections start from the same state as before.
  for (const id of ["hist_1", "hist_2", "hist_3", "hist_4", "hist_5", "hist_6"]) {
    await db.collection("orders").doc(id).delete();
    for (const v of [VH1, VH2]) await db.collection("sellerOrders").doc(`${id}_${v}`).delete();
  }

  // =================== L payment lifecycle ===================
  const iAuth = await createIntent("buyer_l1");
  rzpPayments.set("pay_auth1", { id: "pay_auth1", order_id: iAuth.rzpOrderId, amount: iAuth.amount, currency: "INR", status: "authorized" });
  const fAuth = await finalizeWeb("buyer_l1", iAuth.rzpOrderId, "pay_auth1");
  const wAuthEvt = await webhook("payment.authorized", "pay_auth1", iAuth.rzpOrderId, iAuth.amount, "authorized");
  // (A payment.captured webhook is itself the provider's signed proof of capture — the route trusts its
  // HMAC and does not re-fetch — so a "captured" event for an uncaptured payment is not a real scenario.)
  record("L1 an AUTHORIZED-but-not-captured payment (the browser callback is refused; a payment.authorized webhook is ignored) creates NO order and stamps NO commission",
    fAuth.status !== 200 && wAuthEvt.status === 200 && wAuthEvt.body.ignored === "payment.authorized" &&
      (await ordersForRzp(iAuth.rzpOrderId)).length === 0 && !(await getOrder(onlineOrderIdFor("pay_auth1"))),
    J({ fAuth: fAuth.status, wAuthEvt: [wAuthEvt.status, wAuthEvt.body] }));

  const iFail = await createIntent("buyer_l2");
  rzpPayments.set("pay_fail1", { id: "pay_fail1", order_id: iFail.rzpOrderId, amount: iFail.amount, currency: "INR", status: "failed" });
  const fFail = await finalizeWeb("buyer_l2", iFail.rzpOrderId, "pay_fail1");
  const wFail = await webhook("payment.failed", "pay_fail1", iFail.rzpOrderId, iFail.amount, "failed");
  record("L2 a FAILED payment creates no order and no commission stamp",
    fFail.status !== 200 && (await ordersForRzp(iFail.rzpOrderId)).length === 0, J({ fFail: fFail.status, wFail: wFail.status }));

  const iOk = await createIntent("buyer_l3");
  // FIXTURE: checkout began a week earlier, and the intent carries a legacy 5% rate — neither may decide the stamp.
  const checkoutStarted = new Date(Date.now() - 7 * DAY);
  await db.collection("paymentIntents").doc(iOk.rzpOrderId).update({ createdAt: Timestamp.fromDate(checkoutStarted), commissionRate: 0.05 });
  rzpPayments.set("pay_ok1", { id: "pay_ok1", order_id: iOk.rzpOrderId, amount: iOk.amount, currency: "INR", status: "captured" });
  const before = Date.now();
  const fOk = await finalizeWeb("buyer_l3", iOk.rzpOrderId, "pay_ok1");
  const after = Date.now();
  const okDocs = await ordersForRzp(iOk.rzpOrderId);
  const ok = okDocs[0]?.data() as Loose;
  const tOk = ok?.commissionTerms;
  const placedMs = tOk ? new Date(tOk.placedAt).getTime() : NaN;
  record("L3 a CAPTURED payment finalized by the server: ONE order, stamped with event \"online-payment-captured\" at the server's finalization instant (== order createdAt, inside the finalize call, NOT the checkout start a week earlier), rate = the policy at that instant; the intent's legacy 5% is ignored",
    fOk.status === 200 && okDocs.length === 1 && tOk?.stampEvent === "online-payment-captured" &&
      ok.createdAt?.toDate?.().toISOString() === tOk.placedAt && placedMs >= before - 2000 && placedMs <= after + 2000 &&
      placedMs > checkoutStarted.getTime() + DAY && tOk.rate === cp.commissionTermsAt(new Date(tOk.placedAt)).rate && ok.commissionStatus === "pending",
    J({ status: fOk.status, n: okDocs.length, tOk, window: [before, after] }));

  const w1 = await webhook("payment.captured", "pay_ok1", iOk.rzpOrderId, iOk.amount, "captured");
  const w2 = await webhook("payment.captured", "pay_ok1", iOk.rzpOrderId, iOk.amount, "captured");
  const fAgain = await finalizeWeb("buyer_l3", iOk.rzpOrderId, "pay_ok1");
  const dupDocs = await ordersForRzp(iOk.rzpOrderId);
  record("L4 a DUPLICATE webhook (twice) and a repeated browser callback after finalization: still ONE order and the commission stamp is byte-for-byte unchanged (the rate cannot change after stamping)",
    dupDocs.length === 1 && J((dupDocs[0].data() as Loose).commissionTerms) === J(tOk) && [w1.status, w2.status].every((s) => s === 200),
    J({ w: [w1.status, w2.status], fAgain: fAgain.status, n: dupDocs.length }));

  const iHook = await createIntent("buyer_l4");
  rzpPayments.set("pay_hook1", { id: "pay_hook1", order_id: iHook.rzpOrderId, amount: iHook.amount, currency: "INR", status: "captured" });
  const wHook = await webhook("payment.captured", "pay_hook1", iHook.rzpOrderId, iHook.amount, "captured");
  const hookDoc = (await ordersForRzp(iHook.rzpOrderId))[0]?.data() as Loose;
  record("L5 the browser never returned (closed tab): the webhook alone finalizes the captured payment and stamps it the same way (event online-payment-captured, placedAt == createdAt)",
    wHook.status === 200 && hookDoc?.commissionTerms?.stampEvent === "online-payment-captured" &&
      hookDoc.createdAt?.toDate?.().toISOString() === hookDoc.commissionTerms.placedAt, J({ wHook: wHook.status, terms: hookDoc?.commissionTerms }));

  // =================== H product-level eligibility ===================
  const D0 = new Date("2026-12-09T10:00:00Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  const oH = await webCod("buyer_h", [{ id: "a1", qty: 1 }, { id: "b1", qty: 1 }]);
  await confirm(oH);
  await deliver(oH, D0);
  const la1 = await lineOf(oH, "a1");
  const lb1 = await lineOf(oH, "b1");
  setNow(iso(D0.getTime() + 3 * DAY));
  const hA3 = await payable(VA);
  const hB3 = await payable(VB);
  setNow(iso(D0.getTime() + 7 * DAY));
  const hAEnd = await payable(VA);
  setNow(iso(D0.getTime() + 7 * DAY + 1));
  const hAAfter = await payable(VA);
  const hBAfter = await payable(VB);
  const holdA = (hA3.holds as Loose[]).find((h) => h.orderId === oH);
  record("H1 7-DAY WINDOW per product: 3 days after delivery both sellers' amounts are held (reason payout-window, eligible after delivery + 7 d), payable Rs 0; AT exactly +7 d still held; 1 ms later eligible — the earnings are unchanged throughout, only their eligibility moves",
    hA3.payable === 0 && hA3.heldPayoutWindow > 0 && hA3.heldPayoutWindow === hA3.adjustedEarnings && hB3.payable === 0 && hB3.heldPayoutWindow > 0 &&
      holdA?.holdEndsAt === iso(D0.getTime() + 7 * DAY) && holdA?.bucket === "payout-window" &&
      hAEnd.payable === 0 && hAAfter.payable === hAAfter.adjustedEarnings && hAAfter.heldTotal === 0 && hAAfter.adjustedEarnings === hA3.adjustedEarnings &&
      hBAfter.payable === hBAfter.adjustedEarnings && hBAfter.payable > 0,
    J({ A3: [hA3.adjustedEarnings, hA3.heldPayoutWindow, hA3.payable], AEnd: hAEnd.payable, AAfter: [hAAfter.payable, hAAfter.heldTotal], holdA }));

  setNow(iso(D0.getTime() + 10 * DAY));
  const sellerTry = await holdAction({ action: "hold", orderId: oH, vendorId: VA, lineIndex: la1, reason: "dispute", note: "seller tries to hold" }, tok(VA));
  const wrongVendor = await holdAction({ action: "hold", orderId: oH, vendorId: VA, lineIndex: lb1, reason: "dispute", note: "line of the other seller" });
  const noNote = await holdAction({ action: "hold", orderId: oH, vendorId: VA, lineIndex: la1, reason: "dispute", note: "x" });
  const placed = await holdAction({ action: "hold", orderId: oH, vendorId: VA, lineIndex: la1, reason: "dispute", note: "Customer disputes the shirt's size; checking photos" });
  const placedTwice = await holdAction({ action: "hold", orderId: oH, vendorId: VA, lineIndex: la1, reason: "dispute", note: "second hold attempt" });
  const hAHeld = await payable(VA);
  const hBHeld = await payable(VB);
  const notesA1 = await notesFor(VA);
  const notesB1 = await notesFor(VB);
  record("H2 an admin DISPUTE hold on seller A's product only: seller 403; another seller's line 404; a note under 5 chars 400; placed 200; a second hold 409. A's amount for that product is held (open issue) and payable Rs 0; seller B on the SAME order is unaffected (payable unchanged); A is notified about A's product only, B gets nothing; audit logged",
    sellerTry.status === 403 && wrongVendor.status === 404 && noNote.status === 400 && placed.status === 200 && placedTwice.status === 409 &&
      hAHeld.heldForIssues === hAAfter.adjustedEarnings && hAHeld.payable === 0 && hBHeld.payable === hBAfter.payable && hBHeld.heldTotal === 0 &&
      notesA1.some((x) => x.title === "Payout on hold for one product" && String(x.message).includes("Shirt") && !String(x.message).includes("Bag")) &&
      notesB1.filter((x) => x.type === "payout").length === 0 && (await auditsFor("payout_hold")).length === 1,
    J({ st: [sellerTry.status, wrongVendor.status, noNote.status, placed.status, placedTwice.status], A: [hAHeld.heldForIssues, hAHeld.payable], B: hBHeld.payable, notesA: notesA1.map((x) => x.title), notesB: notesB1.map((x) => x.title) }));

  const released = await holdAction({ action: "release", orderId: oH, vendorId: VA, lineIndex: la1, note: "Photos checked: size as listed; dispute closed" });
  const releasedTwice = await holdAction({ action: "release", orderId: oH, vendorId: VA, lineIndex: la1, note: "release again" });
  const hARel = await payable(VA);
  const soA = await sellerOrder(oH, VA);
  const holdRec = Object.values(soA?.payoutHolds || {})[0] as Loose;
  record("H3 RELEASE: 200 (a second release 409); A's amount is eligible again; the hold record is KEPT (reason, note, placedBy) with releasedAt / releasedBy / releaseNote; A is told the hold was released; audit logged",
    released.status === 200 && releasedTwice.status === 409 && hARel.payable === hAAfter.adjustedEarnings && hARel.heldTotal === 0 &&
      holdRec?.reason === "dispute" && !!holdRec?.placedBy && !!holdRec?.releasedAt && holdRec?.releaseNote?.startsWith("Photos") &&
      (await notesFor(VA)).some((x) => x.title === "Payout hold released") && (await auditsFor("payout_release")).length === 1,
    J({ st: [released.status, releasedTwice.status], payable: hARel.payable, holdRec: holdRec && Object.keys(holdRec).sort() }));

  // missing delivery time
  const oN = await webCod("buyer_n", "a2");
  await confirm(oN);
  await db.collection("orders").doc(oN).update({ status: "Delivered", paymentStatus: "Paid" }); // FIXTURE: Delivered with NO trusted delivery time
  setNow("2026-12-30T10:00:00+05:30");
  const nA0 = await payable(VA);
  const holdN = (nA0.holds as Loose[]).find((h) => h.orderId === oN);
  const la2 = await lineOf(oN, "a2");
  const cFuture = await holdAction({ action: "confirm-delivery", orderId: oN, vendorId: VA, lineIndex: la2, deliveredAt: "2027-01-05T10:00:00+05:30", note: "courier proof" });
  const cBare = await holdAction({ action: "confirm-delivery", orderId: oN, vendorId: VA, lineIndex: la2, deliveredAt: "2026-12-12", note: "courier proof" });
  const cEarly = await holdAction({ action: "confirm-delivery", orderId: oN, vendorId: VA, lineIndex: la2, deliveredAt: "2026-01-01T10:00:00+05:30", note: "courier proof" });
  const cOk = await holdAction({ action: "confirm-delivery", orderId: oN, vendorId: VA, lineIndex: la2, deliveredAt: "2026-12-12T15:00:00+05:30", note: "Courier POD 12 Dec signed by buyer" });
  const cTwice = await holdAction({ action: "confirm-delivery", orderId: oN, vendorId: VA, lineIndex: la2, deliveredAt: "2026-12-13T15:00:00+05:30", note: "second confirmation" });
  const nA1 = await payable(VA);
  setNow("2026-12-15T10:00:00+05:30");
  const nAEarly = await payable(VA);
  record("H4 MISSING delivery time: the product is held for ADMIN REVIEW (never guessed from another field); confirm-delivery refuses a future time, a bare date and a time before the order (400); a confirmed time (with a note) is accepted once (a second is 409) and the product then follows its own 7-day window from THAT time",
    holdN?.bucket === "delivery-review" && nA0.heldDeliveryReview > 0 && cFuture.status === 400 && cBare.status === 400 && cEarly.status === 400 &&
      cOk.status === 200 && cTwice.status === 409 && nA1.heldDeliveryReview === 0 && nA1.payable === nA1.adjustedEarnings &&
      ((nAEarly.holds as Loose[]).find((h) => h.orderId === oN)?.bucket === "payout-window") && (await auditsFor("payout_confirm_delivery")).filter((a) => a.details?.orderId === oN).length === 1,
    J({ holdN, st: [cFuture.status, cBare.status, cEarly.status, cOk.status, cTwice.status], after: [nA1.heldDeliveryReview, nA1.payable], early: nAEarly.heldPayoutWindow }));

  // =================== D payout dates ===================
  setNow("2026-12-08T12:00:00+05:30");
  const dOff = await recordPayout(VB, 1, "pc_payout_off_day1");
  const dOffW = await settleWithdrawal("w_off_day_test");
  setNow("2026-12-31T12:00:00+05:30");
  const d31 = await recordPayout(VB, 1, "pc_payout_31st_01");
  setNow("2027-02-28T12:00:00+05:30");
  const pBFeb = await payable(VB);
  setNow("2026-12-20T12:00:00+05:30");
  const pBpay = await payable(VB);
  const dOn = await recordPayout(VB, Math.floor(pBpay.payable), "pc_payout_on_day1");
  const pBpaid = await payable(VB);
  record("D1 payouts only on the 10th / 20th / 30th (IST): marking a payout or a withdrawal Paid on 8 Dec or 31 Dec is refused (409 NOT_A_PAYOUT_DATE, next date named); on 20 Dec the payout is recorded and the seller's payable drops to Rs 0",
    dOff.status === 409 && dOff.body.code === "NOT_A_PAYOUT_DATE" && dOff.body.nextPayoutDate === "2026-12-10" &&
      dOffW.status === 409 && dOffW.body.code === "NOT_A_PAYOUT_DATE" && d31.status === 409 && d31.body.nextPayoutDate === "2027-01-10" &&
      pBFeb.nextPayoutDate === "2027-02-28" && dOn.status === 200 && pBpay.payable > 0 && pBpaid.payable === 0,
    J({ off: [dOff.status, dOff.body.code, dOff.body.nextPayoutDate], offW: [dOffW.status, dOffW.body.code], d31: [d31.status, d31.body.nextPayoutDate], on: [dOn.status, J(dOn.body).slice(0, 120)], pay: [pBpay.payable, pBpaid.payable] }));

  // =================== T support complaint -> product payout hold ===================
  setNow(null);
  // Own sellers / products, so this section cannot change the other sections' figures.
  const VT1 = "vendor_t1";
  const VT2 = "vendor_t2";
  for (const v of [VT1, VT2]) await db.collection("vendors").add({ uid: v, status: "Approved", kycStatus: "Approved", businessName: v });
  await db.collection("products").doc("ta").set({ ...single("Shirt"), vendorId: VT1, vendorName: VT1, sellingPrice: 999 });
  await db.collection("products").doc("tb").set({ ...single("Bag"), vendorId: VT2, vendorName: VT2, sellingPrice: 800 });
  const oT = await webCod("buyer_t", [{ id: "ta", qty: 1 }, { id: "tb", qty: 1 }]);
  await confirm(oT);
  await deliver(oT, new Date(Date.now() - 30 * DAY));
  const ta1 = await lineOf(oT, "ta");
  const tb1 = await lineOf(oT, "tb");
  const fileTicket = async (uid: string, body: Record<string, unknown>) => out(await ticketRoute(post("http://x/api/support/tickets", body, tok(uid))));
  const soTA0 = await sellerOrder(oT, VT1);
  const soTB0 = await sellerOrder(oT, VT2);
  const pTB0 = await payable(VT2);
  const ticketsBefore = (await db.collection("tickets").get()).size;
  const foreign = await fileTicket("buyer_other", { subject: "Not my order", category: "Product Issue", message: "x", orderId: oT, lineIndex: ta1 });
  const badLine = await fileTicket("buyer_t", { subject: "Bad line", category: "Product Issue", message: "x", orderId: oT, lineIndex: 99 });
  const ticketsAfterBad = (await db.collection("tickets").get()).size;
  const t1 = await fileTicket("buyer_t", { subject: "Shirt arrived torn", category: "Product Issue", message: "The shirt has a tear on the sleeve", orderId: oT, lineIndex: ta1 });
  const ticket1 = (await db.collection("tickets").doc(String(t1.body.id)).get()).data() as Loose;
  const soTA1 = await sellerOrder(oT, VT1);
  const soTB1 = await sellerOrder(oT, VT2);
  const pTA1 = await payable(VT1);
  const pTB1 = await payable(VT2);
  const heldT = (pTA1.holds as Loose[]).filter((h) => h.orderId === oT);
  const holdAudit = (await auditsFor("payout_hold")).filter((a) => a.details?.orderId === oT);
  const notesTB = (await notesFor(VT2)).filter((x) => x.type === "payout" && String(x.message).includes(oT));
  record("T1 a customer's complaint ticket naming ONE product of their own order (Product Issue, seller 1's shirt): the ticket stores the order line, and ONLY that product's payout is held (customer-complaint, by the system actor, audited); seller 2's product on the SAME order is untouched (no hold, payable unchanged, no notice). Another customer naming this order, or a line that does not exist, is refused (404) and writes no ticket",
    foreign.status === 404 && badLine.status === 404 && ticketsAfterBad === ticketsBefore &&
      t1.status === 200 && ticket1?.orderRef?.orderId === oT && ticket1?.orderRef?.vendorId === VT1 && ticket1?.payoutHold?.status === "placed" &&
      !soTA0?.payoutHolds && soTA1?.payoutHolds?.[ticket1.orderRef.itemKey]?.reason === "customer-complaint" &&
      soTA1?.payoutHolds?.[ticket1.orderRef.itemKey]?.placedBy === "system:support-ticket" &&
      heldT.length === 1 && heldT[0].lineIndex === ta1 && heldT[0].reasons.includes("admin-hold") &&
      J(soTB1?.payoutHolds || null) === J(soTB0?.payoutHolds || null) && pTB1.payable === pTB0.payable && notesTB.length === 0 &&
      holdAudit.length === 1 && holdAudit[0].actorUid === "system:support-ticket",
    J({ st: [foreign.status, badLine.status, t1.status], ticket: ticket1?.payoutHold, heldT, B: [pTB0.payable, pTB1.payable] }));
  const t2 = await fileTicket("buyer_t", { subject: "Still waiting on the shirt", category: "Order Issue", message: "Any update?", orderId: oT, lineIndex: ta1 });
  const t3 = await fileTicket("buyer_t", { subject: "Charged twice?", category: "Payment Issue", message: "My card shows two charges", orderId: oT, lineIndex: tb1 });
  const t4 = await fileTicket("buyer_t", { subject: "General question", category: "Other", message: "How do returns work?" });
  const tk = async (id: unknown) => (await db.collection("tickets").doc(String(id)).get()).data() as Loose;
  const [k2, k3, k4] = [await tk(t2.body.id), await tk(t3.body.id), await tk(t4.body.id)];
  const soTB2 = await sellerOrder(oT, VT2);
  const ordersList = await out(await ticketOrdersRoute(new Request("http://x/api/support/tickets", { headers: { authorization: `Bearer ${tok("buyer_t")}` } })));
  record("T2 a second complaint on the same product leaves the one hold as it is (already-held); a PAYMENT issue naming seller 2's product does NOT hold it (not a product complaint); a ticket naming no product holds nothing; the form's order list shows only the customer's own orders",
    t2.status === 200 && k2?.payoutHold?.status === "already-held" && t3.status === 200 && k3?.payoutHold?.status === "not-a-complaint" &&
      !soTB2?.payoutHolds && t4.status === 200 && !k4?.orderRef && !k4?.payoutHold &&
      ordersList.status === 200 && (ordersList.body.orders as Loose[]).length >= 1 &&
      (ordersList.body.orders as Loose[]).every((o) => String(o.orderId).startsWith("buyer_t_")),
    J({ k2: k2?.payoutHold?.status, k3: k3?.payoutHold?.status, k4: !!k4?.payoutHold, orders: (ordersList.body.orders || []).map((o: Loose) => o.orderId) }));
  const relT = await holdAction({ action: "release", orderId: oT, vendorId: VT1, lineIndex: ta1, note: "Replacement shirt accepted by the customer; ticket resolved" });
  const pTA2 = await payable(VT1);
  record("T3 the admin releases the complaint hold through the same workflow once resolved -> the product is payable again",
    relT.status === 200 && !(pTA2.holds as Loose[]).some((h) => h.orderId === oT), J({ st: relT.status }));
  // T4: the Customer App and the website share this API. A retried / double-tapped
  // submission (same clientRequestId) is ONE ticket and ONE hold.
  // FIXTURE: T1–T3 used this customer's 5-per-10-minute ticket allowance; reset it.
  await db.recursiveDelete(db.collection("rateLimits"));
  const appBody = { subject: "Bag strap broken", category: "Product Issue", message: "Strap snapped on first use", orderId: oT, lineIndex: tb1, clientRequestId: "app-req-000123", channel: "app" };
  const badId = await fileTicket("buyer_t", { ...appBody, clientRequestId: "x" });
  const ticketsT4a = (await db.collection("tickets").get()).size;
  const a1 = await fileTicket("buyer_t", appBody);
  const a2 = await fileTicket("buyer_t", appBody);
  const ticketsT4b = (await db.collection("tickets").get()).size;
  const a3 = await fileTicket("buyer_t", { ...appBody, clientRequestId: "app-req-000124", subject: "Bag strap broken (again)" });
  const ka1 = await tk(a1.body.id);
  const ka3 = await tk(a3.body.id);
  const bHoldAudit = (await auditsFor("payout_hold")).filter((a) => a.details?.orderId === oT && a.details?.vendorId === VT2);
  const soTB4 = await sellerOrder(oT, VT2);
  record("T4 ONE ticket system for website and Customer App: an app submission (Bearer token, channel app) is verified and holds only seller 2's bag; the SAME submission sent twice returns the same ticket (duplicate) and places ONE hold; a new complaint on that bag is already-held; a malformed clientRequestId is refused",
    badId.status === 400 && ticketsT4a === ticketsT4b - 1 && a1.status === 200 && a2.status === 200 && a2.body.duplicate === true && a2.body.id === a1.body.id &&
      ka1?.channel === "app" && ka1?.orderRef?.vendorId === VT2 && ka1?.payoutHold?.status === "placed" && a3.status === 200 && ka3?.payoutHold?.status === "already-held" &&
      bHoldAudit.length === 1 && Object.keys(soTB4?.payoutHolds || {}).length === 1,
    J({ st: [badId.status, a1.status, a2.status, a3.status], ids: [a1.body.id, a2.body.id], dup: a2.body.duplicate, holds: bHoldAudit.length, k: [ka1?.payoutHold?.status, ka3?.payoutHold?.status], n: [ticketsT4a, ticketsT4b] }));

  // =================== N never negative + internal recovery ===================
  const irB = await refundPendingReturn(oH, VB, "buyer_h", "b1", 800, 1);
  const tB = await toRefunded(irB);
  const pBAfterRefund = await payable(VB);
  const snap1 = await snapshotSellerRecoveries(db, payoutNow());
  const recB = (await db.collection(SELLER_RECOVERY_COLLECTION).doc(VB).get()).data() as Loose;
  const hist1 = (await db.collection(SELLER_RECOVERY_COLLECTION).doc(VB).collection("history").get()).size;
  const snap2 = await snapshotSellerRecoveries(db, payoutNow());
  const hist2 = (await db.collection(SELLER_RECOVERY_COLLECTION).doc(VB).collection("history").get()).size;
  const payoutDocs = (await db.collection("vendor_payouts").where("vendorId", "==", VB).get()).docs.map((d) => d.data().amount);
  record("N1 refund AFTER the payout: payable stays Rs 0 (never negative). The shortfall is split: recoveryOutstanding = the money ALREADY PAID that earnings no longer cover (Rs 778, all of it), negativeEarningsCarried = earnings below zero (the Rs 22 delivery share on the refunded order); together = paid - earnings. Recorded in the INTERNAL sellerPayoutRecoveries record (status open, one history entry); a repeat snapshot changes nothing; no negative payout / debit document is created",
    tB.status === 200 && pBAfterRefund.payable === 0 && pBAfterRefund.available === 0 &&
      pBAfterRefund.recoveryOutstanding === pBAfterRefund.committed && pBAfterRefund.negativeEarningsCarried === Math.max(0, -pBAfterRefund.adjustedEarnings) &&
      Math.round((pBAfterRefund.recoveryOutstanding + pBAfterRefund.negativeEarningsCarried) * 100) / 100 === Math.round((pBAfterRefund.committed - pBAfterRefund.adjustedEarnings) * 100) / 100 &&
      recB?.status === "open" && recB?.recoveryOutstanding === pBAfterRefund.recoveryOutstanding && recB?.negativeEarningsCarried === pBAfterRefund.negativeEarningsCarried && hist1 === 1 && hist2 === 1 &&
      payoutDocs.every((a: number) => a > 0),
    J({ t: tB.status, B: [pBAfterRefund.payable, pBAfterRefund.recoveryOutstanding, pBAfterRefund.negativeEarningsCarried, pBAfterRefund.committed, pBAfterRefund.adjustedEarnings], recB, snap1, snap2, payoutDocs }));
  const sellerPayableApi = pBAfterRefund; // the seller API returns this same breakdown (lib/vendorPayableServer)
  void sellerPayableApi;

  // =================== P provider refund reversal ===================
  setNow(null);
  const { id: oP } = await settled5("buyer_p", "s1");
  const irP = await refundPendingReturn(oP, VS, "buyer_p", "s1", 999, 1);
  const tP = await toRefunded(irP);
  const revP = await reversalsOf(oP);
  const refundKey = String(revP[0]?.refundKey || "");
  // Every item-return refund today is credited as REWARD POINTS (app/api/item-request/transition),
  // never paid through Razorpay — so there is no provider event that could reverse it.
  const pPoints = await providerReversal({ orderId: oP, refundKey, providerReference: "rrev_1", recoveredAmount: 999, deductions: { delivery: 49 }, note: "Bank reversed the refund" });
  const rrAfterPoints = (await db.collection(REFUND_REVERSAL_COLLECTION).get()).size;
  record("P0 a refund that was credited as REWARD POINTS cannot be 'provider-reversed': 409 REFUND_NOT_PROVIDER_PAID, nothing recorded, no compensation, the seller's figures unchanged",
    tP.status === 200 && revP.length === 1 && revP[0].amount === 50 && /^ir_/.test(refundKey) &&
      pPoints.status === 409 && pPoints.body.code === "REFUND_NOT_PROVIDER_PAID" && rrAfterPoints === 0 && (await compensationsOf(oP)).length === 0,
    J({ st: [tP.status, pPoints.status, pPoints.body.code], rr: rrAfterPoints }));

  // FIXTURE (future path, not reachable today): mark THIS refund as paid through the provider,
  // as a provider-paid item refund would record it, to exercise the reversal accounting.
  await db.collection("itemRequests").doc(irP).update({ "refund.method": "razorpay" });
  const earn0 = await payable(VS);
  const pSeller = await providerReversal({ orderId: oP, refundKey, providerReference: "rrev_1", recoveredAmount: 999, deductions: { delivery: 49 }, note: "seller tries" }, tok(VS));
  const pTooMuch = await providerReversal({ orderId: oP, refundKey, providerReference: "rrev_big", recoveredAmount: 5000, note: "more than refunded" });
  const pUnknown = await providerReversal({ orderId: oP, refundKey: "ir_does_not_exist", providerReference: "rrev_x", recoveredAmount: 10, note: "unknown refund" });
  const ledger0 = await ledgerCount();
  const revBefore = J((await reversalsOf(oP)).map((r) => ({ ...r, createdAt: String(r.createdAt?.toMillis?.()) })));
  const p1 = await providerReversal({ orderId: oP, refundKey, providerReference: "rrev_1", recoveredAmount: 999, deductions: { delivery: 49 }, note: "Bank reversed the refund; courier fee kept" });
  const p1dup = await providerReversal({ orderId: oP, refundKey, providerReference: "rrev_1", recoveredAmount: 999, deductions: { delivery: 49 }, note: "duplicate" });
  const ledger1 = await ledgerCount();
  const compsP = await compensationsOf(oP);
  const soP = await sellerOrder(oP, VS);
  const earn1 = await payable(VS);
  const revAfter = J((await reversalsOf(oP)).map((r) => ({ ...r, createdAt: String(r.createdAt?.toMillis?.()) })));
  record(`P1 a PROVIDER reversal of a provider-paid refund (Rs 999 recovered, Rs 49 delivery cost kept by YOMICO -> Rs 950 net): seller 403; more than refunded and an unknown refund refused; recorded once (same reference 409). The seller's EARNINGS are restored by Rs 950 (refundRestoredValue) and ONE compensating entry re-charges commission on that Rs 950 only (Rs ${compsP[0]?.amount} of the Rs 50 reversed) and re-records GST TCS on that Rs 950 only (Rs ${compsP[0]?.tcs?.amount}) — earnings +950 - ${compsP[0]?.amount} - ${compsP[0]?.tcs?.amount}; the ORIGINAL reversal entry is byte-for-byte unchanged`,
    pSeller.status === 403 && pTooMuch.status >= 400 && pUnknown.status >= 400 && p1.status === 200 && p1dup.status === 409 &&
      compsP.length === 1 && compsP[0].trigger === "provider-refund-reversed" && compsP[0].amount === 48 && compsP[0].valueRestored === 950 &&
      compsP[0].compensatesLedgerId === revP[0].id && ledger1 === ledger0 + 1 && revAfter === revBefore &&
      soP?.commissionReversedTotal === 50 && soP?.commissionCompensatedTotal === 48 && soP?.refundRestoredValue === 950 &&
      // GST TCS (seller-charges policy): the reversal gave back the unit's TCS; the compensation
      // re-records it on the Rs 950 restored only (scaled from the reversal), never more.
      revP[0].tcs?.amount > 0 && compsP[0].tcs?.amount === Math.round(revP[0].tcs.amount * 950 / 999 * 100) / 100 &&
      soP?.tcsCompensatedTotal === compsP[0].tcs.amount &&
      Math.round((earn1.adjustedEarnings - earn0.adjustedEarnings) * 100) / 100 === Math.round((950 - 48 - compsP[0].tcs.amount) * 100) / 100,
    J({ st: [pSeller.status, pTooMuch.status, pUnknown.status, p1.status, p1dup.status], comps: compsP.map((c) => [c.amount, c.valueRestored, c.tcs?.amount]), revTcs: revP[0].tcs, so: [soP?.commissionReversedTotal, soP?.commissionCompensatedTotal, soP?.refundRestoredValue], earn: [earn0.adjustedEarnings, earn1.adjustedEarnings] }));
  const p2 = await providerReversal({ orderId: oP, refundKey, providerReference: "rrev_2", recoveredAmount: 999, note: "the same reversal entered again under another reference" });
  const p3 = await providerReversal({ orderId: oP, refundKey, providerReference: "rrev_3", recoveredAmount: 1, note: "one rupee more than the refund in total" });
  const compsP2 = await compensationsOf(oP);
  const soP2 = await sellerOrder(oP, VS);
  record("P2 NO DUPLICATE compensation: the same reversal entered again under a different provider reference, or any amount that would take the recorded recoveries above the Rs 999 refund, is refused (409); still ONE compensation (Rs 48), Rs 950 restored — never more than was reversed",
    p2.status === 409 && p3.status === 409 && compsP2.length === 1 && soP2?.refundRestoredValue === 950 &&
      (await db.collection(REFUND_REVERSAL_COLLECTION).where("orderId", "==", oP).get()).size === 1,
    J({ st: [p2.status, p3.status], comps: compsP2.map((c) => c.amount), restored: soP2?.refundRestoredValue }));

  // =================== R reconciliation correction ===================
  const { id: oR } = await settled5("buyer_r", [{ id: "a1", qty: 1 }, { id: "b1", qty: 1 }]);
  const retR = `ret_${oR}`;
  await db.collection("returns").doc(retR).set({ orderId: oR, userId: "buyer_r", userEmail: "buyer_r@example.com", status: "Approved", refundAmount: 800, createdAt: Timestamp.now() });
  await out(await legacyReturnStatusRoute(post(`http://x/api/admin/returns/${retR}/status`, { status: "Refunded" }, ADMIN), { params: Promise.resolve({ id: retR }) }));
  await reverseOrderCommission(db, oR, { trigger: "admin-reconcile", actorUid: "admin_c" });
  const caseR = (await casesOf(oR))[0];
  const lineB = (caseR.lines as Loose[]).find((l) => l.vendorId === VB);
  const lineA = (caseR.lines as Loose[]).find((l) => l.vendorId === VA);
  const dec1 = await decideCase(caseR.id, { action: "resolve", note: "Bag returned per courier receipt", allocations: [{ vendorId: VB, lineIndex: lineB.lineIndex, qty: 1, refundedValue: 800 }] });
  const revR1 = await reversalsOf(oR);
  const corrNoNote = await decideCase(caseR.id, { action: "correct", decision: "dismiss", note: "" });
  const corrSeller = await decideCase(caseR.id, { action: "correct", decision: "dismiss", note: "seller attempt" }, tok(VB));
  const corr1 = await decideCase(caseR.id, { action: "correct", decision: "resolve", note: "Correction: it was the SHIRT that came back, not the bag (re-checked receipt)",
    allocations: [{ vendorId: VA, lineIndex: lineA.lineIndex, qty: 1, refundedValue: 800 }] });
  const revR2 = await reversalsOf(oR);
  const compR = await compensationsOf(oR);
  const caseR2 = (await casesOf(oR))[0];
  const auditR1 = (await db.collection("audit_logs").doc(`commissionCase_${caseR.id}_r1`).get()).data();
  const soRB = await sellerOrder(oR, VB);
  const soRA = await sellerOrder(oR, VA);
  record("R1 an INCORRECT decision corrected: the correction needs an admin (seller 403) and a note (400); the original decision is KEPT (resolution unchanged, the correction appended as revision 1, its own audit entry); seller B's wrong Rs 40 reversal is offset by a COMPENSATING entry (reconciliation-corrected) — never deleted; seller A gets the reversal under the new attribution",
    dec1.status === 200 && revR1.length === 1 && revR1[0].vendorId === VB && revR1[0].amount === 40 &&
      corrNoNote.status === 400 && corrSeller.status === 403 && corr1.status === 200 &&
      revR2.length === 2 && revR2.some((r) => r.vendorId === VA && r.amount === 40 && /~r1$/.test(String(r.refundKey))) && revR2.some((r) => r.id === revR1[0].id) &&
      compR.length === 1 && compR[0].vendorId === VB && compR[0].amount === 40 && compR[0].trigger === "reconciliation-corrected" && compR[0].compensatesLedgerId === revR1[0].id &&
      caseR2.resolution?.note === "Bag returned per courier receipt" && (caseR2.corrections || []).length === 1 && caseR2.corrections[0].revision === 1 && !!auditR1 &&
      soRB?.commissionReversedTotal === 40 && soRB?.commissionCompensatedTotal === 40 && soRA?.commissionReversedTotal === 40,
    J({ st: [dec1.status, corrNoNote.status, corrSeller.status, corr1.status], rev: revR2.map((r) => [r.vendorId, r.amount, r.refundKey]), comp: compR.map((c) => [c.vendorId, c.amount, c.trigger]), corrections: (caseR2.corrections || []).length }));

  // =================== F fixed ₹49 courier charges (seller-borne) ===================
  setNow(null);
  const VL1 = "vendor_l1";
  const VL2 = "vendor_l2";
  for (const v of [VL1, VL2]) await db.collection("vendors").add({ uid: v, status: "Approved", kycStatus: "Approved", businessName: v });
  await db.collection("products").doc("la").set({ ...single("Kurta"), vendorId: VL1, vendorName: VL1, sellingPrice: 999 });
  await db.collection("products").doc("lc").set({ ...single("Dupatta"), vendorId: VL1, vendorName: VL1, sellingPrice: 300 });
  await db.collection("products").doc("lb").set({ ...single("Wallet"), vendorId: VL2, vendorName: VL2, sellingPrice: 120 });
  // Seller 1: two products (one of them two units) in ONE package; seller 2: its own shipment.
  // The order is below the free-delivery threshold for nobody's benefit: the charge applies either way.
  const oL = await webCod("buyer_l", [{ id: "la", qty: 1 }, { id: "lc", qty: 2 }, { id: "lb", qty: 1 }]);
  await confirm(oL);
  await deliver(oL, new Date(Date.now() - 30 * DAY));
  const ordL = await getOrder(oL);
  const soF1 = await sellerOrder(oL, VL1);
  const soF2 = await sellerOrder(oL, VL2);
  const pF1 = await payable(VL1);
  const pF2 = await payable(VL2);
  record("F1 FORWARD ₹49 per seller shipment: the order is stamped with the seller-charges policy at acceptance; seller 1's two products (3 units) in one package cost ONE ₹49, seller 2's separate shipment its own ₹49 — on the shipment records and in each seller's payable",
    ordL.sellerChargesPolicy?.version === "seller-charges-v1" && ordL.sellerChargesPolicy?.courierChargePerShipment === 49 &&
      soF1?.sellerDeliveryCharge === 49 && soF2?.sellerDeliveryCharge === 49 && pF1.sellerDeliveryCharges === 49 && pF2.sellerDeliveryCharges === 49,
    J({ stamp: ordL.sellerChargesPolicy, so: [soF1?.sellerDeliveryCharge, soF2?.sellerDeliveryCharge], pay: [pF1.sellerDeliveryCharges, pF2.sellerDeliveryCharges] }));

  const retL = await requestDoc(oL, "la", { type: "return", status: "REQUESTED" });
  const logOf = async (v: string) => (await payable(v)).returnLogisticsCharges;
  const rRequested = await logOf(VL1);
  const legs: number[] = [];
  for (const st of ["PICKED_UP", "RECEIVED_BY_YOMICO", "SELLER_INSPECTION"]) { await db.collection("itemRequests").doc(retL).update({ status: st }); legs.push(await logOf(VL1)); }
  const rOther = await logOf(VL2);
  record("F2 RETURN PICKUP ₹49 on seller 1's returned product: ₹0 while only requested, exactly ₹49 once picked up — later stages never add a second ₹49; seller 2 is not charged",
    rRequested === 0 && J(legs) === J([49, 49, 49]) && rOther === 0, J({ rRequested, legs, rOther }));

  const repL = await requestDoc(oL, "lb", { type: "replace", status: "APPROVED" });
  const rep: number[] = [await logOf(VL2)];
  for (const st of ["SELLER_PREPARING", "READY_FOR_DELIVERY", "HANDED_OVER_TO_COURIER", "DELIVERED"]) { await db.collection("itemRequests").doc(repL).update({ status: st }); rep.push(await logOf(VL2)); }
  // The server-recorded collection of the OLD product (itemRequests are server-write only).
  await db.collection("itemRequests").doc(repL).update({ pickup: { pickedUpAt: Timestamp.now() } });
  const repCollected = await logOf(VL2);
  await db.collection("itemRequests").doc(repL).update({ status: "DELIVERED", updatedAt: Timestamp.now() }); // a repeated status write
  const repRepeat = await logOf(VL2);
  const rep1 = await logOf(VL1);
  record("F3 REPLACEMENT on seller 2's product — delivery and pickup are SEPARATE events: delivery ₹49 once handed to the courier; the replacement being DELIVERED is NOT proof the old item was collected (still ₹49); the second ₹49 only once the collection is recorded -> ₹98 per complete cycle; a repeated status update adds nothing; seller 1 unchanged (still only its ₹49 return pickup)",
    J(rep) === J([0, 0, 0, 49, 49]) && repCollected === 98 && repRepeat === 98 && rep1 === 49, J({ rep, repCollected, repRepeat, rep1 }));

  const oRto1 = await webCod("buyer_l", [{ id: "la", qty: 1 }, { id: "lc", qty: 1 }]);
  await confirm(oRto1);
  const logi = async (body: Record<string, unknown>, token = ADMIN) => out(await logisticsRoute(post("http://x/api/admin/seller-logistics-charges", body, token)));
  const entries = async (orderId: string) => (await db.collection(SELLER_LOGISTICS_COLLECTION).where("orderId", "==", orderId).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Loose));
  const before1 = await logOf(VL1);
  const fwdBefore = (await payable(VL1)).sellerDeliveryCharges; // seller 1's forward ₹49 from its earlier delivered order
  const rtoNoRef = await logi({ action: "record", leg: "rto", orderId: oRto1, vendorId: VL1, courierReference: "", note: "Customer refused delivery" });
  const rtoSeller = await logi({ action: "record", leg: "rto", orderId: oRto1, vendorId: VL1, courierReference: "AWB-RTO-1", note: "Customer refused delivery" }, tok(VL1));
  const rtoDelivered = await logi({ action: "record", leg: "rto", orderId: oL, vendorId: VL2, courierReference: "AWB-RTO-0", note: "Should be refused: delivered" });
  const rtoWrongSeller = await logi({ action: "record", leg: "rto", orderId: oRto1, vendorId: VL2, courierReference: "AWB-RTO-0", note: "Seller 2 has nothing on this order" });
  const legacyManual = await logi({ action: "record", leg: "return-leg", requestId: retL, amount: 85.5, courierReference: "AWB-RET-001", note: "Old manual invoice entry" });
  const rto1 = await logi({ action: "record", leg: "rto", orderId: oRto1, vendorId: VL1, amount: 500, courierReference: "AWB-RTO-1", note: "Customer refused delivery" });
  const rto1b = await logi({ action: "record", leg: "rto", orderId: oRto1, vendorId: VL1, courierReference: "AWB-RTO-1b", note: "Second failed-attempt invoice" });
  const entR = await entries(oRto1);
  const after1 = await logOf(VL1);
  const fwdAfter = (await payable(VL1)).sellerDeliveryCharges;
  const soR = await sellerOrder(oRto1, VL1);
  const audR = (await auditsFor("seller_logistics_charge")).filter((x) => x.details?.orderId === oRto1);
  const notesR = (await notesFor(VL1)).filter((x) => String(x.message).includes(oRto1));
  record("F4 RTO (admin-recorded, FIXED): ₹49 IN TOTAL for the undelivered shipment — it replaces the forward ₹49, never adds a second ₹49 (no ₹98) — to seller 1 only (a typed amount is ignored); the payable charges no separate forward for it; needs a courier reference (400) and an admin (403); refused for a delivered shipment (409) or a seller with no lines (404); recorded ONCE per shipment (a second invoice 409); the old manual actual-amount entry for a return leg is no longer accepted (400); audited, seller notified",
    rtoNoRef.status === 400 && rtoSeller.status === 403 && rtoDelivered.status === 409 && rtoWrongSeller.status === 404 && legacyManual.status === 400 &&
      rto1.status === 200 && rto1.body.amount === 49 && rto1b.status === 409 && entR.length === 1 && entR[0].amount === 49 && entR[0].components?.rtoShipment === 49 && entR[0].components?.replacesForwardCharge === true &&
      soR?.logisticsChargesTotal === 49 && soR?.rtoForwardCharged === true && Math.round((after1 - before1) * 100) === 4900 && fwdAfter === fwdBefore && audR.length === 1 && notesR.length === 1,
    J({ st: [rtoNoRef.status, rtoSeller.status, rtoDelivered.status, rtoWrongSeller.status, legacyManual.status, rto1.status, rto1b.status], amt: rto1.body.amount, ent: entR.map((e) => [e.amount, e.components]), log: [before1, after1], fwd: [fwdBefore, fwdAfter] }));

  const voidNoNote = await logi({ action: "void", chargeId: entR[0].id, note: "" });
  const void1 = await logi({ action: "void", chargeId: entR[0].id, note: "Recorded against the wrong order; courier confirmed delivery" });
  const void2 = await logi({ action: "void", chargeId: entR[0].id, note: "Again" });
  const entR2 = await entries(oRto1);
  const soR2 = await sellerOrder(oRto1, VL1);
  const orig = entR2.find((e) => e.id === entR[0].id);
  record("F5 a wrongly recorded RTO is VOIDED by a separate adjustment (−₹49, with a note) — the original entry is unchanged — and the seller's charge returns to what it was; a second void is refused",
    voidNoNote.status === 400 && void1.status === 200 && void2.status === 409 && entR2.length === 2 && orig?.amount === 49 &&
      entR2.some((e) => e.kind === "adjustment" && e.amount === -49 && e.voids === entR[0].id) && soR2?.logisticsChargesTotal === 0 && soR2?.rtoForwardCharged === false &&
      (await logOf(VL1)) === before1,
    J({ st: [voidNoNote.status, void1.status, void2.status], ent: entR2.map((e) => [e.kind, e.amount]), tot: soR2?.logisticsChargesTotal }));

  // =================== G 5% GST-inclusive commission + 0.5% TCS at settlement ===================
  const VG = "vendor_g";
  await db.collection("vendors").add({ uid: VG, status: "Approved", kycStatus: "Approved", businessName: VG,
    taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" }, taxVerificationStatus: "VERIFIED" });
  await db.collection("products").doc("ga").set({ ...single("Lamp"), vendorId: VG, vendorName: VG, sellingPrice: 1180 });
  const oG = await webCod("buyer_g", [{ id: "ga", qty: 2 }]);
  await confirm(oG);
  await stamp5(oG);
  await deliver(oG, new Date(Date.now() - 40 * DAY));
  const pG0 = await payable(VG);
  const setG = await settleOrderCommission(db, oG, new Date());
  const ledG = (await db.collection(LEDGER).where("orderId", "==", oG).get()).docs.map((d) => d.data() as Loose);
  const cG = ledG.find((l) => l.kind === "commission");
  const soG = await sellerOrder(oG, VG);
  const pG1 = await payable(VG);
  record("G1 SETTLEMENT of a 5% order (₹2360 = 2 × ₹1180 incl. 18% GST): commission ₹118 is charged as-is — INCLUSIVE of GST, split ₹100 taxable + ₹18 GST for YOMICO's records, nothing added on top; GST TCS 0.5% of the BASIC amount ₹2000 = ₹10.00, recorded on the same immutable entry and on the seller record; the seller's earnings fall by exactly ₹118 + ₹10 (TCS kept separate from commission)",
    setG.settled === true && cG?.amount === 118 && cG?.gstOnCommission?.taxableValue === 100 && cG?.gstOnCommission?.gst === 18 && cG?.gstOnCommission?.inclusive === true &&
      cG?.tcs?.status === "recorded" && cG?.tcs?.basicAmount === 2000 && cG?.tcs?.amount === 10 && soG?.tcsSettlement?.amount === 10 &&
      pG1.commission === 118 && pG1.tcs === 10 && Math.round((pG0.adjustedEarnings - pG1.adjustedEarnings) * 100) === 12800,
    J({ settled: setG.settled, c: cG && [cG.amount, cG.gstOnCommission, cG.tcs], so: soG?.tcsSettlement?.amount, pay: [pG0.adjustedEarnings, pG1.adjustedEarnings, pG1.commission, pG1.tcs] }));
  const irG = await refundPendingReturn(oG, VG, "buyer_g", "ga", 1180, 1);
  await toRefunded(irG);
  await reverseOrderCommission(db, oG, { trigger: "admin-reconcile", actorUid: "admin_c" });
  const again = await reverseOrderCommission(db, oG, { trigger: "admin-reconcile", actorUid: "admin_c" });
  const ledG2 = (await db.collection(LEDGER).where("orderId", "==", oG).get()).docs.map((d) => d.data() as Loose);
  const revG = ledG2.filter((l) => l.kind === "reversal");
  const soG2 = await sellerOrder(oG, VG);
  const pG2 = await payable(VG);
  const cG2 = ledG2.find((l) => l.kind === "commission");
  record("G2 a REFUND of one unit after settlement: ONE reversal gives back ₹59 commission (split ₹50 + ₹9 GST) and ₹5.00 TCS on that unit's ₹1000 basic amount; a repeat run reverses nothing more; the settlement entry is unchanged; net TCS ₹5",
    revG.length === 1 && revG[0].amount === 59 && revG[0].gstOnCommission?.taxableValue === 50 && revG[0].gstOnCommission?.gst === 9 &&
      revG[0].tcs?.amount === 5 && revG[0].tcs?.basicAmount === 1000 && again.reversed === false &&
      J(cG2) === J(cG) && soG2?.tcsReversedTotal === 5 && pG2.tcs === 5 && pG2.commission === 59,
    J({ rev: revG.map((r) => [r.amount, r.gstOnCommission, r.tcs]), again: again.reason, so: soG2?.tcsReversedTotal, pay: [pG2.commission, pG2.tcs] }));
} catch (error) {
  console.error(error);
  record("harness completed without an exception", false, String((error as Error)?.stack || error));
} finally {
  setNow(null);
}
try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (outbound.length) console.log("blocked outbound:", outbound);
process.exit(failed || outbound.length ? 1 : 0);
