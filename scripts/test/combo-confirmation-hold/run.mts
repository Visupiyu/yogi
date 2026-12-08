/*
 * LOCAL-ONLY emulator harness — PR #23 R3: orders REFUSED at admin
 * confirmation for a Combo reason, and their safe resolution.
 *
 * Through the REAL routes — mobile online (create-payment-order + the
 * finalize a verified CAPTURED payment triggers), web COD, the Razorpay
 * webhook, confirm-order, cancel-order, admin refund, and the new
 * GET /api/admin/orders/confirmation-holds and
 * POST /api/admin/orders/[id]/confirmation-hold — with the `razorpay`
 * package aliased to the local fake (an in-process ledger). Proves:
 *
 *   H1  authorized / failed payment events never create an order
 *   H2  a captured, PAID Combo order refused at confirmation: 409, nothing
 *       written; never marked confirmed or paid by the refusal
 *   H3  a duplicate payment.captured webhook for it: no second order, nothing
 *       about the order changes
 *   H4  the read-only list finds exactly the blocked orders (paid online,
 *       COD, deleted Combo), with the SAME code / products as confirm-order,
 *       derived payment state and next action; a valid Combo and a single
 *       product are not listed; listing writes nothing
 *   H5  auth: signed-out 401, non-admin 403 on both endpoints
 *   H6  opening a hold: only for a blocked order (409 otherwise); writes only
 *       the hold + one audit entry; the order, payment, stock, seller
 *       records and payable are untouched
 *   H7  a repeated / retried action (same actionId) is recorded once
 *   H8  two admins at once: both notes kept, nothing lost or doubled
 *   H9  close is refused while money is captured / owed / in flight, and for
 *       COD until the customer is recorded as told
 *   H10 gateway unavailable: the refund fails safe (Failed, never Refunded),
 *       the hold stays open with "retry-refund"
 *   H11 timeout after Razorpay accepted, then retry: exactly ONE refund,
 *       Refunded; a further refund request does nothing
 *   H12 customer told + close; two concurrent closes: exactly one wins;
 *       closed hold refuses further actions
 *   H13 COD: cancel (no refund owed, never "Paid"), customer told, close
 *   H14 fixed Combo: confirm now succeeds, hold says resolved and closes
 *   H15 across all hold actions: no earnings / payout / seller-order change,
 *       no order field written by the hold endpoints, no false Paid
 *
 * Firestore EMULATOR only (demo-* project); no network. The purchase gate is
 * opened inside this process only; both switches end OFF.
 *
 * Run:  npm test -- combo-confirmation-hold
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
process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_local_harness";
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
const { POST: mobilePlaceOrder } = await import("../../../app/api/mobile/place-order/route.ts");
const { POST: mobileCreatePaymentOrder } = await import("../../../app/api/mobile/create-payment-order/route.ts");
const { finalizeMobileOnlineOrder } = await import("../../../lib/mobileOnlineOrder.ts");
const { POST: confirmRoute } = await import("../../../app/api/confirm-order/route.ts");
const { POST: cancelRoute } = await import("../../../app/api/cancel-order/route.ts");
const { POST: refundRoute } = await import("../../../app/api/admin/orders/[id]/refund/route.ts");
const { POST: webhookRoute } = await import("../../../app/api/razorpay/webhook/route.ts");
const { GET: listRoute } = await import("../../../app/api/admin/orders/confirmation-holds/route.ts");
const { POST: holdRoute } = await import("../../../app/api/admin/orders/[id]/confirmation-hold/route.ts");
const { loadVendorPayableBreakdown } = await import("../../../lib/vendorPayableServer.ts");
const ct = await import("../../../lib/products/comboTax.ts");
const ch = await import("../../../lib/orders/confirmationHold.ts");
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
const HOLDS = ch.CONFIRMATION_HOLDS_COLLECTION;
const MONEY = ["sellerOrders", "vendor_payouts", "withdrawals", "rewardTransactions", ct.ORDER_TAX_PRIVATE_COLLECTION, "counters"];
const COLLECTIONS = ["orders", "products", TAX, HOLDS, "audit_logs", "paymentIntents", "cart", "coupons", "couponRedemptions", "rateLimits",
  "settings", "users", "notifications", "deliveryJobs", "unmatchedPayments", "vendors", "vendors_public", "adminLogs", "orderEmails",
  ct.ORDER_COMBO_ITEMS_PRIVATE_COLLECTION, ...MONEY];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }
async function dump(names: string[], skip: string[] = []): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const name of names) {
    if (skip.includes(name)) continue;
    const snap = await db.collection(name).get();
    out[name] = snap.docs.map((d) => [d.id, d.updateTime.toMillis(), d.data()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }
  return J(out);
}
/** Everything except the rate-limit counters (every authenticated route bumps one). */
const ALL_BUT_RATE = () => dump(COLLECTIONS, ["rateLimits"]);
/** Everything a hold action may NOT touch (all but the hold, audit_logs, rate limits). */
const NON_HOLD = () => dump(COLLECTIONS, ["rateLimits", HOLDS, "audit_logs"]);

// ---- in-process fake Razorpay ledger ----
type FakeRefund = { id: string; amount: number; status: string; payment_id: string; notes: Record<string, string> };
const payments = new Map<string, { id: string; order_id: string; status: string; amount: number; amount_refunded: number; currency: string }>();
const refunds: FakeRefund[] = [];
let gatewayDown = false;
const down = () => { throw new Error("connect ETIMEDOUT"); };
function installRazorpayFake() {
  control.reset();
  control.paymentsFetch = async (id: string) => {
    if (gatewayDown) down();
    const p = payments.get(id);
    if (!p) throw { statusCode: 400, error: { code: "BAD_REQUEST_ERROR", description: "The id provided does not exist" } };
    return { ...p };
  };
  control.paymentsFetchMultipleRefund = async (paymentId: string) => {
    if (gatewayDown) down();
    return { items: refunds.filter((r) => r.payment_id === paymentId).map((r) => ({ ...r })) };
  };
  control.paymentsFetchRefund = async (_p: string, refundId: string) => {
    if (gatewayDown) down();
    const r = refunds.find((x) => x.id === refundId);
    if (!r) throw { statusCode: 400, error: { code: "BAD_REQUEST_ERROR", description: "refund not found" } };
    return { ...r };
  };
  control.paymentsRefund = okRefund;
}
async function okRefund(paymentId: string, params: Loose) {
  if (gatewayDown) down();
  const p = payments.get(paymentId)!;
  if (p.amount - p.amount_refunded < params.amount) {
    throw { statusCode: 400, error: { code: "BAD_REQUEST_ERROR", description: "The refund amount provided is greater than amount captured" } };
  }
  const r: FakeRefund = { id: `rfnd_${crypto.randomBytes(6).toString("hex")}`, amount: params.amount, status: "processed", payment_id: paymentId, notes: params.notes };
  refunds.push(r);
  p.amount_refunded += params.amount;
  return { ...r };
}

const VENDOR = "vendor_r3";
const ID1 = "i_00000000000000e1";
const ID2 = "i_00000000000000e2";
const T0 = Timestamp.fromMillis(1_700_000_000_000);
const LIVE = { active: true, approved: true, approvalStatus: "approved", archived: false, vendorId: VENDOR, vendorName: "R3 Traders", sales: 0 };
const STORED_ITEMS = [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }];
const combo = (title: string, extra: Record<string, unknown> = {}) => ({
  ...LIVE, title, name: title, sellingPrice: 999, mrp: 1499, stock: 30, thumbnail: "https://x/c.jpg", listingType: "set", setContents: STORED_ITEMS, ...extra,
});
const single = (title: string) => ({ ...LIVE, title, name: title, sellingPrice: 799, mrp: 999, stock: 30, thumbnail: "https://x/s.jpg", gstRate: 18, hsn: "9405" });
const taxDoc = (rate: number, hsn = "6204"): Loose => ({
  vendorId: VENDOR, combo: { hsn, gstRate: rate },
  items: {
    [ID1]: { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
    [ID2]: { hsn: "6203", gstRate: 12, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
  },
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T0 },
  updatedAt: T0,
});

const tok = (uid: string, email = `${uid}@example.com`) => `test:${uid}:${email}:true`;
const ADMIN_A = tok("admin_a", ADMIN_EMAIL);
const ADMIN_B = tok("admin_b", ADMIN_EMAIL);
const CUSTOMER = tok("buyer_x");
const post = (url: string, body: unknown, token: string | null) => new Request(url, {
  method: "POST",
  headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
  body: JSON.stringify(body),
});
const out = async (res: Response) => ({ status: res.status, body: (await res.json().catch(() => ({}))) as Loose });
const BODY = { customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road" };
let n = 0;
const key = () => `r3key${++n}x${Date.now()}`;
async function setCart(uid: string, lines: Record<string, unknown>[]) {
  for (const d of (await db.collection("cart").where("userId", "==", uid).get()).docs) await d.ref.delete();
  for (const l of lines) await db.collection("cart").add({ userId: uid, savedForLater: false, quantity: 1, name: "x", price: 1, ...l });
}
let payN = 0;
/** Mobile online: intent through the real route, then the finalize a verified CAPTURED payment triggers. */
async function mobilePaid(uid: string, lines: Record<string, unknown>[]) {
  await setCart(uid, lines);
  control.calls.ordersCreate = 0;
  const r = await out(await mobileCreatePaymentOrder(post("http://x/api/mobile/create-payment-order", { ...BODY, deliverySlot: "" }, tok(uid))));
  const rzpOrderId = r.body.razorpayOrderId as string;
  const intent = (await db.collection("paymentIntents").doc(rzpOrderId).get()).data() as Loose;
  const paymentId = `pay_R3${String(++payN).padStart(4, "0")}`;
  payments.set(paymentId, { id: paymentId, order_id: rzpOrderId, status: "captured", amount: intent.expectedAmountPaise, amount_refunded: 0, currency: "INR" });
  const fin = await finalizeMobileOnlineOrder({ razorpayPaymentId: paymentId, razorpayOrderId: rzpOrderId, intent, capturedAmountPaise: intent.expectedAmountPaise, source: "mobile-app" }) as Loose;
  return { orderId: fin.orderId as string, paymentId, rzpOrderId, amountPaise: intent.expectedAmountPaise as number };
}
async function webCod(uid: string, items: unknown[]) {
  const idempotencyKey = key();
  const r = await out(await webPlaceOrder(post("http://x/api/place-order", { ...BODY, paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey, items }, tok(uid))));
  return { ...r, orderId: `${uid}_${idempotencyKey}` };
}
async function mobileCod(uid: string, lines: Record<string, unknown>[]) {
  await setCart(uid, lines);
  const idempotencyKey = key();
  const r = await out(await mobilePlaceOrder(post("http://x/api/mobile/place-order", { ...BODY, deliverySlot: "", idempotencyKey }, tok(uid))));
  return { ...r, orderId: `${uid}_${idempotencyKey}` };
}
const confirm = async (orderId: string) => out(await confirmRoute(post("http://x/api/confirm-order", { orderId }, ADMIN_A)));
const cancel = async (orderId: string) => out(await cancelRoute(post("http://x/api/cancel-order", { orderId }, ADMIN_A)));
const refund = async (orderId: string, body: unknown = {}) =>
  out(await refundRoute(post(`http://x/api/admin/orders/${orderId}/refund`, body, ADMIN_A), { params: Promise.resolve({ id: orderId }) }));
const list = async (token: string | null = ADMIN_A) =>
  out(await listRoute(new Request("http://x/api/admin/orders/confirmation-holds", { headers: token ? { authorization: `Bearer ${token}` } : {} })));
let act = 0;
const newId = () => `act_${(++act).toString().padStart(6, "0")}_${Date.now().toString(36)}`;
const hold = async (orderId: string, body: Record<string, unknown>, token: string | null = ADMIN_A) =>
  out(await holdRoute(post(`http://x/api/admin/orders/${orderId}/confirmation-hold`, { actionId: newId(), ...body }, token), { params: Promise.resolve({ id: orderId }) }));
async function webhook(payload: unknown) {
  const raw = JSON.stringify(payload);
  const sig = crypto.createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET!).update(raw).digest("hex");
  return out(await webhookRoute(new Request("http://x/api/razorpay/webhook", { method: "POST", headers: { "x-razorpay-signature": sig }, body: raw })));
}
const getOrder = async (id: string) => (await db.collection("orders").doc(id).get()).data() as Loose;
const getHold = async (id: string) => { const s = await db.collection(HOLDS).doc(id).get(); return s.exists ? (s.data() as Loose) : null; };
const auditCount = async (orderId: string) => (await db.collection("audit_logs").where("targetId", "==", orderId).get()).docs
  .filter((d) => d.id.startsWith("orderHold_")).length;
const rowOf = (l: Loose, id: string) => (l.body.holds || []).find((r: Loose) => r.orderId === id);
const payable = async () => J(await loadVendorPayableBreakdown(db, VENDOR));
const stock = async (id: string) => Number(((await db.collection("products").doc(id).get()).data() as Loose)?.stock);

try {
  await clearAll();
  installRazorpayFake();
  await db.collection("settings").doc("global").set({
    commissionEnabled: false, commissionRate: 0, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  await db.collection("vendors").add({ uid: VENDOR, status: "Approved", kycStatus: "Approved", businessName: "R3 Traders",
    taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" }, taxVerificationStatus: "VERIFIED" });
  const put = (id: string, d: Record<string, unknown>, tax?: unknown) => Promise.all([
    db.collection("products").doc(id).set(d), tax === undefined ? null : db.collection(TAX).doc(id).set(tax as Loose),
  ]);
  await put("c_nohsn", combo("No Record Combo"));                       // no private record, no legacy rate -> unresolved
  await put("c_cod", combo("COD Blocked Combo"));                       // same, for the COD path
  await put("c_gone", combo("Soon Deleted Combo"), taxDoc(12));         // deleted after ordering -> missing
  await put("c_ok", combo("Valid Combo"), taxDoc(12));                  // never blocked
  await put("s_lamp", single("Brass Lamp"));
  process.env[GATE] = "true";

  // ---- H1 authorized / failed events never become orders ----
  await setCart("buyer_auth", [{ productId: "c_ok", quantity: 1 }]);
  const ia = await out(await mobileCreatePaymentOrder(post("http://x/api/mobile/create-payment-order", { ...BODY, deliverySlot: "" }, tok("buyer_auth"))));
  const ordersBeforeH1 = (await db.collection("orders").get()).size;
  const wAuth = await webhook({ event: "payment.authorized", payload: { payment: { entity: { id: "pay_AUTHONLY", order_id: ia.body.razorpayOrderId, amount: 100, status: "authorized" } } } });
  const wFail = await webhook({ event: "payment.failed", payload: { payment: { entity: { id: "pay_FAILED", order_id: ia.body.razorpayOrderId, amount: 100, status: "failed" } } } });
  record("H1 an AUTHORIZED (uncaptured) or FAILED payment event is acknowledged and creates NO order — only a captured payment can ever reach confirmation",
    wAuth.status === 200 && wAuth.body.ignored === "payment.authorized" && wFail.body.ignored === "payment.failed" &&
      (await db.collection("orders").get()).size === ordersBeforeH1, J([wAuth, wFail]));

  // ---- H2 captured, paid, refused ----
  const paid = await mobilePaid("buyer_paid", [{ productId: "c_nohsn", quantity: 1 }]);
  const op = await getOrder(paid.orderId);
  const stockAfterOrder = await stock("c_nohsn");
  const b2 = await ALL_BUT_RATE();
  const c2 = await confirm(paid.orderId);
  record("H2 a captured, PAID mobile Combo order refused at confirmation: 409 COMBO_TAX_UNRESOLVED; NOTHING written (no hold, no audit, no status / payment change)",
    op?.paymentStatus === "Paid" && op?.status === "Pending" && c2.status === 409 && c2.body.code === "COMBO_TAX_UNRESOLVED" &&
      (await ALL_BUT_RATE()) === b2, `${c2.status} ${J(c2.body)}`);

  // ---- H3 duplicate captured webhook ----
  const b3 = await ALL_BUT_RATE();
  const ordersBeforeH3 = (await db.collection("orders").get()).size;
  const w3 = await webhook({ event: "payment.captured", payload: { payment: { entity: { id: paid.paymentId, order_id: paid.rzpOrderId, amount: paid.amountPaise, status: "captured" } } } });
  const o3 = await getOrder(paid.orderId);
  record("H3 a DUPLICATE payment.captured webhook for the refused order: 200, no second order, the order's status / payment / items unchanged",
    w3.status === 200 && (await db.collection("orders").get()).size === ordersBeforeH3 &&
      J({ s: o3.status, p: o3.paymentStatus, i: o3.items, t: o3.finalTotal }) === J({ s: op.status, p: op.paymentStatus, i: op.items, t: op.finalTotal }),
    `${w3.status} ${J(w3.body)} same=${(await ALL_BUT_RATE()) === b3}`);

  // ---- other blocked + non-blocked orders ----
  const cod = await webCod("buyer_cod", [{ id: "c_cod", qty: 1 }]);
  const gone = await mobileCod("buyer_gone", [{ productId: "c_gone", quantity: 1 }]);
  await db.collection("products").doc("c_gone").delete();
  const okOrder = await webCod("buyer_ok", [{ id: "c_ok", qty: 1 }]);
  const singleOrder = await webCod("buyer_single", [{ id: "s_lamp", qty: 1 }]);

  // ---- H4 list parity ----
  const b4 = await ALL_BUT_RATE();
  const l4 = await list();
  const parity: Loose[] = [];
  for (const id of [paid.orderId, cod.orderId, gone.orderId]) {
    const before = await ALL_BUT_RATE();
    const c = await confirm(id);
    const row = rowOf(l4, id);
    parity.push({ id: id.slice(0, 14), confirm: c.status, code: c.body.code, listed: row?.blocked?.code, same: J(c.body.productIds) === J(row?.blocked?.productIds), nothing: (await ALL_BUT_RATE()) === before });
  }
  const rp = rowOf(l4, paid.orderId), rc = rowOf(l4, cod.orderId), rg = rowOf(l4, gone.orderId);
  record("H4 the read-only list finds EXACTLY the blocked orders with the SAME code and products the real confirm-order refuses with (paid online -> TAX_UNRESOLVED, COD -> TAX_UNRESOLVED, deleted Combo -> PRODUCT_MISSING); valid-Combo and single-product orders not listed; listing writes nothing",
    l4.status === 200 && l4.body.holds.length === 3 && !rowOf(l4, okOrder.orderId) && !rowOf(l4, singleOrder.orderId) &&
      parity.every((p) => p.confirm === 409 && p.code === p.listed && p.same && p.nothing) &&
      rg.blocked.code === "COMBO_PRODUCT_MISSING" && (await ALL_BUT_RATE()) === b4 && okOrder.status === 200 && singleOrder.status === 200,
    J(parity));
  record("H4b derived payment state and next step: paid online -> \"captured\" / fix-or-cancel-paid (never says paid->confirm); COD -> \"cod-unpaid\" / fix-or-cancel-cod; no customer name / phone / address / payment id in the list",
    rp.paymentState === "captured" && rp.nextAction.code === "fix-or-cancel-paid" && rp.canClose === false &&
      rc.paymentState === "cod-unpaid" && rc.nextAction.code === "fix-or-cancel-cod" &&
      !/Test Buyer|9898989898|Test Road|pay_R3/.test(J(l4.body).replace(paid.orderId, "")),
    J({ rp: [rp.paymentState, rp.nextAction.code], rc: [rc.paymentState, rc.nextAction.code] }));

  // ---- H5 auth ----
  const a5 = [await list(null), await list(CUSTOMER), await hold(paid.orderId, { action: "note", note: "x" }, null), await hold(paid.orderId, { action: "note", note: "x" }, CUSTOMER)];
  record("H5 signed-out 401 and non-admin 403 on both the list and the action endpoint; nothing recorded",
    J(a5.map((a) => a.status)) === J([401, 403, 401, 403]) && (await getHold(paid.orderId)) === null, J(a5.map((a) => a.status)));

  // ---- H6 opening ----
  const payable0 = await payable();
  const nonHold6 = await NON_HOLD();
  const h6 = await hold(paid.orderId, { action: "note", note: "Seller asked to add the Combo's GST record." });
  const notBlocked = await hold(okOrder.orderId, { action: "note", note: "x" });
  const notBlockedSingle = await hold(singleOrder.orderId, { action: "note", note: "x" });
  const g6 = await getHold(paid.orderId);
  record("H6 a hold opens only for a blocked order (valid-Combo / single-product order -> 409 NOT_BLOCKED); it writes ONLY the hold + one audit entry — order, payment, stock, seller records and payable untouched",
    h6.status === 200 && g6?.reasonCode === "COMBO_TAX_UNRESOLVED" && g6.closed === false && g6.actions.length === 1 && g6.actions[0].paymentState === "captured" &&
      notBlocked.status === 409 && notBlocked.body.code === "NOT_BLOCKED" && notBlockedSingle.body.code === "NOT_BLOCKED" &&
      (await auditCount(paid.orderId)) === 1 && (await NON_HOLD()) === nonHold6 && (await payable()) === payable0,
    J({ h6, notBlocked: notBlocked.status }));

  // ---- H7 repeated action ----
  const sameId = newId();
  const r7a = await out(await holdRoute(post(`http://x/api/admin/orders/${paid.orderId}/confirmation-hold`, { action: "note", actionId: sameId, note: "retry me" }, ADMIN_A), { params: Promise.resolve({ id: paid.orderId }) }));
  const r7b = await out(await holdRoute(post(`http://x/api/admin/orders/${paid.orderId}/confirmation-hold`, { action: "note", actionId: sameId, note: "retry me" }, ADMIN_A), { params: Promise.resolve({ id: paid.orderId }) }));
  const g7 = await getHold(paid.orderId);
  record("H7 the same action sent twice (a retry / double click, same actionId): recorded ONCE — second reply duplicate:true, one audit entry, one hold entry",
    r7a.status === 200 && r7b.status === 200 && r7b.body.duplicate === true && g7.actions.filter((a: Loose) => a.actionId === sameId).length === 1 &&
      (await auditCount(paid.orderId)) === 2, J([r7a.body, r7b.body]));

  // ---- H8 two admins at once ----
  const nonHold8 = await NON_HOLD();
  const [n8a, n8b] = await Promise.all([
    hold(paid.orderId, { action: "note", note: "Admin A checked Razorpay: captured." }, ADMIN_A),
    hold(paid.orderId, { action: "note", note: "Admin B emailed the seller." }, ADMIN_B),
  ]);
  const g8 = await getHold(paid.orderId);
  record("H8 two admins acting at the same moment: both succeed, both notes kept exactly once (transaction-serialized), order untouched",
    n8a.status === 200 && n8b.status === 200 && g8.actions.length === 4 && (await auditCount(paid.orderId)) === 4 &&
      g8.actions.some((a: Loose) => a.byUid === "admin_b") && (await NON_HOLD()) === nonHold8, J([n8a.status, n8b.status, g8.actions.length]));

  // ---- H9 close refused while money is held ----
  const c9 = await hold(paid.orderId, { action: "close" });
  await hold(cod.orderId, { action: "note", note: "COD order — seller contacted." });
  const c9cod = await hold(cod.orderId, { action: "close" });
  const bad9 = [await hold(paid.orderId, { action: "bogus" }), await hold(paid.orderId, { action: "customer-contacted", channel: "fax" }),
    await hold(paid.orderId, { action: "note", note: "" }), await out(await holdRoute(post(`http://x/api/admin/orders/${paid.orderId}/confirmation-hold`, { action: "note", note: "x", actionId: "../bad" }, ADMIN_A), { params: Promise.resolve({ id: paid.orderId }) }))];
  record("H9 close REFUSED while the order is open and the money captured (409 HOLD_NOT_RESOLVED), and for an open COD order; malformed actions 400",
    c9.status === 409 && c9.body.code === "HOLD_NOT_RESOLVED" && c9cod.status === 409 && bad9.every((b) => b.status === 400) &&
      (await getHold(paid.orderId)).closed === false, J({ c9: c9.body.code, cod: c9cod.body.code, bad: bad9.map((b) => b.status) }));

  // ---- cancel the paid order through the EXISTING route ----
  const k = await cancel(paid.orderId);
  const ok = await getOrder(paid.orderId);
  const l9 = rowOf(await list(), paid.orderId);
  record("H9b admin cancels through the existing cancel-order: Cancelled, paymentStatus stays Paid (never altered), refund recorded Required for the captured amount, Combo stock restored; the list now says refund-required / \"refund\"; close still refused",
    k.status === 200 && ok.status === "Cancelled" && ok.paymentStatus === "Paid" && ok.refundStatus === "Required" &&
      Number(ok.refundAmountDue) === paid.amountPaise / 100 && (await stock("c_nohsn")) === stockAfterOrder + 1 &&
      l9?.paymentState === "refund-required" && l9?.nextAction.code === "refund" && l9?.blocked === null &&
      (await hold(paid.orderId, { action: "close" })).status === 409,
    J({ k: k.status, st: ok.status, rs: ok.refundStatus, due: ok.refundAmountDue, row: l9 && [l9.paymentState, l9.nextAction.code] }));

  // ---- H10 gateway unavailable ----
  gatewayDown = true;
  const r10 = await refund(paid.orderId);
  gatewayDown = false;
  const o10 = await getOrder(paid.orderId);
  const l10 = rowOf(await list(), paid.orderId);
  record("H10 Razorpay UNAVAILABLE during the refund: not reported as refunded (5xx), refundStatus never Refunded, no refund in the ledger; the hold shows the refund as not done and close stays refused",
    r10.status >= 500 && o10.refundStatus !== "Refunded" && refunds.length === 0 &&
      ["refund-failed", "refund-required"].includes(l10?.paymentState) && (await hold(paid.orderId, { action: "close" })).status === 409,
    J({ r10: r10.status, rs: o10.refundStatus, err: o10.refundLastError?.code, row: l10?.paymentState }));

  // ---- H11 timeout after accept, then retry ----
  control.paymentsRefund = async (p: string, params: Loose) => { await okRefund(p, params); throw { statusCode: 504, error: { code: "GATEWAY_ERROR", description: "timeout" } }; };
  const r11 = await refund(paid.orderId);
  control.paymentsRefund = okRefund;
  const calls11 = control.calls.paymentsRefund;
  const r11b = await refund(paid.orderId);
  const o11 = await getOrder(paid.orderId);
  record("H11 refund TIMES OUT after Razorpay accepted it: recovered as Refunded with exactly ONE refund; a further refund request is a no-op (alreadyRefunded, no gateway refund call); paymentStatus still Paid",
    r11.status === 200 && o11.refundStatus === "Refunded" && refunds.filter((r) => r.payment_id === paid.paymentId).length === 1 &&
      r11b.status === 200 && r11b.body.alreadyRefunded === true && control.calls.paymentsRefund === calls11 && o11.paymentStatus === "Paid",
    J({ r11: r11.status, r11b: r11b.body, refunds: refunds.length }));

  // ---- H12 customer told + close, concurrent close ----
  const before12 = await hold(paid.orderId, { action: "close" });
  const t12 = await hold(paid.orderId, { action: "customer-contacted", channel: "email", note: "Refund confirmation sent." });
  const [x1, x2] = await Promise.all([hold(paid.orderId, { action: "close" }, ADMIN_A), hold(paid.orderId, { action: "close" }, ADMIN_B)]);
  const g12 = await getHold(paid.orderId);
  const after12 = await hold(paid.orderId, { action: "note", note: "late" });
  const l12 = await list();
  record("H12 refunded but customer not yet told -> close refused; after \"customer told\" two admins close at once: EXACTLY one 200, the other 409 HOLD_CLOSED; closed hold refuses further actions and leaves the list",
    before12.status === 409 && t12.status === 200 && g12.customerContacted === true && g12.contactChannel === "email" &&
      [x1.status, x2.status].sort().join() === "200,409" && [x1, x2].some((x) => x.body.code === "HOLD_CLOSED") &&
      g12.closed === true && after12.status === 409 && !rowOf(l12, paid.orderId),
    J({ before: before12.status, close: [x1.status, x2.status], after: after12.body.code }));

  // ---- H13 COD ----
  const kc = await cancel(cod.orderId);
  const oc = await getOrder(cod.orderId);
  const lc = rowOf(await list(), cod.orderId);
  const cc1 = await hold(cod.orderId, { action: "close" });
  await hold(cod.orderId, { action: "customer-contacted", channel: "phone" });
  const cc2 = await hold(cod.orderId, { action: "close" });
  record("H13 COD: cancel records NO refund and never sets Paid; hold says \"tell-customer\"; close refused until the customer is recorded as told, then closes",
    kc.status === 200 && oc.status === "Cancelled" && oc.paymentStatus !== "Paid" && !oc.refundStatus && !oc.refundAmountDue &&
      lc?.nextAction.code === "tell-customer" && cc1.status === 409 && cc2.status === 200,
    J({ pay: oc.paymentStatus, rs: oc.refundStatus ?? null, next: lc?.nextAction.code, close: [cc1.status, cc2.status] }));

  // ---- H14 fixed Combo -> confirm ----
  const fixedOrder = await mobileCod("buyer_fix", [{ productId: "c_cod", quantity: 1 }]);
  await hold(fixedOrder.orderId, { action: "note", note: "Waiting for the seller's GST record." });
  await db.collection(TAX).doc("c_cod").set(taxDoc(5, "6204"));
  const l14a = await list();
  const c14 = await confirm(fixedOrder.orderId);
  const l14 = rowOf(await list(), fixedOrder.orderId);
  const close14 = await hold(fixedOrder.orderId, { action: "close" });
  const o14 = await getOrder(fixedOrder.orderId);
  record("H14 once the Combo's tax record is fixed the list shows it as no longer blocked, the NORMAL confirm succeeds (5% / 6204), the hold says resolved-confirmed and closes",
    rowOf(l14a, fixedOrder.orderId)?.blocked === null && c14.status === 200 && o14.status === "Confirmed" && o14.taxSnapshot?.items?.[0]?.gstRate === 5 &&
      l14?.nextAction.code === "resolved-confirmed" && l14?.canClose === true && close14.status === 200,
    J({ c14: c14.status, next: l14?.nextAction.code, close: close14.status }));

  // ---- H15 money invariants ----
  const sellerOrdersForBlocked = (await db.collection("sellerOrders").get()).docs.filter((d) => [paid.orderId, cod.orderId, gone.orderId].includes(d.data().orderId)).length;
  const holdAudits = (await db.collection("audit_logs").get()).docs.filter((d) => d.id.startsWith("orderHold_"));
  record("H15 no blocked order ever got seller orders / earnings; every hold action has an audit entry (actor, action, payment / order state) and none wrote to an order; no order was marked Paid that was not captured",
    sellerOrdersForBlocked === 0 && holdAudits.length > 0 &&
      holdAudits.every((d) => /^order_confirmation_hold_/.test(d.data().action) && d.data().actorUid && d.data().details?.paymentState) &&
      (await getOrder(cod.orderId)).paymentStatus !== "Paid" && (await getOrder(gone.orderId)).paymentStatus !== "Paid",
    J({ sellerOrdersForBlocked, holdAudits: holdAudits.length }));

  record("NET no request left this machine", outbound.length === 0, J(outbound));
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

delete process.env[GATE];
try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
