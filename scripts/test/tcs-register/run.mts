/*
 * Firestore-EMULATOR integration — PR #24 TCS TIMING: the GST TCS register
 * (lib/tax/tcsRegister, recordTcsRegister) accounts TCS in the month YOMICO
 * COLLECTS the customer's payment — ONLINE at Razorpay capture, Pay-on-Delivery
 * UPI once the payment is verified — independent of delivery, the return window,
 * commission settlement and payout eligibility. Refunds before and after
 * settlement, cancellations, duplicates / concurrency, the monthly (GSTR-8)
 * view, pending review, and that the seller is deducted EXACTLY ONCE (payout
 * maths unchanged; a recorded payout never deducts TCS again).
 * Firestore EMULATOR only; no network; `razorpay` = local fake.
 *
 * Run:  npm test -- tcs-register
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
process.env.RAZORPAY_WEBHOOK_SECRET = "whsec_local_order_tax";
delete process.env.YOMICO_TEST_NOW;
delete process.env.RESEND_API_KEY;
delete process.env.CRON_SECRET;
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;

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
const { POST: confirmRoute } = await import("../../../app/api/confirm-order/route.ts");
const { POST: createOrderRoute } = await import("../../../app/api/create-order/route.ts");
const { POST: finalizeRoute } = await import("../../../app/api/finalize-online-order/route.ts");
const { POST: transitionRoute } = await import("../../../app/api/item-request/transition/route.ts");
const { POST: recordPayoutRoute } = await import("../../../app/api/admin/record-payout/route.ts");
const { recordTcsRegister, sweepTcsRegister, loadSellerTcsReconciliation } = await import("../../../lib/commissionSettlementServer.ts");
const { TCS_REGISTER_COLLECTION: REG, summariseTcsRegister, istPeriod, tcsDepositDueDate } = await import("../../../lib/tax/tcsRegister.ts");
const { nextScheduledPayoutDate } = await import("../../../lib/payoutEligibility.ts");
const { istDateOf } = await import("../../../lib/commissionPolicy.ts");
const { itemKeyForOrderIndex, itemRequestId, refundableForOrderIndex } = await import("../../../lib/itemRequests.ts");
const { loadVendorPayableBreakdown } = await import("../../../lib/vendorPayableServer.ts");
const { settleOrderCommission, reverseOrderCommission, REFUND_REVERSAL_COLLECTION } = await import("../../../lib/commissionSettlementServer.ts");
const { COMMISSION_LEDGER_COLLECTION: LEDGER, COMMISSION_RECONCILIATION_COLLECTION: CASES } = await import("../../../lib/commissionSettlement.ts");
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
const DAY = 86_400_000;

const COLLECTIONS = ["orders", "sellerOrders", "products", ct.PRODUCT_TAX_PRIVATE_COLLECTION, ct.ORDER_TAX_PRIVATE_COLLECTION,
  ct.ORDER_COMBO_ITEMS_PRIVATE_COLLECTION, "counters", "paymentIntents", "cart", "coupons", "couponRedemptions", "rateLimits", "settings",
  "users", "notifications", "deliveryJobs", "unmatchedPayments", "vendors", "vendors_public", "audit_logs", "adminLogs", "orderEmails",
  "rewardTransactions", "itemRequests", "returns", "addresses", LEDGER, CASES, REFUND_REVERSAL_COLLECTION, "tcsRegister", "vendor_payouts", "withdrawals"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const VG = "vendor_gujarat";      // approved GSTIN, state 24
const VM = "vendor_maharashtra";  // approved GSTIN, state 27
const VP = "vendor_pending";      // GSTIN awaiting admin approval
const GSTIN_GJ = "24AAPFU0939F1ZV";
const GSTIN_MH = "27AAPFU0939F1ZV";
const VERIFIED_AT = Timestamp.fromMillis(1_760_000_000_000);
const B1 = "buyer_one";

const tok = (uid: string, email = `${uid}@example.com`) => `test:${uid}:${email}:true`;
const ADMIN = tok("admin_t", ADMIN_EMAIL);
const post = (url: string, body: unknown, token: string) => new Request(url, {
  method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body),
});
const out = async (res: Response) => ({ status: res.status, body: (await res.json().catch(() => ({}))) as Loose });
const getOrder = async (id: string) => (await db.collection("orders").doc(id).get()).data() as Loose;
const confirm = async (orderId: string) => out(await confirmRoute(post("http://x/api/confirm-order", { orderId }, ADMIN)));
const deliver = async (orderId: string, at: Date) =>
  db.collection("orders").doc(orderId).update({ status: "Delivered", deliveredAt: Timestamp.fromDate(at), paymentStatus: "Paid" });
const ledgerOf = async (orderId: string) => (await db.collection(LEDGER).where("orderId", "==", orderId).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Loose));
const payable = async (v: string) => loadVendorPayableBreakdown(db, v) as Promise<Loose>;

const FORGED = { customerName: "Mallory", phone: "9000000000", address: "999 Forged Lane, Mumbai, Maharashtra" };
let n = 0;
async function cod(uid: string, items: { id: string; qty: number }[], extra: Record<string, unknown>, key = `k${++n}x${Date.now()}`) {
  await db.collection("users").doc(uid).set({ email: `${uid}@example.com`, rewardPoints: 0 }, { merge: true });
  const r = await out(await webPlaceOrder(post("http://x/api/place-order", { ...FORGED, paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey: key, items, ...extra }, tok(uid))));
  return { ...r, orderId: `${uid}_${key}`, key };
}

// ---- fake Razorpay (local only) ----
type RzpOrder = { id: string; amount: number; currency: string; notes: Record<string, string>; status: string };
const rzpOrders = new Map<string, RzpOrder>();
const rzpPayments = new Map<string, { id: string; order_id: string; amount: number; currency: string; status: string }>();
let rzpSeq = 0;
function installRazorpayFake() {
  control.reset();
  control.ordersCreate = async (o: { amount: number; currency: string; notes: Record<string, string> }) => {
    const order = { id: `order_OT${++rzpSeq}`, amount: o.amount, currency: o.currency, notes: { ...o.notes }, status: "created" };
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
const finalizeWeb = async (uid: string, orderId: string, paymentId: string) => out(await finalizeRoute(post("http://x/api/finalize-online-order",
  { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: hmac("test_secret_local_harness", `${orderId}|${paymentId}`) }, tok(uid))));

/** FIXTURE: a return that has reached REFUND_PENDING (pickup / inspection not driven). */
let unitReq = 0;
async function refundPendingReturn(orderId: string, productId: string, qty: number) {
  const order = await getOrder(orderId);
  const idx = (order.items as Loose[]).findIndex((l) => (l.productId || l.id) === productId);
  const line = order.items[idx];
  const k = itemKeyForOrderIndex(order, idx)!;
  const id = itemRequestId(orderId, k.itemKey) + (qty < Number(line.qty) ? `__u${++unitReq}` : "");
  await db.collection("itemRequests").doc(id).set({
    orderId, vendorId: k.vendorId, productId: k.productId, itemKey: k.itemKey, userId: order.userId, userEmail: `${order.userId}@example.com`,
    type: "return", status: "REFUND_PENDING", history: [],
    item: { productId, name: "x", unitPrice: Number(line.price), qty },
    refund: { amount: (refundableForOrderIndex(order, idx) * qty) / Number(line.qty), credited: false },
  });
  return id;
}
const toRefunded = async (requestId: string) =>
  out(await transitionRoute(post("http://x/api/item-request/transition", { requestId, toStatus: "REFUNDED" }, ADMIN)));

const vendorDoc = (uid: string, gstin: string, state: string, verified: boolean) => ({
  uid, status: "Approved", kycStatus: "Approved", businessName: uid,
  taxProfile: { gstStatus: "REGISTERED", gstin, legalName: uid, pan: gstin.slice(2, 12), businessState: state, gstRegistrationState: state, certificateStatus: "UPLOADED" },
  taxVerificationStatus: verified ? "VERIFIED" : "PENDING",
  ...(verified ? { taxVerifiedAt: VERIFIED_AT, taxVerifiedBy: ADMIN_EMAIL } : {}),
});
const live = (vendorId: string, title: string, sellingPrice: number, gstRate: number, hsn: string) => ({
  active: true, approved: true, approvalStatus: "approved", archived: false, vendorId, vendorName: vendorId, sales: 0,
  title, name: title, sellingPrice, mrp: sellingPrice * 2, stock: 100, thumbnail: "https://x/p.jpg", gstRate, hsn,
});
const address = (owner: { userEmail?: string; userId?: string }, state: string, extra: Record<string, unknown> = {}) => ({
  ...owner, type: "Home", fullName: "Asha Patel", phone: "9876543210", addressLine1: "12 Ring Road", addressLine2: "", landmark: "",
  city: state === "Gujarat" ? "Surat" : "Pune", state, pincode: state === "Gujarat" ? "395001" : "411001", isDefault: true, ...extra,
});
const regOf = async (orderId?: string) => (await (orderId ? db.collection(REG).where("orderId", "==", orderId) : db.collection(REG)).get())
  .docs.map((d) => ({ id: d.id, ...d.data() } as Loose));
const heads = (rows: Loose[]) => rows.reduce((acc: Loose, r) => {
  const sign = r.kind === "return" ? -1 : 1;
  for (const [h, v] of Object.entries(r.components ?? {})) acc[h] = Math.round(((acc[h] ?? 0) + sign * Number(v)) * 100) / 100;
  return acc;
}, {});
const ledgerHeads = (rows: Loose[], vendorId: string) => rows.filter((l) => l.vendorId === vendorId && l.tcs?.components).reduce((acc: Loose, l) => {
  const sign = l.kind === "reversal" ? -1 : 1;
  for (const [h, v] of Object.entries(l.tcs.components)) acc[h] = Math.round(((acc[h] ?? 0) + sign * Number(v)) * 100) / 100;
  return acc;
}, {});
async function payOnline(uid: string, addressId: string, items: { id: string; qty: number }[], payId: string) {
  await db.collection("users").doc(uid).set({ email: `${uid}@example.com`, rewardPoints: 0 }, { merge: true });
  const ci = await out(await createOrderRoute(post("http://x/api/create-order", { ...FORGED, addressId, items }, tok(uid))));
  const rzpOrderId = String(ci.body.id);
  rzpPayments.set(payId, { id: payId, order_id: rzpOrderId, amount: Number(ci.body.amount), currency: "INR", status: "captured" });
  const fin = await finalizeWeb(uid, rzpOrderId, payId);
  return String(fin.body.orderId);
}
const NOW_PERIOD = istPeriod(new Date());

try {
  await clearAll();
  installRazorpayFake();
  await db.collection("settings").doc("global").set({
    commissionEnabled: true, commissionRate: 10, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  await db.collection("vendors").add(vendorDoc(VG, GSTIN_GJ, "Gujarat", true));
  await db.collection("vendors").add(vendorDoc(VM, GSTIN_MH, "Maharashtra", true));
  await db.collection("vendors").add(vendorDoc(VP, GSTIN_GJ, "Gujarat", false));
  await db.collection("products").doc("g18").set(live(VG, "Lamp", 1180, 18, "9405"));   // ₹1000 taxable
  await db.collection("products").doc("m5").set(live(VM, "Kurti", 1050, 5, "6204"));    // ₹1000 taxable
  await db.collection("products").doc("p18").set(live(VP, "Fan", 1180, 18, "8414"));
  await db.collection("addresses").doc("addr_b1_gj").set(address({ userEmail: `${B1}@example.com` }, "Gujarat"));

  // =================== ONLINE: collected at capture ===================
  const on = await payOnline(B1, "addr_b1_gj", [{ id: "g18", qty: 2 }], "pay_TR1");
  const beforeConfirm = await recordTcsRegister(db, on);
  const placedAt = String((await getOrder(on)).commissionTerms?.placedAt);
  const c1 = await confirm(on);
  const r1 = await regOf(on);
  const coll = r1.find((r) => r.kind === "collection" && r.vendorId === VG);
  const led0 = await ledgerOf(on);
  const p0 = await payable(VG);
  record("RG1 ONLINE (Razorpay): TCS is ACCOUNTED at confirmation — before delivery, the return window and commission settlement — dated by the month the payment was CAPTURED (IST), not the month it is settled: base ₹2000, CGST ₹5 + SGST ₹5 = ₹10, with the frozen seller GSTIN; nothing before the supply's tax facts exist (not-confirmed); the payout maths are untouched (nothing settled, ₹0 TCS deducted yet)",
    beforeConfirm.reason === "not-confirmed" && c1.status === 200 && r1.length === 1 && coll?.period === istPeriod(new Date(placedAt)) &&
      coll?.collectionEvidence === "online-payment-captured" && coll?.collectedAt?.toDate?.().toISOString() === placedAt &&
      coll?.status === "liability-accrued" && coll?.basis === "liability" && coll?.basicAmount === 2000 && coll?.amount === 10 && J(coll?.components) === J({ cgst: 5, sgst: 5 }) &&
      coll?.sellerGstin === GSTIN_GJ && coll?.paymentMethod === "ONLINE" && led0.length === 0 && p0.tcs === 0,
    J({ before: beforeConfirm.reason, period: coll?.period, placedAt, coll: coll && [coll.basicAmount, coll.amount, coll.components], ledger: led0.length, tcs: p0.tcs }));

  const recon1 = (await loadSellerTcsReconciliation(db, VG)).find((r) => r.orderId === on);
  await Promise.all([recordTcsRegister(db, on), recordTcsRegister(db, on), recordTcsRegister(db, on)]);
  await sweepTcsRegister(db);
  await sweepTcsRegister(db);
  record("RG2 DUPLICATES / CONCURRENCY: three concurrent recordings and two sweeps add nothing — still exactly one collection entry",
    (await regOf(on)).length === 1, J((await regOf(on)).map((r) => r.id)));

  // =================== PAY ON DELIVERY (UPI): collected once verified ===================
  const pod = await cod(B1, [{ id: "m5", qty: 2 }], { addressId: "addr_b1_gj" });
  await confirm(pod.orderId);
  const podA = await recordTcsRegister(db, pod.orderId);
  const paidAt = new Date(Date.now() - 40 * DAY);
  // Whether the Pay-on-Delivery collection is recorded after its month's GSTR-8
  // due date depends on today's IST date (40 days back can still be on or before
  // the 10th, e.g. after a 31-day month or across the IST/UTC midnight), so the
  // expectation is computed once, in IST, and asserted in RG3 and RG12.
  const expectedLate = istPeriod(new Date()) > istPeriod(paidAt) && istDateOf(new Date()) > tcsDepositDueDate(istPeriod(paidAt));
  await db.collection("orders").doc(pod.orderId).update({ paymentStatus: "AwaitingVerification", paymentSubmittedAt: Timestamp.fromDate(paidAt), paymentTransactionId: "UPI123" });
  await sweepTcsRegister(db);
  const podB = await regOf(pod.orderId);
  await db.collection("orders").doc(pod.orderId).update({ paymentStatus: "Paid", paymentVerifiedAt: Timestamp.now() });
  await sweepTcsRegister(db);
  const podC = await regOf(pod.orderId);
  const pc = podC.find((r) => r.kind === "collection");
  record("RG3 PAY ON DELIVERY (UPI): nothing while unpaid (confirmed but not collected) or while the partner's reference AWAITS admin verification; once VERIFIED the daily sweep records it, dated by the month the customer PAID (40 days ago) — inter-state IGST ₹10 on ₹2000 — and flags that it was recorded after that month's GSTR-8 due date",
    podA.reason === "not-collected" && podB.length === 0 && podC.length === 1 && pc?.period === istPeriod(paidAt) &&
      pc?.collectionEvidence === "pod-payment-submitted" && pc?.basicAmount === 2000 && J(pc?.components) === J({ igst: 10 }) && pc?.amount === 10 &&
      pc?.recordedAfterDueDate === expectedLate,
    J({ a: podA.reason, b: podB.length, c: pc && [pc.period, pc.collectionEvidence, pc.components, pc.recordedAfterDueDate], expectedLate }));

  // =================== Refund BEFORE settlement ===================
  await deliver(on, new Date(Date.now() - 40 * DAY));
  const irA = await refundPendingReturn(on, "g18", 1);
  await toRefunded(irA);
  const revA = await reverseOrderCommission(db, on, { trigger: "admin-reconcile", actorUid: "admin_t" });
  await reverseOrderCommission(db, on, { trigger: "admin-reconcile", actorUid: "admin_t" });
  const r4 = await regOf(on);
  const ret1 = r4.filter((r) => r.kind === "return");
  record("RG4 a refund BEFORE settlement is recorded in the register in the month it happens, at the ORIGINAL heads (CGST ₹2.50 + SGST ₹2.50 on ₹1000); commission is untouched (not settled); a repeated call adds nothing",
    revA.reason === "not-settled" && ret1.length === 1 && ret1[0].period === NOW_PERIOD && ret1[0].basicAmount === 1000 &&
      J(ret1[0].components) === J({ cgst: 2.5, sgst: 2.5 }) && ret1[0].amount === 5 && (await ledgerOf(on)).length === 0,
    J({ rev: revA.reason, ret: ret1.map((r) => [r.period, r.basicAmount, r.components]) }));

  // =================== Settlement: deducted ONCE ===================
  const pBefore = await payable(VG);
  const set1 = await settleOrderCommission(db, on, new Date());
  const led1 = await ledgerOf(on);
  const lg = led1.find((l) => l.kind === "commission" && l.vendorId === VG);
  const pAfter = await payable(VG);
  record("RG5 SETTLEMENT deducts the seller's TCS EXACTLY ONCE — on the value left after the refund (₹5 = CGST ₹2.50 + SGST ₹2.50), not ₹10 and not register + ledger (₹15); the register's net per head (₹10 collected − ₹5 returned) RECONCILES with the ledger",
    set1.settled === true && lg?.tcs?.amount === 5 && J(lg?.tcs?.components) === J({ cgst: 2.5, sgst: 2.5 }) &&
      pBefore.tcs === 0 && pAfter.tcs === 5 && J(heads(await regOf(on))) === J(ledgerHeads(led1, VG)),
    J({ ledger: lg?.tcs, tcs: [pBefore.tcs, pAfter.tcs], reg: heads(await regOf(on)), led: ledgerHeads(led1, VG) }));

  const recon5 = (await loadSellerTcsReconciliation(db, VG)).find((r) => r.orderId === on);
  // =================== Payout: no second deduction ===================
  process.env.YOMICO_TEST_NOW = `${nextScheduledPayoutDate(new Date())}T06:30:00.000Z`;
  const pPay0 = await payable(VG);
  const amount = Math.floor(Math.min(pPay0.payable, 200));
  const pay1 = await out(await recordPayoutRoute(post("http://x/api/admin/record-payout", { vendorUid: VG, amount, idempotencyKey: "payout-tcs-1" }, ADMIN)));
  const pay2 = await out(await recordPayoutRoute(post("http://x/api/admin/record-payout", { vendorUid: VG, amount, idempotencyKey: "payout-tcs-1" }, ADMIN)));
  const pPay1 = await payable(VG);
  delete process.env.YOMICO_TEST_NOW;
  record("RG6 PAYOUT after settlement: the payout reduces the payable by exactly the amount paid and the TCS figure stays ₹5 — the payout never deducts TCS again; a repeated payout request (same key) changes nothing; the register is not read by the payout",
    amount > 0 && pay1.status === 200 && pay2.body.alreadyRecorded === true && pPay1.tcs === 5 && pPay0.tcs === 5 &&
      Math.round((pPay0.payable - pPay1.payable) * 100) === amount * 100 && (await regOf(on)).length === 2,
    J({ amount, pay1: pay1.status, pay2: pay2.body.alreadyRecorded, payable: [pPay0.payable, pPay1.payable], tcs: [pPay0.tcs, pPay1.tcs] }));

  // =================== Refund AFTER settlement ===================
  const irB = await refundPendingReturn(on, "g18", 1);
  await toRefunded(irB);
  await reverseOrderCommission(db, on, { trigger: "admin-reconcile", actorUid: "admin_t" });
  const led2 = await ledgerOf(on);
  const r7 = await regOf(on);
  const p7 = await payable(VG);
  const recon7 = (await loadSellerTcsReconciliation(db, VG)).find((r) => r.orderId === on);
  record("RG7 a refund AFTER settlement: the ledger reversal and the register return carry the SAME heads (CGST ₹2.50 + SGST ₹2.50); both now net to ₹0 per head; the seller's TCS is ₹0 — no head is reversed twice",
    r7.filter((r) => r.kind === "return").length === 2 && J(heads(r7)) === J({ cgst: 0, sgst: 0 }) &&
      J(ledgerHeads(led2, VG)) === J({ cgst: 0, sgst: 0 }) && p7.tcs === 0,
    J({ reg: heads(r7), led: ledgerHeads(led2, VG), tcs: p7.tcs }));

  // =================== Cancellation after payment ===================
  const can = await payOnline(B1, "addr_b1_gj", [{ id: "m5", qty: 1 }], "pay_TR2");
  await confirm(can);
  const canColl = (await regOf(can)).find((r) => r.kind === "collection");
  await db.collection("orders").doc(can).update({ status: "Cancelled", refundStatus: "Refunded" });
  await sweepTcsRegister(db);
  await sweepTcsRegister(db);
  const rc = await regOf(can);
  const canRet = rc.find((r) => r.kind === "return");
  record("RG8 a paid order CANCELLED after confirmation: the collection (IGST ₹5) is followed by a full return in the month of cancellation (IGST ₹5) — net ₹0; repeated sweeps add nothing",
    canColl?.amount === 5 && rc.length === 2 && canRet?.refundKey === "order-cancelled" && canRet?.period === NOW_PERIOD &&
      J(canRet?.components) === J({ igst: 5 }) && J(heads(rc)) === J({ igst: 0 }),
    J({ coll: canColl?.components, ret: canRet && [canRet.refundKey, canRet.components], n: rc.length }));

  // =================== Pending review ===================
  const pend = await cod(B1, [{ id: "p18", qty: 1 }], { addressId: "addr_b1_gj" });
  await confirm(pend.orderId);
  await db.collection("orders").doc(pend.orderId).update({ paymentStatus: "Paid", paymentSubmittedAt: Timestamp.now(), paymentVerifiedAt: Timestamp.now() });
  await sweepTcsRegister(db);
  const rp = (await regOf(pend.orderId))[0];
  record("RG9 seller GST NOT approved: the collection is recorded as pending-review with the reason and the ₹1000 base, ₹0 and no heads — never guessed",
    rp?.kind === "collection" && rp?.status === "pending-review" && rp?.reason === "seller-gst-not-approved" && rp?.amount === 0 &&
      rp?.basicAmount === 1000 && rp?.components === null, J(rp));

  // =================== POD refund in a LATER month + monthly view ===================
  await deliver(pod.orderId, new Date(Date.now() - 39 * DAY));
  const irC = await refundPendingReturn(pod.orderId, "m5", 1);
  await toRefunded(irC);
  await reverseOrderCommission(db, pod.orderId, { trigger: "admin-reconcile", actorUid: "admin_t" });
  const all = await regOf();
  const sums = summariseTcsRegister(all as never);
  const mPaid = sums.find((s) => s.period === istPeriod(paidAt) && s.vendorId === VM);
  const mNow = sums.find((s) => s.period === NOW_PERIOD && s.vendorId === VM);
  const gNow = sums.find((s) => s.period === NOW_PERIOD && s.vendorId === VG);
  const pNow = sums.find((s) => s.period === NOW_PERIOD && s.vendorId === VP);
  record("RG10 MONTHLY (GSTR-8) view per seller GSTIN: the month the Pay-on-Delivery customer paid keeps its supply (₹2000, IGST ₹10, due the 10th after); this month carries the later refund and the cancellation as adjustments (Maharashtra seller: supplies ₹1000, returns ₹2000, net −₹1000 FLAGGED negative, IGST −₹5); Gujarat seller nets ₹0; the unapproved seller is listed for review, not counted",
    istPeriod(paidAt) !== NOW_PERIOD && mPaid?.grossSupplies === 2000 && mPaid?.tcsLiability === 10 && J(mPaid?.liabilityComponents) === J({ igst: 10 }) &&
      mPaid?.depositDueBy === tcsDepositDueDate(istPeriod(paidAt)) && mPaid?.sellerGstin === GSTIN_MH &&
      mNow?.grossSupplies === 1000 && mNow?.returns === 2000 && mNow?.netTaxableValue === -1000 && mNow?.negativeNet === true && mNow?.tcsLiability === -5 &&
      gNow?.netTaxableValue === 0 && gNow?.tcsLiability === 0 && pNow?.tcsLiability === 0 && pNow?.unresolved.length === 1,
    J({ paid: mPaid && [mPaid.period, mPaid.grossSupplies, mPaid.tcsLiability], now: mNow && [mNow.grossSupplies, mNow.returns, mNow.netTaxableValue, mNow.tcsLiability], g: gNow?.tcsLiability, p: pNow?.unresolved.length }));

  // =================== Liability vs withheld vs deposited ===================
  const rcM = await loadSellerTcsReconciliation(db, VM);
  const rcP = await loadSellerTcsReconciliation(db, VP);
  const byOrder = (rows: Loose[], id: string) => rows.find((r) => r.orderId === id);
  const pM = await payable(VM);
  record("RG11 LIABILITY vs WITHHELD reconcile per order, with every gap visible: online order before settlement -> awaiting-settlement (₹10 owed, ₹0 withheld); after settlement -> matched (₹5/₹5); after the later refund -> matched ₹0; the Pay-on-Delivery order (₹5 net liability, not settled) -> awaiting-settlement and the seller's balance carries ₹0 TCS — never deducted early or twice; the cancelled order -> matched ₹0; the unapproved seller -> unvalued",
    recon1?.state === "awaiting-settlement" && recon1?.liability === 10 && recon1?.withheld === 0 &&
      recon5?.state === "matched" && recon5?.liability === 5 && recon5?.withheld === 5 &&
      recon7?.state === "matched" && recon7?.liability === 0 && recon7?.withheld === 0 &&
      byOrder(rcM, pod.orderId)?.state === "awaiting-settlement" && byOrder(rcM, pod.orderId)?.liability === 5 && byOrder(rcM, pod.orderId)?.withheld === 0 && pM.tcs === 0 &&
      byOrder(rcM, can)?.state === "matched" && byOrder(rcM, can)?.liability === 0 &&
      byOrder(rcP, pend.orderId)?.state === "unvalued",
    J({ r1: recon1, r5: recon5, r7: recon7, pod: byOrder(rcM, pod.orderId), can: byOrder(rcM, can)?.state, pend: byOrder(rcP, pend.orderId)?.state, pM: pM.tcs }));
  const everything = await regOf();
  record("RG12 nothing is mislabelled: no register entry uses the ledger's withheld status \"recorded\" (all valued entries are \"liability-accrued\", basis \"liability\"); every monthly row reports depositStatus \"not-tracked\" and no \"tcs\"/\"deposited\" field; the late Pay-on-Delivery collection is listed for amendment in its month",
    everything.every((e) => e.status !== "recorded" && e.basis === "liability") && everything.some((e) => e.status === "liability-accrued") &&
      sums.every((s) => s.depositStatus === "not-tracked" && !("tcs" in s) && !("deposited" in s)) &&
      (mPaid?.recordedAfterDueDate ?? []).some((x: Loose) => x.orderId === pod.orderId) === expectedLate,
    J({ statuses: [...new Set(everything.map((e) => e.status))], late: mPaid?.recordedAfterDueDate, expectedLate }));
} catch (error) {
  console.error(error);
  record("harness completed without an exception", false, String((error as Error)?.stack || error));
}
try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (outbound.length) console.log("blocked outbound:", outbound);
process.exit(failed || outbound.length ? 1 : 0);
