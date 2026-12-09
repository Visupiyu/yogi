/*
 * LOCAL-ONLY emulator harness — YOMICO commission policy, end to end.
 *
 * Orders are placed through the REAL routes (web COD, mobile online via
 * create-payment-order + the finalize a verified CAPTURED payment triggers),
 * confirmed through the REAL confirm-order, cancelled through the REAL
 * cancel-order; commission is settled by lib/commissionSettlementServer (what
 * the cron route runs) and read back through the REAL payout maths
 * (loadVendorPayableBreakdown) and the cron route's auth.
 *
 * FIXTURE steps (labelled in each check): delivery is recorded by setting
 * status / deliveredAt / paymentStatus directly (the delivery workflow is not
 * driven); item returns are seeded as itemRequests documents (at their
 * REFUND_PENDING stage when the REAL admin refund route then completes them);
 * a "5%" order is one placed through the real route whose commissionTerms are
 * re-stamped as the SHIPPED policy stamps an order placed at 2027-04-01 00:00
 * IST, and an "introductory" one as placed on 2027-01-15 IST — so the checks
 * mean the same thing whatever today's date is. The real stamp (from the
 * clock) is itself checked in C1.
 *
 *   C1  real orders are stamped from their placement instant by the shipped
 *       policy (rate + basis + IST date), pending
 *   C2  confirmed + delivered but inside the return window: no settlement,
 *       no commission deducted from payable
 *   C3  0% introductory sale after the window: ledger entries of Rs 0; payable
 *       unchanged (single-product money exactly as before)
 *   C4  5% sale after the window: ledger Rs 50, mirrored on sellerOrders,
 *       payable reduced by exactly Rs 50
 *   C5  duplicate settlement, concurrent settlement, a repeated delivery
 *       update and a second sweep add nothing
 *   C6  cancelled 5% order: never settled, no ledger
 *   C7  whole Combo returned (5%): ledger Rs 0; open return blocks
 *   C8  historical (unstamped, legacy commissionRate 10) and introductory-
 *       stamped orders settled after the period "ended" keep their rate
 *   C9  ledger == payable commission == sellerOrders mirror, per seller
 *   C10 cron route refuses without CRON_SECRET; with it, runs the sweep
 *   C11 PARTIAL return refunded after settlement through the REAL admin
 *       transition route: one immutable reversal entry; the settlement entry
 *       untouched; payable rises by exactly the reversal
 *   C12 duplicate + concurrent reversal attempts (direct, admin endpoint):
 *       still one entry per return; seller / customer cannot trigger
 *   C13 FULL return completed later: reversed up to, never beyond, the original
 *   C14 the MANUAL admin legacy-return path (no window check): reversed once,
 *       even Refunded -> Approved -> Refunded
 *   C15 seller withdrew before the return: the reversal is a credit, payable
 *       stays a recoverable adjustment, available 0, nothing paid out
 *   C16b a refund whose post-commit reversal never ran: the cron recovers it
 *   C16 ledger net (settled - reversed) == payout commission == mirrors
 *   C17 cron retry: a second run changes nothing
 *
 * APPROVED REFUND / REPLACEMENT POLICY (real admin routes unless marked):
 *   P1 two sellers in one order, only seller A's product refunded
 *   P2 then seller B's product refunded — A's commission unchanged
 *   P3 partial product refund (actual refunded amount)
 *   P4 replacement through every admin stage, no refund — no reversal
 *   P5 replacement rejected, then a return actually refunded — reversal at
 *      the refund only
 *   P6 duplicate + concurrent refund completion / admin / cron retries
 *   P7 legacy multi-seller refund without attribution -> reconciliation case,
 *      nothing reversed; admin resolves it -> reversal for that seller only
 *   P8 a pending case holds back settlement; dismissed -> settles in full
 *   (refund after settlement AND after seller payout: C15)
 *
 * Firestore EMULATOR only (demo-* project); no network; `razorpay` = local fake.
 *
 * Run:  npm test -- commission-policy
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
  "rewardTransactions", "vendor_payouts", "withdrawals", "itemRequests", "returns", LEDGER, CASES];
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

try {
  await clearAll();
  control.reset();
  await db.collection("settings").doc("global").set({
    commissionEnabled: true, commissionRate: 10, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  for (const v of [VS, VC, VH, VW, VA, VB]) {
    await db.collection("vendors").add({ uid: v, status: "Approved", kycStatus: "Approved", businessName: v,
      taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" }, taxVerificationStatus: "VERIFIED" });
  }
  await db.collection("products").doc("s1").set(single("Lamp"));
  await db.collection("products").doc("c1").set(combo("Combo"));
  await db.collection("products").doc("w1").set({ ...single("Mug"), vendorId: VW, vendorName: VW });
  await db.collection("products").doc("a1").set({ ...single("Shirt"), vendorId: VA, vendorName: VA, sellingPrice: 999 });
  await db.collection("products").doc("a2").set({ ...single("Cap"), vendorId: VA, vendorName: VA, sellingPrice: 600 });
  await db.collection("products").doc("b1").set({ ...single("Bag"), vendorId: VB, vendorName: VB, sellingPrice: 800 });
  await db.collection(ct.PRODUCT_TAX_PRIVATE_COLLECTION).doc("c1").set(taxDoc);
  process.env[GATE] = "true";

  // ---- C1 stamps ----
  const oIntro = await webCod("buyer_1", "s1");          // single, 0% introductory
  const oMob = await mobilePaid("buyer_2", "s1");        // single, mobile online
  const o5 = await webCod("buyer_3", "s1");              // single, will be 5%
  const oCancel = await webCod("buyer_4", "s1");         // single, 5%, cancelled
  const oCombo = await webCod("buyer_5", "c1");          // Combo, 5%, returned whole
  const oComboOpen = await webCod("buyer_6", "c1");      // Combo, 5%, open return
  const oRace = await webCod("buyer_7", "s1");           // single, 5%, concurrent settle
  const stamps = await Promise.all([oIntro, oMob, o5].map(getOrder));
  record("C1 orders placed through the real web COD and mobile online routes are stamped from their placement instant by the SHIPPED policy (rate + basis + IST date == commissionTermsAt(placedAt); the legacy 10% admin setting is ignored), introductory end 2027-03-31T18:31Z (1 Apr 12:01 AM IST), the stamping event recorded (COD accepted / online payment captured), commissionStatus \"pending\"",
    stamps.every((o) => {
      const t = o.commissionTerms;
      const expect = t?.placedAt ? { ...cp.commissionTermsAt(new Date(t.placedAt)), stampEvent: t.stampEvent } : null;
      const createdAt = o.createdAt?.toDate?.()?.toISOString?.();
      return o.commissionStatus === "pending" && !!expect && J(t) === J(expect) && createdAt === t.placedAt &&
        (t.stampEvent === "cod-order-accepted" || t.stampEvent === "online-payment-captured") && t.basis !== "introductory-unconfigured" &&
        t.introductoryEndsAt === "2027-03-31T18:31:00.000Z" && Math.abs(new Date(t.placedAt).getTime() - Date.now()) < 10 * 60_000 &&
        (t.rate === 0 || t.rate === 0.05) && o.commissionRate === 0;
    }),
    J(stamps.map((o) => [o.commissionTerms, o.commissionStatus])));
  for (const id of [oIntro, oMob]) await stampIntro(id);

  for (const id of [o5, oCancel, oCombo, oComboOpen, oRace]) await stamp5(id);
  const confirms = [];
  for (const id of [oIntro, oMob, o5, oCombo, oComboOpen, oRace]) confirms.push((await confirm(id)).status);

  // ---- C2 inside the window ----
  const delivered = new Date("2026-08-01T10:00:00Z");
  for (const id of [oIntro, oMob, o5, oCombo, oComboOpen, oRace]) await deliver(id, delivered);
  // FIXTURE: the Combo returns are requested inside the window (before any settlement can run).
  const comboOrder = await getOrder(oCombo);
  const line = comboOrder.items[0];
  await requestDoc(oCombo, "c1", { type: "return", status: "REFUNDED", refund: { amount: refundableForOrderIndex(comboOrder, 0), credited: true } });
  await requestDoc(oComboOpen, "c1", { type: "return", status: "REQUESTED", refund: { amount: Number(line.price), credited: false } });
  const pS0 = await payable(VS);
  const inside = await settleOrderCommission(db, o5, new Date(delivered.getTime() + 3 * DAY));
  const pS1 = await payable(VS);
  record("C2 [delivery by fixture] a 5% order delivered but INSIDE the 7-day return window: not settled (return-window-open), no ledger entry, and payable is unchanged — no commission deducted before the sale qualifies",
    confirms.every((s) => s === 200) && !inside.settled && (inside as Loose).reason === "return-window-open" && (await ledgerCount()) === 0 &&
      J(pS0) === J(pS1) && pS1.commission === 0, J({ confirms, inside, commission: pS1.commission }));

  // ---- C3 0% introductory settled ----
  const afterWindow = new Date(delivered.getTime() + 8 * DAY);
  const sIntro = await settleOrderCommission(db, oIntro, afterWindow);
  const sMob = await settleOrderCommission(db, oMob, afterWindow);
  const pS2 = await payable(VS);
  const lIntro = (await ledgerFor(VS)).filter((l) => [oIntro, oMob].includes(l.orderId));
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const tcsIntro = r2(lIntro.reduce((a, l) => a + (Number(l.tcs?.amount) || 0), 0));
  const lWeb = lIntro.find((l) => l.orderId === oIntro);
  const lMob = lIntro.find((l) => l.orderId === oMob);
  record("C3 0% introductory sales (web COD + mobile online) settled after the window: one ledger entry each, rate 0, amount Rs 0 (GST split Rs 0 + Rs 0), basis introductory (placed 2027-01-15 IST); order marked settled; NO commission is deducted. GST TCS applies whatever the rate: the web sale's Rs 999 incl. 18% -> basic Rs 846.61 -> TCS Rs 4.23. The MOBILE sale has no validated delivery address (the Customer App is not updated in PR #24) and its tax snapshot has no HSN (the known mobile GST/HSN defect), so its TCS is NOT guessed: status pending-review (delivery-state-missing), Rs 0 — never 0.5% of the GST-inclusive price",
    sIntro.settled && sMob.settled && lIntro.length === 2 && lIntro.every((l) => l.rate === 0 && l.amount === 0 && l.basis === "introductory" && l.placedOnIst === "2027-01-15" &&
      l.gstOnCommission?.taxableValue === 0 && l.gstOnCommission?.gst === 0) &&
      lWeb?.tcs?.status === "recorded" && lWeb?.tcs?.basicAmount === 846.61 && lWeb?.tcs?.amount === 4.23 &&
      lMob?.tcs?.status === "pending-review" && lMob?.tcs?.reason === "delivery-state-missing" && lMob?.tcs?.amount === 0 && lMob?.tcs?.basicAmount === null &&
      (await getOrder(oIntro)).commissionStatus === "settled" && pS2.commission === pS1.commission && pS2.tcs === r2(pS1.tcs + tcsIntro) &&
      r2(pS1.payable - pS2.payable) === tcsIntro && tcsIntro === 4.23,
    J({ lIntro: lIntro.map((l) => [l.orderId === oMob ? "mobile" : "web", l.rate, l.amount, l.commissionableValue, l.tcs?.status, l.tcs?.amount]), payable: [pS1.payable, pS2.payable], tcs: tcsIntro }));

  // ---- C4 5% settled ----
  const before4 = await payable(VS);
  const s5 = await settleOrderCommission(db, o5, afterWindow);
  const after4 = await payable(VS);
  const l5 = (await ledgerFor(VS)).find((l) => l.orderId === o5);
  const so5 = await sellerOrder(o5, VS);
  record("C4 a 5% sale settled after the window: ledger rate 0.05 on Rs 999 = Rs 50 (basis standard), GST-INCLUSIVE (Rs 42.37 taxable + Rs 7.63 GST, nothing added on top); the same Rs 50 on the seller's sellerOrders record; payable drops by EXACTLY Rs 50 commission + Rs 4.23 TCS (kept separate) and commission = Rs 50",
    s5.settled && l5?.rate === 0.05 && l5?.amount === 50 && l5?.commissionableValue === 999 && l5?.basis === "standard" &&
      so5?.commissionSettlement?.amount === 50 && so5?.commissionSettlement?.ledgerId === l5?.id &&
      l5?.gstOnCommission?.taxableValue === 42.37 && l5?.gstOnCommission?.gst === 7.63 && l5?.tcs?.amount === 4.23 &&
      r2(before4.payable - after4.payable) === r2(50 + l5.tcs.amount) && after4.commission === 50 && before4.commission === 0,
    J({ l5: l5 && [l5.rate, l5.amount], payable: [before4.payable, after4.payable], commission: after4.commission }));

  const viewBefore = buildSellerOrderSummary({ orderId: oIntro, order: await getOrder(oIntro), record: await sellerOrder(oIntro, VS), vendorUid: VS });
  const view5 = buildSellerOrderSummary({ orderId: o5, order: await getOrder(o5), record: so5, vendorUid: VS });
  record("C4b the seller's own per-order view shows the SETTLED commission (Rs 50, earning Rs 949) on the 5% sale, and Rs 0 on the 0% sale — the same figures as the ledger",
    view5?.sellerShare.commission === 50 && view5?.sellerShare.earning === 949 && viewBefore?.sellerShare.commission === 0 && viewBefore?.sellerShare.earning === 999,
    J({ v5: view5?.sellerShare, v0: viewBefore?.sellerShare }));

  // ---- C5 duplicates ----
  const ledgerBefore5 = await ledgerCount();
  const again = await settleOrderCommission(db, o5, new Date(afterWindow.getTime() + DAY));
  await deliver(o5, new Date(afterWindow.getTime() + DAY));                 // a repeated delivery update (fixture)
  const afterRedeliver = await settleOrderCommission(db, o5, new Date(afterWindow.getTime() + 30 * DAY));
  const race = await Promise.allSettled([settleOrderCommission(db, oRace, afterWindow), settleOrderCommission(db, oRace, afterWindow)]);
  const sweep1 = await settleDueCommissions(db, afterWindow);
  const sweep2 = await settleDueCommissions(db, afterWindow);
  const raceEntries = (await ledgerFor(VS)).filter((l) => l.orderId === oRace);
  const payable5 = await payable(VS);
  record("C5 no duplicate commission: re-settling -> already-settled; a repeated delivery update -> already-settled; two concurrent settlements -> ONE ledger entry; two sweeps add nothing new",
    !again.settled && (again as Loose).reason === "already-settled" && !afterRedeliver.settled && (afterRedeliver as Loose).reason === "already-settled" &&
      raceEntries.length === 1 && raceEntries[0].amount === 50 &&
      race.filter((x) => x.status === "fulfilled" && (x.value as Loose).settled).length === 1 &&
      sweep2.settled === 0 && (await ledgerCount()) === ledgerBefore5 + 1 + sweep1.settled && payable5.commission === 100,
    J({ again, afterRedeliver, race: race.map((x) => x.status === "fulfilled" ? (x.value as Loose).settled ?? (x.value as Loose).reason : "rejected"), sweep1: sweep1.settled, sweep2: sweep2.settled, commission: payable5.commission }));

  // ---- C6 cancellation ----
  const k = await out(await cancelRoute(post("http://x/api/cancel-order", { orderId: oCancel }, ADMIN)));
  const sCancel = await settleOrderCommission(db, oCancel, new Date(afterWindow.getTime() + 60 * DAY));
  await settleDueCommissions(db, new Date(afterWindow.getTime() + 60 * DAY));
  record("C6 a 5% order cancelled through the real cancel-order is never settled (cancelled); no ledger entry, not picked up by the sweep",
    k.status === 200 && !sCancel.settled && (sCancel as Loose).reason === "cancelled" && (await ledgerFor(VS)).every((l) => l.orderId !== oCancel),
    J({ k: k.status, sCancel }));

  // ---- C7 whole Combo return ----
  const sCombo = await settleOrderCommission(db, oCombo, afterWindow);
  const sComboOpen = await settleOrderCommission(db, oComboOpen, afterWindow);
  const lCombo = (await ledgerFor(VC)).find((l) => l.orderId === oCombo);
  const pC = await payable(VC);
  record("C7 [return by fixture] a 5% Combo returned WHOLE (its one line refunded): settled with commissionable value 0 and commission Rs 0; a Combo with an OPEN return is not settled (return-unresolved); the Combo seller is charged nothing",
    // Settled either here or by C5's sweep (returns were already in place): exactly one entry.
    (sCombo.settled || (sCombo as Loose).reason === "already-settled") &&
      (await ledgerFor(VC)).filter((l) => l.orderId === oCombo).length === 1 && lCombo?.rate === 0.05 && lCombo?.commissionableValue === 0 && lCombo?.amount === 0 &&
      !sComboOpen.settled && (sComboOpen as Loose).reason === "return-unresolved" && pC.commission === 0,
    J({ sCombo, lCombo: lCombo && { rate: lCombo.rate, returnDeduction: lCombo.returnDeduction, commissionable: lCombo.commissionableValue, amount: lCombo.amount }, open: sComboOpen, commission: pC.commission }));

  // ---- C8 historical ----
  await db.collection("orders").doc("o_hist").set({ userId: "old_buyer", vendorIds: [VH], status: "Delivered", paymentStatus: "Paid",
    paymentMethod: "COD", deliveredAt: Timestamp.fromDate(new Date("2025-01-01T00:00:00Z")), total: 2000, finalTotal: 2000, commissionRate: 10,
    items: [{ id: "h1", vendorId: VH, price: 2000, qty: 1 }], createdAt: Timestamp.fromDate(new Date("2024-12-25T00:00:00Z")) });
  const pHBefore = await payable(VH);
  const sHist = await settleOrderCommission(db, "o_hist", afterWindow);
  await settleDueCommissions(db, afterWindow);
  const pHAfter = await payable(VH);
  const introStampedLate = cp.readCommissionTerms((await getOrder(oIntro)).commissionTerms);
  const lIntroAgain = (await ledgerFor(VS)).find((l) => l.orderId === oIntro);
  record("C8 a HISTORICAL order (no stamp; legacy commissionRate 10) is never charged (not-stamped) and its seller's payable is unchanged; an order stamped introductory keeps rate 0 in its ledger entry whatever the current policy",
    !sHist.settled && (sHist as Loose).reason === "not-stamped" && J(pHBefore) === J(pHAfter) && pHAfter.commission === 0 && pHAfter.payable > 0 &&
      introStampedLate?.rate === 0 && lIntroAgain?.rate === 0 && lIntroAgain?.amount === 0,
    J({ sHist, payable: [pHBefore.payable, pHAfter.payable] }));

  // ---- C9 agreement ----
  const agree: Loose[] = [];
  for (const v of [VS, VC, VH]) {
    const ledger = await ledgerFor(v);
    const sumLedger = ledger.reduce((s, l) => s + l.amount, 0);
    const mirrors = await Promise.all(ledger.map((l) => sellerOrder(l.orderId, v)));
    const mirrorOk = ledger.every((l, i) => mirrors[i]?.commissionSettlement?.amount === l.amount && mirrors[i]?.commissionSettlement?.rate === l.rate);
    const p = await payable(v);
    agree.push({ v, sumLedger, payableCommission: p.commission, mirrorOk, entries: ledger.length });
  }
  record("C9 for every seller: Σ commission ledger == the payout maths' commission (wallet / payout report / withdrawal figure), and every ledger entry is mirrored exactly on its sellerOrders record",
    agree.every((a) => a.sumLedger === a.payableCommission && a.mirrorOk) && agree.find((a) => a.v === VS)?.sumLedger === 100, J(agree));

  // ---- C10 cron ----
  const noSecret = await out(await cronRoute(new Request("http://x/api/cron/settle-commission", { headers: { authorization: "Bearer x" } })));
  process.env.CRON_SECRET = "cron_test_secret_local";
  const wrong = await out(await cronRoute(new Request("http://x/api/cron/settle-commission", { headers: { authorization: "Bearer nope" } })));
  const ok = await out(await cronRoute(new Request("http://x/api/cron/settle-commission", { headers: { authorization: "Bearer cron_test_secret_local" } })));
  delete process.env.CRON_SECRET;
  record("C10 the sweep route refuses without a configured CRON_SECRET and with a wrong one (401); with it, runs and reports (idempotent: nothing new to settle)",
    noSecret.status === 401 && wrong.status === 401 && ok.status === 200 && ok.body.success === true && ok.body.failed === 0,
    J({ noSecret: noSecret.status, wrong: wrong.status, ok: { s: ok.status, settled: ok.body.settled, skipped: ok.body.skipped } }));

  // ================= post-settlement returns: reversal entries =================
  // ---- C11 partial return after settlement, real admin route ----
  const oRev = await webCod("buyer_8", "s1", 2);                    // 2 x Rs 999 = Rs 1998 -> Rs 100 at 5%
  await stamp5(oRev);
  await confirm(oRev);
  await deliver(oRev, delivered);
  const sRev = await settleOrderCommission(db, oRev, afterWindow);
  const settleDocRef = db.collection(LEDGER).doc(`${oRev}_${VS}`);
  const settleBefore = (await settleDocRef.get()).data();
  const irA = await refundPendingReturn(oRev, VS, "buyer_8", "s1", 999, 1);
  const pPending = await payable(VS);
  const sellerTry = await toRefunded(irA, tok(VS));                  // the seller may not complete a refund
  const revAfterSeller = await reversalsOf(oRev);
  const tA = await toRefunded(irA);
  const revA = await reversalsOf(oRev);
  const pAfterA = await payable(VS);
  const soRevA = await sellerOrder(oRev, VS);
  const settleAfter = (await settleDocRef.get()).data();
  record("C11 [return by fixture at REFUND_PENDING, refunded through the REAL admin transition route] a PARTIAL return (1 of 2 units) on a settled Rs 100 sale: ONE reversal entry (Rs 50; source return, trigger, actor, time recorded), the settlement entry UNCHANGED, sellerOrders.commissionReversedTotal 50, payable up by EXACTLY Rs 50; the seller cannot complete the refund (no reversal from them)",
    sRev.settled && (sRev as Loose).entries[0].amount === 100 && sellerTry.status === 403 && revAfterSeller.length === 0 &&
      tA.status === 200 && revA.length === 1 && revA[0].id === `${oRev}_${VS}_rev_ir_${irA}` && revA[0].amount === 50 && revA[0].originalAmount === 100 &&
      revA[0].reversesLedgerId === `${oRev}_${VS}` && revA[0].sourceId === irA && revA[0].source === "itemRequest" && J(revA[0].productIds) === J(["s1"]) &&
      revA[0].lines?.[0]?.qty === 1 && revA[0].refundedValue === 999 && revA[0].trigger === "item-return-refunded" &&
      revA[0].actorUid === "admin_c" && !!revA[0].createdAt && revA[0].gstOnCommission?.taxableValue === 42.37 && revA[0].gstOnCommission?.gst === 7.63 &&
      revA[0].tcs?.basicAmount === 846.61 && revA[0].tcs?.amount === 4.23 && soRevA?.tcsReversedTotal === 4.23 &&
      J(settleBefore) === J(settleAfter) && soRevA?.commissionSettlement?.amount === 100 && soRevA?.commissionReversedTotal === 50 &&
      r2(pAfterA.payable - pPending.payable) === r2(50 + revA[0].tcs.amount) && pPending.commission - pAfterA.commission === 50,
    J({ seller: sellerTry.status, t: tA.status, rev: revA.map((r) => [r.id, r.amount]), payable: [pPending.payable, pAfterA.payable], commission: [pPending.commission, pAfterA.commission] }));

  // ---- C12 duplicates / concurrency / authorization ----
  const conc = await Promise.allSettled([1, 2, 3].map(() => reverseOrderCommission(db, oRev, { trigger: "admin-reconcile", actorUid: "t" })));
  const e1 = await adminReverse(oRev, ADMIN);
  const e2 = await adminReverse(oRev, ADMIN);
  const eSeller = await adminReverse(oRev, tok(VS));
  const eBuyer = await adminReverse(oRev, tok("buyer_8"));
  const eAnon = await adminReverse(oRev);
  const revC12 = await reversalsOf(oRev);
  record("C12 three CONCURRENT reversal attempts, two admin-endpoint calls and a repeat: still exactly ONE reversal entry (Rs 50) for that return; the endpoint is admin-only (seller 403, customer 403, no token 401)",
    conc.every((x) => x.status === "fulfilled") && revC12.length === 1 && revC12[0].amount === 50 &&
      e1.status === 200 && e1.body.reversed === false && e2.body.reversed === false && eSeller.status === 403 && eBuyer.status === 403 && eAnon.status === 401 &&
      (await sellerOrder(oRev, VS))?.commissionReversedTotal === 50,
    J({ conc: conc.map((x) => x.status === "fulfilled" ? (x.value as Loose).reversed || (x.value as Loose).reason : String((x as Loose).reason)), e1: e1.body, auth: [eSeller.status, eBuyer.status, eAnon.status] }));

  // ---- C13 full return, cap ----
  const irB = await refundPendingReturn(oRev, VS, "buyer_8", "s1", 999, 1);
  const tB = await toRefunded(irB);
  // FIXTURE: a further bogus "refunded" return (5 units that were never sold) arriving afterwards.
  const bogus = await requestDoc(oRev, "s1", { type: "return", status: "REFUNDED", item: { productId: "s1", unitPrice: 999, qty: 5 },
    refund: { amount: 0, credited: true } }, "__bogus");
  const r13 = await reverseOrderCommission(db, oRev, { trigger: "admin-reconcile", actorUid: "admin_c" });
  const revC13 = await reversalsOf(oRev);
  const total13 = revC13.reduce((a: number, r: Loose) => a + r.amount, 0);
  const so13 = await sellerOrder(oRev, VS);
  const cases13 = await casesOf(oRev);
  record("C13 the FULL return completed later (second unit, real route): a second reversal of Rs 50, cumulative Rs 100 = the original (never more); a further BOGUS refund (5 units never sold) is NOT reversed at all (no Rs 0 entry) but opened as a pending reconciliation case (quantity-invalid) and flagged on the seller's record",
    tB.status === 200 && revC13.length === 2 && total13 === 100 && revC13.find((r: Loose) => r.sourceId === irB)?.amount === 50 &&
      !revC13.some((r: Loose) => r.sourceId === bogus) && revC13.every((r: Loose) => r.cumulativeReversed <= 100) &&
      so13?.commissionReversedTotal === 100 && so13?.commissionSettlement?.amount === 100 &&
      r13.casesOpened.length === 1 && cases13.length === 1 && cases13[0].status === "pending" && cases13[0].reason === "quantity-invalid" &&
      cases13[0].sourceId === bogus && so13?.commissionReconciliationPending === 1,
    J({ rev: revC13.map((r: Loose) => [r.sourceId === irA ? "A" : r.sourceId === irB ? "B" : "?", r.amount, r.cumulativeReversed]), cases: cases13.map((c) => [c.reason, c.status]) }));

  // ---- C14 manual admin legacy-return path ----
  const o5doc = await getOrder(o5);
  const retId = `ret_${o5}`;
  await db.collection("returns").doc(retId).set({ orderId: o5, userId: "buyer_3", userEmail: "buyer_3@example.com", status: "Approved",
    refundAmount: Number(o5doc.finalTotal), createdAt: Timestamp.now() });
  const setLegacy = async (status: string) =>
    out(await legacyReturnStatusRoute(post(`http://x/api/admin/returns/${retId}/status`, { status }, ADMIN), { params: Promise.resolve({ id: retId }) }));
  const pL0 = await payable(VS);
  const l1 = await setLegacy("Refunded");
  const l2 = await setLegacy("Approved");
  const l3 = await setLegacy("Refunded");
  const rev14 = await reversalsOf(o5);
  const pL1 = await payable(VS);
  record("C14 the MANUAL admin legacy-return route (no return-window check) refunds a settled Rs 50 sale after settlement: ONE reversal of Rs 50 (key ret_<id>, trigger legacy-return-refunded); Refunded -> Approved -> Refunded does NOT reverse twice; payable commission down by Rs 50",
    [l1.status, l2.status, l3.status].every((x) => x === 200) && rev14.length === 1 && rev14[0].amount === 50 && rev14[0].refundKey === `ret_${retId}` &&
      rev14[0].trigger === "legacy-return-refunded" && pL0.commission - pL1.commission === 50,
    J({ st: [l1.status, l2.status, l3.status], rev: rev14.map((r) => [r.id, r.amount]), commission: [pL0.commission, pL1.commission] }));

  // ---- C15 withdrawal before the return ----
  const oW = await webCod("buyer_9", "w1");
  await stamp5(oW);
  await confirm(oW);
  await deliver(oW, delivered);
  await settleOrderCommission(db, oW, afterWindow);
  const pW0 = await payable(VW);
  // FIXTURE: the seller withdrew everything available, and it was paid.
  await db.collection("withdrawals").add({ vendorId: VW, amount: pW0.available, status: "Paid", createdAt: Timestamp.now() });
  const pW1 = await payable(VW);
  const irW = await refundPendingReturn(oW, VW, "buyer_9", "w1", 999, 1);
  const pW2 = await payable(VW);
  const payoutDocs0 = (await db.collection("withdrawals").get()).size + (await db.collection("vendor_payouts").get()).size;
  const tW = await toRefunded(irW);
  const pW3 = await payable(VW);
  const payoutDocs1 = (await db.collection("withdrawals").get()).size + (await db.collection("vendor_payouts").get()).size;
  const revW = await reversalsOf(oW);
  record(`C15 seller WITHDREW (Rs ${pW0.available}, paid) before a full return after settlement: payable NEVER goes negative (stays Rs 0); the shortfall (recoveryOutstanding Rs ${pW2.recoveryOutstanding} of money already paid + negativeEarningsCarried Rs ${pW2.negativeEarningsCarried}) is internal and offset against future earnings; the reversal (Rs 50 commission + Rs 4.23 GST TCS given back) REDUCES it by exactly that; no payout, withdrawal or negative payment is created`,
    pW0.commission === 50 && pW1.payable === 0 && tW.status === 200 && revW.length === 1 && revW[0].amount === 50 &&
      pW2.payable === 0 && pW2.recoveryOutstanding > 0 && pW3.payable === 0 && pW3.available === 0 &&
      pW2.recoveryOutstanding > 0 && pW2.recoveryOutstanding <= pW0.available &&
      Math.round((pW3.recoveryOutstanding + pW3.negativeEarningsCarried) * 100) / 100 === Math.round((pW2.recoveryOutstanding + pW2.negativeEarningsCarried - 50 - (Number(revW[0].tcs?.amount) || 0)) * 100) / 100 && revW[0].tcs?.amount === 4.23 &&
      payoutDocs0 === payoutDocs1,
    J({ pW0: [pW0.payable, pW0.available, pW0.commission], pW1: pW1.payable, pW2: [pW2.payable, pW2.recoveryOutstanding, pW2.negativeEarningsCarried], pW3: [pW3.payable, pW3.available, pW3.recoveryOutstanding, pW3.negativeEarningsCarried] }));

  // ---- C16b failed post-commit reversal, recovered by the cron ----
  const oF = await webCod("buyer_10", "s1");
  await stamp5(oF);
  await confirm(oF);
  await deliver(oF, delivered);
  await settleOrderCommission(db, oF, afterWindow);
  // FIXTURE: the refund committed (REFUNDED) but its post-commit reversal call never ran.
  const irF = await requestDoc(oF, "s1", { type: "return", status: "REFUNDED", refund: { amount: 999, credited: true } });
  const missingBefore = (await reversalsOf(oF)).length;
  process.env.CRON_SECRET = CRON;
  const cronRecover = await runCron();
  delete process.env.CRON_SECRET;
  const recovered = await reversalsOf(oF);
  record("C16b a refund whose post-commit reversal call FAILED (refund committed, no reversal): the scheduled cron's reconciliation finds exactly that order and writes the missing Rs 50 reversal (trigger cron-reconcile, no actor)",
    missingBefore === 0 && cronRecover.status === 200 && cronRecover.body.reversals?.reversedOrders === 1 && cronRecover.body.reversals?.candidates === 1 &&
      recovered.length === 1 && recovered[0].amount === 50 && recovered[0].sourceId === irF && recovered[0].trigger === "cron-reconcile" && recovered[0].actorUid === null,
    J({ cron: cronRecover.body.reversals, recovered: recovered.map((r) => [r.id, r.amount, r.trigger]) }));

  // ================= APPROVED REFUND / REPLACEMENT POLICY =================
  // ---- P1 two sellers, only seller A's product refunded ----
  const { id: oM, r: sM } = await settled5("buyer_11", [{ id: "a1", qty: 1 }, { id: "a2", qty: 1 }, { id: "b1", qty: 1 }]);
  const settledM = Object.fromEntries((((sM as Loose).entries || []) as Loose[]).map((e) => [e.vendorId, e.amount]));
  const pA0 = await payable(VA);
  const pB0 = await payable(VB);
  const ledgerB0 = J((await db.collection(LEDGER).doc(`${oM}_${VB}`).get()).data());
  const irA1 = await refundPendingReturn(oM, VA, "buyer_11", "a1", 0, 1);
  const tA1 = await toRefunded(irA1);
  const revM1 = await reversalsOf(oM);
  const pA1 = await payable(VA);
  const pB1 = await payable(VB);
  record("P1 TWO SELLERS in one order (A: a1 Rs 999 + a2 Rs 600; B: b1 Rs 800), settled at 5% (A Rs 80, B Rs 40). Refund ONLY A's a1 (real admin route): ONE reversal, seller A, product a1, Rs 50 (A now owes 5% of a2's Rs 600 = Rs 30 — a2 stays charged); B's settlement entry, record and payable commission untouched",
    settledM[VA] === 80 && settledM[VB] === 40 && tA1.status === 200 && revM1.length === 1 && revM1[0].vendorId === VA &&
      J(revM1[0].productIds) === J(["a1"]) && revM1[0].amount === 50 && revM1[0].targetCommission === 30 &&
      pA0.commission - pA1.commission === 50 && pB1.commission === pB0.commission && pB1.commission === 40 &&
      J((await db.collection(LEDGER).doc(`${oM}_${VB}`).get()).data()) === ledgerB0 && (await sellerOrder(oM, VB))?.commissionReversedTotal === undefined,
    J({ settledM, rev: revM1.map((r) => [r.vendorId, r.productIds, r.amount]), A: [pA0.commission, pA1.commission], B: [pB0.commission, pB1.commission] }));

  // ---- P2 then seller B's product ----
  const irB1 = await refundPendingReturn(oM, VB, "buyer_11", "b1", 0, 1);
  const tB1 = await toRefunded(irB1);
  const revM2 = await reversalsOf(oM);
  const pA2 = await payable(VA);
  const pB2 = await payable(VB);
  const revB = revM2.find((r) => r.vendorId === VB);
  record("P2 then B's b1 refunded: ONE reversal for seller B (b1, Rs 40, B's commission now Rs 0); seller A's commission stays exactly Rs 30 — B's refund never touches A",
    tB1.status === 200 && revM2.length === 2 && revB?.amount === 40 && J(revB?.productIds) === J(["b1"]) &&
      pA2.commission === pA1.commission && pB2.commission === 0 && (await sellerOrder(oM, VA))?.commissionReversedTotal === 50,
    J({ rev: revM2.map((r) => [r.vendorId, r.productIds, r.amount]), A: pA2.commission, B: pB2.commission }));

  // ---- P3 partial product refund ----
  const { id: oP } = await settled5("buyer_12", "b1");
  const pP0 = await payable(VB);
  const irP = await refundPendingReturn(oP, VB, "buyer_12", "b1", 0, 1, { refundAmount: 400 });
  const tP = await toRefunded(irP);
  const revP = await reversalsOf(oP);
  const pP1 = await payable(VB);
  const pts12 = (await db.collection("users").doc("buyer_12").get()).get("rewardPoints");
  record("P3 PARTIAL refund of a product (Rs 400 actually refunded of b1's Rs 800): reversal Rs 20 = 5% of the refunded value only, at the ORIGINAL 5% rate; Rs 20 stays charged; refunded amount and value recorded",
    tP.status === 200 && revP.length === 1 && revP[0].amount === 20 && revP[0].refundAmount === 400 && revP[0].refundedValue === 400 &&
      revP[0].rate === 0.05 && revP[0].targetCommission === 20 && pP0.commission - pP1.commission === 20 && pts12 === 400,
    J({ rev: revP.map((r) => [r.amount, r.refundAmount, r.refundedValue]), commission: [pP0.commission, pP1.commission], pts12 }));

  // ---- P4 replacement without refund ----
  const { id: oR } = await settled5("buyer_13", "a2");
  const pR0 = await payable(VA);
  const repId = await requestDoc(oR, "a2", { type: "replace", status: "REQUESTED", refund: { amount: 0, credited: false }, replacement: { fulfilmentRecordId: null } });
  const repSteps: number[] = [];
  for (const st of ["UNDER_REVIEW", "APPROVED", "SELLER_PREPARING", "READY_FOR_DELIVERY"]) repSteps.push((await transitionTo(repId, st)).status);
  await db.collection("itemRequests").doc(repId).update({ status: "DELIVERED" });   // FIXTURE: courier handover + delivery not driven
  const rR = await reverseOrderCommission(db, oR, { trigger: "admin-reconcile", actorUid: "admin_c" });
  const eR = await adminReverse(oR, ADMIN);
  const pR1 = await payable(VA);
  record("P4 a REPLACEMENT driven through approval, preparation and ready-for-delivery (real admin route) and then delivered: NO reversal at any stage, no reconciliation case, seller's commission unchanged",
    repSteps.every((x) => x === 200) && (await reversalsOf(oR)).length === 0 && (await casesOf(oR)).length === 0 &&
      rR.reason === "nothing-to-reverse" && eR.body.reversed === false && pR1.commission === pR0.commission,
    J({ repSteps, rR: rR.reason, commission: [pR0.commission, pR1.commission] }));

  // ---- P5 replacement rejected, then an actual refund ----
  const { id: oRR } = await settled5("buyer_14", "a1");
  const rrId = await requestDoc(oRR, "a1", { type: "replace", status: "REQUESTED", refund: { amount: 0, credited: false }, replacement: { fulfilmentRecordId: null } });
  const rej = await transitionTo(rrId, "REJECTED");
  await reverseOrderCommission(db, oRR, { trigger: "admin-reconcile", actorUid: "admin_c" });
  const revBeforeRefund = (await reversalsOf(oRR)).length;
  // FIXTURE: the customer's RETURN supersedes the rejected replacement on the same line (same doc, as /api/item-request does), now at REFUND_PENDING.
  const rrOrder = await getOrder(oRR);
  await requestDoc(oRR, "a1", { type: "return", status: "REFUND_PENDING", refund: { amount: refundableForOrderIndex(rrOrder, 0), credited: false } });
  const tRR = await toRefunded(rrId);
  const revRR = await reversalsOf(oRR);
  record("P5 a replacement REJECTED, then the customer's return of the same product actually REFUNDED: no reversal while it was a replacement; ONE reversal (Rs 50, a1) created at the refund-completion point (trigger item-return-refunded)",
    rej.status === 200 && revBeforeRefund === 0 && tRR.status === 200 && revRR.length === 1 && revRR[0].amount === 50 &&
      revRR[0].sourceId === rrId && revRR[0].trigger === "item-return-refunded" && J(revRR[0].productIds) === J(["a1"]),
    J({ rej: rej.status, before: revBeforeRefund, t: tRR.status, rev: revRR.map((r) => [r.amount, r.trigger]) }));

  // ---- P6 duplicate + concurrent refund completion / retries ----
  const { id: oD } = await settled5("buyer_15", "b1");
  const irD = await refundPendingReturn(oD, VB, "buyer_15", "b1", 0, 1);
  const race6 = await Promise.allSettled([toRefunded(irD), toRefunded(irD), toRefunded(irD),
    reverseOrderCommission(db, oD, { trigger: "admin-reconcile", actorUid: "admin_c" }), adminReverse(oD, ADMIN)]);
  const again6 = await toRefunded(irD);
  await adminReverse(oD, ADMIN);
  process.env.CRON_SECRET = CRON;
  const cron6 = await runCron();
  delete process.env.CRON_SECRET;
  const routeStatuses = race6.slice(0, 3).map((x) => (x.status === "fulfilled" ? (x.value as Loose).status : "rejected"));
  const revD = await reversalsOf(oD);
  const pts15 = (await db.collection("users").doc("buyer_15").get()).get("rewardPoints");
  record("P6 THREE concurrent refund completions of the same return + a direct reversal + an admin call, then a repeat completion, another admin call and the cron: exactly ONE completion succeeds, the refund is credited ONCE (800 points), ONE reversal (Rs 40) exists",
    routeStatuses.filter((x) => x === 200).length === 1 && again6.status === 409 && revD.length === 1 && revD[0].amount === 40 && pts15 === 800 &&
      cron6.status === 200 && cron6.body.reversals?.failed === 0,
    J({ routeStatuses, again: again6.status, rev: revD.map((r) => r.amount), pts15, cron: cron6.body.reversals }));

  // ---- P7 legacy multi-seller refund without attribution ----
  const { id: oL } = await settled5("buyer_16", [{ id: "a1", qty: 1 }, { id: "b1", qty: 1 }]);
  const pLA0 = await payable(VA);
  const pLB0 = await payable(VB);
  const retL = `ret_${oL}`;
  await db.collection("returns").doc(retL).set({ orderId: oL, userId: "buyer_16", userEmail: "buyer_16@example.com", status: "Approved", refundAmount: 800, createdAt: Timestamp.now() });
  const lr = await out(await legacyReturnStatusRoute(post(`http://x/api/admin/returns/${retL}/status`, { status: "Refunded" }, ADMIN), { params: Promise.resolve({ id: retL }) }));
  await reverseOrderCommission(db, oL, { trigger: "admin-reconcile", actorUid: "admin_c" });
  process.env.CRON_SECRET = CRON;
  await runCron();
  delete process.env.CRON_SECRET;
  const casesL = await casesOf(oL);
  const pLA1 = await payable(VA);
  const pLB1 = await payable(VB);
  const oLdoc = { id: oL, ...(await getOrder(oL)) };
  const stA = buildSellerOrderStatement({ vendorUid: VA, order: oLdoc as never, sellerOrder: (await sellerOrder(oL, VA)) as never });
  const stB = buildSellerOrderStatement({ vendorUid: VB, order: oLdoc as never, sellerOrder: (await sellerOrder(oL, VB)) as never });
  record("P7a a LEGACY order-level refund (Rs 800, no product or seller recorded) on a TWO-seller order, through the manual admin route, then a repeat reversal and the cron: NO reversal for anyone (no Rs 0 entry either); ONE pending reconciliation case (legacy-multi-seller, candidates A and B, after-settlement); both sellers' commission unchanged; both see 'awaiting review' (record flag, statement, payout breakdown)",
    lr.status === 200 && (await reversalsOf(oL)).length === 0 && casesL.length === 1 && casesL[0].status === "pending" &&
      casesL[0].reason === "legacy-multi-seller" && J(casesL[0].candidateVendorIds) === J([VA, VB].sort()) && casesL[0].phase === "after-settlement" &&
      pLA1.commission === pLA0.commission && pLB1.commission === pLB0.commission &&
      (await sellerOrder(oL, VA))?.commissionReconciliationPending === 1 && (await sellerOrder(oL, VB))?.commissionReconciliationPending === 1 &&
      stA.commissionInfo.pendingReconciliation === 1 && stB.commissionInfo.pendingReconciliation === 1 && stB.figures.commission === 40 &&
      pLB1.commissionReconciliationPendingOrders >= 1,
    J({ lr: lr.status, cases: casesL.map((c) => [c.reason, c.status, c.candidateVendorIds]), A: [pLA0.commission, pLA1.commission], B: [pLB0.commission, pLB1.commission] }));

  const caseL = casesL[0];
  const bLine = (caseL.lines as Loose[]).find((l) => l.vendorId === VB);
  const sellerList = await out(await listCasesRoute(new Request("http://x/api/admin/commission-reconciliation", { headers: { authorization: `Bearer ${tok(VB)}` } })));
  const adminList = await out(await listCasesRoute(new Request("http://x/api/admin/commission-reconciliation", { headers: { authorization: `Bearer ${ADMIN}` } })));
  const sellerDecide = await decideCase(caseL.id, { action: "dismiss", note: "seller attempt" }, tok(VB));
  const badDecide = await decideCase(caseL.id, { action: "resolve", note: "too much value", allocations: [{ vendorId: VB, lineIndex: bLine.lineIndex, qty: 1, refundedValue: 5000 }] });
  const okDecide = await decideCase(caseL.id, { action: "resolve", note: "Customer returned the bag (b1); courier receipt checked", allocations: [{ vendorId: VB, lineIndex: bLine.lineIndex, qty: 1, refundedValue: 800 }] });
  const dupDecide = await decideCase(caseL.id, { action: "dismiss", note: "second decision" });
  const revL = await reversalsOf(oL);
  const pLA2 = await payable(VA);
  const pLB2 = await payable(VB);
  const caseAfter = (await casesOf(oL))[0];
  const audit = (await db.collection("audit_logs").doc(`commissionCase_${caseL.id}`).get()).data();
  record("P7b reconciliation is ADMIN-ONLY (seller list 403, seller decision 403); an over-valued allocation is refused (400) and changes nothing; the admin's resolution (B's b1, Rs 800, with a note) creates ONE reversal for seller B only (Rs 40, attribution reconciliation), clears both sellers' flags, is audit-logged and final (a second decision 409); A's commission unchanged",
    sellerList.status === 403 && adminList.status === 200 && (adminList.body.cases as Loose[]).some((c) => c.id === caseL.id) &&
      sellerDecide.status === 403 && badDecide.status === 400 && okDecide.status === 200 && dupDecide.status === 409 &&
      revL.length === 1 && revL[0].vendorId === VB && revL[0].amount === 40 && revL[0].attribution === "reconciliation" && revL[0].trigger === "reconciliation-resolved" &&
      caseAfter.status === "resolved" && !!audit && pLA2.commission === pLA0.commission && pLB2.commission === pLB0.commission - 40 &&
      (await sellerOrder(oL, VA))?.commissionReconciliationPending === 0 && (await sellerOrder(oL, VB))?.commissionReconciliationPending === 0,
    J({ st: [sellerList.status, sellerDecide.status, badDecide.status, okDecide.status, dupDecide.status], rev: revL.map((r) => [r.vendorId, r.amount]), A: pLA2.commission, B: pLB2.commission }));

  // ---- P8 a pending case holds back settlement; dismissed -> settles in full ----
  const oPre = await webCod("buyer_17", [{ id: "a1", qty: 1 }, { id: "b1", qty: 1 }]);
  await stamp5(oPre);
  await confirm(oPre);
  await deliver(oPre, delivered);
  const retPre = `ret_${oPre}`;
  await db.collection("returns").doc(retPre).set({ orderId: oPre, userId: "buyer_17", userEmail: "buyer_17@example.com", status: "Approved", refundAmount: 300, createdAt: Timestamp.now() });
  await out(await legacyReturnStatusRoute(post(`http://x/api/admin/returns/${retPre}/status`, { status: "Refunded" }, ADMIN), { params: Promise.resolve({ id: retPre }) }));
  const pre1 = await settleOrderCommission(db, oPre, afterWindow);
  const pre2 = await settleOrderCommission(db, oPre, afterWindow);
  const casesPre = await casesOf(oPre);
  const dis = await decideCase(casesPre[0]?.id, { action: "dismiss", note: "Refund was a delivery-charge goodwill credit only" });
  const pre3 = await settleOrderCommission(db, oPre, afterWindow);
  record("P8 an UNSETTLED order with an unattributable legacy refund is NOT settled (refund-needs-reconciliation) — one case (before-settlement), not duplicated by a retry; once an admin DISMISSES it (no commission impact) the order settles in full (A Rs 50, B Rs 40)",
    !pre1.settled && (pre1 as Loose).reason === "refund-needs-reconciliation" && !pre2.settled && casesPre.length === 1 &&
      casesPre[0].phase === "before-settlement" && dis.status === 200 && pre3.settled &&
      J(((pre3 as Loose).entries as Loose[]).map((e) => [e.vendorId, e.amount])) === J([[VA, 50], [VB, 40]].sort()),
    J({ pre1, cases: casesPre.map((c) => [c.reason, c.phase]), dis: dis.status, pre3: pre3.settled && (pre3 as Loose).entries.map((e: Loose) => [e.vendorId, e.amount]) }));

  // ---- C16 agreement with reversals ----
  const agree16: Loose[] = [];
  for (const v of [VS, VC, VH, VW, VA, VB]) {
    const ledger = await ledgerFor(v);
    const settledSum = ledger.filter((l) => l.kind === "commission").reduce((a, l) => a + l.amount, 0);
    const reversedSum = ledger.filter((l) => l.kind === "reversal").reduce((a, l) => a + l.amount, 0);
    let mirrorOk = true;
    for (const oid of [...new Set(ledger.map((l) => l.orderId))]) {
      const so = await sellerOrder(oid, v);
      const rev = ledger.filter((l) => l.orderId === oid && l.kind === "reversal").reduce((a, l) => a + l.amount, 0);
      if ((so?.commissionReversedTotal ?? 0) !== rev) mirrorOk = false;
    }
    agree16.push({ v, settledSum, reversedSum, payableCommission: (await payable(v)).commission, mirrorOk });
  }
  record("C16 for every seller: ledger settled - reversed == the payout maths' commission, and each order's reversal total is mirrored exactly on its sellerOrders record",
    agree16.every((a) => a.settledSum - a.reversedSum === a.payableCommission && a.mirrorOk && a.reversedSum <= a.settledSum), J(agree16));

  // ---- C17 cron retry ----
  process.env.CRON_SECRET = CRON;
  const ledgerN = await ledgerCount();
  const c1 = await runCron();
  const c2 = await runCron();
  delete process.env.CRON_SECRET;
  record("C17 the cron (settlement + reversal reconciliation) run twice more: nothing new settled or reversed, no candidates left, no failures, ledger size unchanged — retry-safe",
    c1.status === 200 && c2.status === 200 && c1.body.settled === 0 && c2.body.settled === 0 && c1.body.reversals?.candidates === 0 &&
      c2.body.reversals?.reversedOrders === 0 && c1.body.failed === 0 && c1.body.reversals?.failed === 0 && (await ledgerCount()) === ledgerN,
    J({ c1: { settled: c1.body.settled, rev: c1.body.reversals }, c2: { settled: c2.body.settled, rev: c2.body.reversals } }));

  record("NET no request left this machine", outbound.length === 0, J(outbound));
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

delete process.env[GATE];
try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
