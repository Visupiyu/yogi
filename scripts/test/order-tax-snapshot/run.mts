/*
 * Firestore-EMULATOR integration — PR #24 order tax snapshot:
 *   AS  saved-address security through the REAL order routes: the customer's
 *       own address only, server-derived delivery details, COD snapshot on
 *       the order, ONLINE snapshot on the payment intent (an edit after the
 *       intent never reaches the order), idempotent retry, legacy requests.
 *   SN  the immutable order tax snapshot frozen at confirmation: approved
 *       seller GSTIN + state, validated delivery state, TCS classification,
 *       unchanged by later seller-profile / address edits.
 *   TS  GST TCS at settlement: CGST + SGST (intra-state) / IGST (inter-state)
 *       components that reconcile, pending-review when evidence is missing,
 *       refund reversals at the ORIGINAL heads (partial, full, duplicate),
 *       payouts, legacy orders.
 * Firestore EMULATOR only; no network; `razorpay` = local fake.
 *
 * Run:  npm test -- order-tax-snapshot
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
const { GET: sellerOrderRoute } = await import("../../../app/api/seller/orders/[orderId]/route.ts");
const { itemKeyForOrderIndex, itemRequestId, refundableForOrderIndex } = await import("../../../lib/itemRequests.ts");
const { loadVendorPayableBreakdown } = await import("../../../lib/vendorPayableServer.ts");
const { settleOrderCommission, reverseOrderCommission, REFUND_REVERSAL_COLLECTION } = await import("../../../lib/commissionSettlementServer.ts");
const { COMMISSION_LEDGER_COLLECTION: LEDGER, COMMISSION_RECONCILIATION_COLLECTION: CASES } = await import("../../../lib/commissionSettlement.ts");
const { sellerChargesStamp } = await import("../../../lib/sellerCharges.ts");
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
  "rewardTransactions", "itemRequests", "returns", "addresses", LEDGER, CASES, REFUND_REVERSAL_COLLECTION];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const VG = "vendor_gujarat";      // approved GSTIN, state 24
const VM = "vendor_maharashtra";  // approved GSTIN, state 27
const VP = "vendor_pending";      // GSTIN awaiting admin approval
const GSTIN_GJ = "24AAPFU0939F1ZV";
const GSTIN_MH = "27AAPFU0939F1ZV";
const VERIFIED_AT = Timestamp.fromMillis(1_760_000_000_000);
const B1 = "buyer_one";
const B2 = "buyer_two";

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
const sellerOrder = async (orderId: string, v: string) => (await db.collection("sellerOrders").doc(`${orderId}_${v}`).get()).data() as Loose;
const payable = async (v: string) => loadVendorPayableBreakdown(db, v) as Promise<Loose>;
/** The seller's own order view — exactly what the seller invoice page loads. */
const sellerView = async (v: string, orderId: string) => out(await sellerOrderRoute(
  new Request(`http://x/api/seller/orders/${orderId}`, { headers: { authorization: `Bearer ${tok(v)}` } }),
  { params: Promise.resolve({ orderId }) }));

// A body the browser could forge: none of it may reach an order placed with an addressId.
const FORGED = { customerName: "Mallory", phone: "9000000000", address: "999 Forged Lane, Mumbai, Maharashtra" };
const LEGACY = { customerName: "Legacy Buyer", phone: "9898989898", address: "1 Test Road" };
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

try {
  await clearAll();
  installRazorpayFake();
  await db.collection("settings").doc("global").set({
    commissionEnabled: true, commissionRate: 10, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  const vgRef = await db.collection("vendors").add(vendorDoc(VG, GSTIN_GJ, "Gujarat", true));
  await db.collection("vendors").add(vendorDoc(VM, GSTIN_MH, "Maharashtra", true));
  await db.collection("vendors").add(vendorDoc(VP, GSTIN_GJ, "Gujarat", false));
  await db.collection("products").doc("g18").set(live(VG, "Lamp", 1180, 18, "9405"));   // ₹1000 taxable
  await db.collection("products").doc("m5").set(live(VM, "Kurti", 1050, 5, "6204"));    // ₹1000 taxable
  await db.collection("products").doc("p18").set(live(VP, "Fan", 1180, 18, "8414"));
  await db.collection("addresses").doc("addr_b1_gj").set(address({ userEmail: `${B1}@example.com` }, "Gujarat"));
  await db.collection("addresses").doc("addr_b1_mh").set(address({ userId: B1 }, "Maharashtra"));
  await db.collection("addresses").doc("addr_b1_bad").set(address({ userEmail: `${B1}@example.com` }, "Gujarat", { pincode: "3950" }));
  await db.collection("addresses").doc("addr_b2").set(address({ userEmail: `${B2}@example.com` }, "Gujarat", { fullName: "Other Customer" }));
  await db.collection("addresses").doc("addr_b2_claims_b1").set(address({ userEmail: `${B1}@example.com`, userId: B2 }, "Gujarat"));

  // =================== AS address security ===================
  const own = await cod(B1, [{ id: "g18", qty: 2 }, { id: "m5", qty: 1 }], { addressId: "addr_b1_gj" });
  const oOwn = await getOrder(own.orderId);
  record("AS1 COD with the customer's OWN saved address: placed; the name, phone, address and GST delivery state come from the SERVER-resolved address (the forged body fields are ignored); the immutable snapshot is on the order",
    own.status === 200 && oOwn?.customerName === "Asha Patel" && oOwn?.phone === "9876543210" &&
      oOwn?.address === "12 Ring Road, Surat, Gujarat, 395001" && oOwn?.deliveryAddress?.source === "saved-address" &&
      oOwn?.deliveryAddress?.addressId === "addr_b1_gj" && oOwn?.deliveryAddress?.stateCode === "24" && !J(oOwn).includes("Mallory") && !J(oOwn).includes("Forged"),
    J({ s: own.status, name: oOwn?.customerName, addr: oOwn?.address, da: oOwn?.deliveryAddress?.stateCode }));

  const ordersBefore = (await db.collection("orders").get()).size;
  const other = await cod(B1, [{ id: "g18", qty: 1 }], { addressId: "addr_b2" });
  const claims = await cod(B1, [{ id: "g18", qty: 1 }], { addressId: "addr_b2_claims_b1" });
  const missing = await cod(B1, [{ id: "g18", qty: 1 }], { addressId: "addr_does_not_exist" });
  const badId = await cod(B1, [{ id: "g18", qty: 1 }], { addressId: "../addresses/addr_b2" });
  const notString = await cod(B1, [{ id: "g18", qty: 1 }], { addressId: { id: "addr_b1_gj" } });
  const invalid = await cod(B1, [{ id: "g18", qty: 1 }], { addressId: "addr_b1_bad" });
  const ordersAfter = (await db.collection("orders").get()).size;
  record("AS2 ANOTHER customer's address (and one whose email names this customer but whose uid is someone else's) -> 404, the same answer as a MISSING address; a malformed id -> 400; an INVALID address -> 400; NO order is created by any of them",
    other.status === 404 && claims.status === 404 && missing.status === 404 && J(other.body) === J(missing.body) &&
      badId.status === 400 && notString.status === 400 && invalid.status === 400 && ordersAfter === ordersBefore,
    J({ other: other.status, claims: claims.status, missing: missing.status, badId: badId.status, notString: notString.status, invalid: [invalid.status, invalid.body?.error], n: [ordersBefore, ordersAfter] }));

  // Idempotent retry: same key after the saved address is edited (and even
  // with another id) returns the ORIGINAL order, unchanged.
  await db.collection("addresses").doc("addr_b1_gj").update({ state: "Maharashtra", city: "Pune", pincode: "411001" });
  const retry = await cod(B1, [{ id: "g18", qty: 2 }, { id: "m5", qty: 1 }], { addressId: "addr_b1_gj" }, own.key);
  const retryOther = await cod(B1, [{ id: "g18", qty: 2 }, { id: "m5", qty: 1 }], { addressId: "addr_b1_mh" }, own.key);
  const oOwn2 = await getOrder(own.orderId);
  await db.collection("addresses").doc("addr_b1_gj").update({ state: "Gujarat", city: "Surat", pincode: "395001" });
  record("AS3 IDEMPOTENT retry still works: the same key after the saved address was edited returns the SAME order (alreadyPlaced), whose address snapshot is unchanged (Gujarat) — no second order",
    retry.status === 200 && retry.body.alreadyPlaced === true && retry.body.orderId === own.orderId && retryOther.body.orderId === own.orderId &&
      J(oOwn2.deliveryAddress) === J(oOwn.deliveryAddress) && (await db.collection("orders").get()).size === ordersAfter,
    J({ retry: [retry.status, retry.body.alreadyPlaced], same: J(oOwn2.deliveryAddress) === J(oOwn.deliveryAddress) }));

  // ONLINE: snapshot on the intent; the address is edited after the intent; finalisation uses the intent copy.
  await db.collection("users").doc(B1).set({ email: `${B1}@example.com`, rewardPoints: 0 }, { merge: true });
  const createsBefore = control.calls.ordersCreate;
  const intentForged = await out(await createOrderRoute(post("http://x/api/create-order", { ...FORGED, addressId: "addr_b2", items: [{ id: "g18", qty: 1 }] }, tok(B1))));
  const intentCount0 = (await db.collection("paymentIntents").get()).size;
  record("AS4 ONLINE with another customer's address -> 404 BEFORE any Razorpay order, points hold or payment intent exists",
    intentForged.status === 404 && control.calls.ordersCreate === createsBefore && intentCount0 === 0, J({ s: intentForged.status, creates: control.calls.ordersCreate - createsBefore, intents: intentCount0 }));
  const ci = await out(await createOrderRoute(post("http://x/api/create-order", { ...FORGED, addressId: "addr_b1_mh", items: [{ id: "g18", qty: 1 }] }, tok(B1))));
  const rzpOrderId = String(ci.body.id);
  const intent = (await db.collection("paymentIntents").doc(rzpOrderId).get()).data() as Loose;
  await db.collection("addresses").doc("addr_b1_mh").update({ state: "Gujarat", city: "Surat", fullName: "Edited Later", addressLine1: "77 Changed Street" });
  rzpPayments.set("pay_OT1", { id: "pay_OT1", order_id: rzpOrderId, amount: Number(ci.body.amount), currency: "INR", status: "captured" });
  const fin = await finalizeWeb(B1, rzpOrderId, "pay_OT1");
  const oOnline = await getOrder(fin.body.orderId);
  record("AS5 ONLINE: the validated address id + immutable snapshot are stored on the payment intent; the saved address is EDITED after the intent; finalisation builds the order from the INTENT's copy (Maharashtra, original name / street), never re-reading the address",
    ci.status === 200 && intent?.deliveryAddress?.addressId === "addr_b1_mh" && intent?.deliveryAddress?.stateCode === "27" && intent?.customerName === "Asha Patel" &&
      fin.status === 200 && oOnline?.deliveryAddress?.stateCode === "27" && oOnline?.deliveryAddress?.fullName === "Asha Patel" &&
      oOnline?.customerName === "Asha Patel" && oOnline?.address?.startsWith("12 Ring Road") && J(oOnline?.deliveryAddress) === J(intent?.deliveryAddress),
    J({ ci: ci.status, intentState: intent?.deliveryAddress?.stateCode, fin: fin.status, orderState: oOnline?.deliveryAddress?.stateCode, name: oOnline?.customerName }));

  const legacy = await out(await webPlaceOrder(post("http://x/api/place-order", { ...LEGACY, paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey: `legacy${Date.now()}`, items: [{ id: "g18", qty: 1 }] }, tok(B1))));
  const oLegacy = await getOrder(legacy.body.orderId);
  const legacyBad = await out(await webPlaceOrder(post("http://x/api/place-order", { ...LEGACY, phone: "123", paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey: `legacyb${Date.now()}`, items: [{ id: "g18", qty: 1 }] }, tok(B1))));
  record("AS6 LEGACY checkout (no addressId, a page loaded before this change): still placed with the typed fields exactly as validated before (a bad phone still 400), but with NO validated delivery address",
    legacy.status === 200 && oLegacy?.customerName === "Legacy Buyer" && oLegacy?.deliveryAddress === undefined && legacyBad.status === 400,
    J({ s: legacy.status, da: oLegacy?.deliveryAddress, bad: legacyBad.status }));

  // =================== SN immutable snapshot at confirmation ===================
  const c1 = await confirm(own.orderId);
  const snap1 = (await getOrder(own.orderId)).taxSnapshot as Loose;
  const sg = snap1?.sellers?.[VG];
  const sm = snap1?.sellers?.[VM];
  const orderJson = J(await getOrder(own.orderId));
  record("SN1 confirmation freezes per seller: the ADMIN-APPROVED GSTIN, GST status, verification status + time, registration state from the GSTIN (24 Gujarat / 27 Maharashtra); per line taxable value, GST rate and GST amount; the validated delivery state (24, pincode); the TCS classification; the snapshot time — and NO admin identity on the customer-readable order",
    c1.status === 200 && sg?.gstin === GSTIN_GJ && sg?.gstEvidence?.status === "approved" && sg?.gstEvidence?.stateCode === "24" && sg?.gstEvidence?.stateName === "Gujarat" &&
      sg?.gstEvidence?.taxVerificationStatus === "VERIFIED" && sg?.gstEvidence?.verifiedAt?.toMillis?.() === VERIFIED_AT.toMillis() &&
      sm?.gstin === GSTIN_MH && sm?.gstEvidence?.stateCode === "27" &&
      snap1?.delivery?.status === "validated" && snap1?.delivery?.stateCode === "24" && snap1?.delivery?.pincode === "395001" &&
      snap1?.items?.[0]?.taxableValue === 2000 && snap1?.items?.[0]?.gstRate === 18 && snap1?.items?.[0]?.gstAmount === 360 &&
      snap1?.items?.[1]?.taxableValue === 1000 && snap1?.items?.[1]?.gstRate === 5 && snap1?.items?.[1]?.gstAmount === 50 &&
      snap1?.capturedAt?.toMillis?.() > 0 && !orderJson.includes(ADMIN_EMAIL),
    J({ c: c1.status, sg: sg && [sg.gstin, sg.gstEvidence?.status, sg.gstEvidence?.stateCode], sm: sm && [sm.gstin, sm.gstEvidence?.stateCode], d: snap1?.delivery, items: snap1?.items?.map((i: Loose) => [i.taxableValue, i.gstRate, i.gstAmount]) }));
  record("SN2 TCS classification frozen per seller: Gujarat seller -> Gujarat delivery INTRA-STATE (CGST 0.25% + SGST 0.25%); Maharashtra seller -> Gujarat delivery INTER-STATE (IGST 0.5%)",
    sg?.tcs?.status === "classified" && sg?.tcs?.supplyType === "intra-state" && J(sg?.tcs?.components) === J({ cgst: 0.0025, sgst: 0.0025 }) &&
      sm?.tcs?.status === "classified" && sm?.tcs?.supplyType === "inter-state" && J(sm?.tcs?.components) === J({ igst: 0.005 }),
    J({ g: sg?.tcs, m: sm?.tcs }));

  // The seller later edits their tax profile (state changes, approval resets) and the customer edits the address.
  await vgRef.update({ "taxProfile.gstin": GSTIN_MH, "taxProfile.gstRegistrationState": "Maharashtra", taxVerificationStatus: "PENDING" });
  await db.collection("addresses").doc("addr_b1_gj").update({ state: "Maharashtra" });
  const snap2 = (await getOrder(own.orderId)).taxSnapshot;
  // Invoices read the frozen GSTIN — checked WHILE the seller's live profile holds a different, unapproved one.
  const invG = await sellerView(VG, own.orderId);
  const invM = await sellerView(VM, own.orderId);
  record("IN1 seller INVOICE GSTIN comes from the immutable snapshot: with the seller's CURRENT profile edited to another (unapproved) GSTIN, their invoice still shows the GSTIN approved at confirmation (24…); each seller sees only their own (Maharashtra seller 27…, never the other's)",
    invG.status === 200 && invG.body.order?.sellerGstin === GSTIN_GJ && invM.status === 200 && invM.body.order?.sellerGstin === GSTIN_MH &&
      !J(invM.body).includes(GSTIN_GJ),
    J({ g: [invG.status, invG.body.order?.sellerGstin], m: [invM.status, invM.body.order?.sellerGstin] }));
  record("SN3 the snapshot NEVER changes afterwards: a later seller GST-profile edit and a later customer address edit leave the order's tax snapshot byte-identical",
    J(snap2) === J(snap1) && (await getOrder(own.orderId)).deliveryAddress?.stateCode === "24");
  await vgRef.update({ "taxProfile.gstin": GSTIN_GJ, "taxProfile.gstRegistrationState": "Gujarat", taxVerificationStatus: "VERIFIED" });
  await db.collection("addresses").doc("addr_b1_gj").update({ state: "Gujarat" });

  const pend = await cod(B1, [{ id: "p18", qty: 1 }], { addressId: "addr_b1_gj" });
  await confirm(pend.orderId);
  const sp = (await getOrder(pend.orderId)).taxSnapshot?.sellers?.[VP];
  await confirm(legacy.body.orderId);
  const sl = (await getOrder(legacy.body.orderId)).taxSnapshot as Loose;
  record("SN4 evidence missing is recorded, not guessed: a seller whose GST is NOT approved -> no GSTIN used (\"\"), TCS pending-review (seller-gst-not-approved); a legacy order with no validated address -> delivery missing, TCS pending-review (delivery-state-missing)",
    sp?.gstin === "" && sp?.gstEvidence?.status === "not-approved" && sp?.tcs?.status === "pending-review" && sp?.tcs?.reason === "seller-gst-not-approved" && sp?.tcs?.components === null &&
      sl?.delivery?.status === "missing" && sl?.sellers?.[VG]?.tcs?.status === "pending-review" && sl?.sellers?.[VG]?.tcs?.reason === "delivery-state-missing",
    J({ sp: sp && [sp.gstin, sp.gstEvidence?.status, sp.tcs?.reason], legacy: sl?.sellers?.[VG]?.tcs?.reason }));

  // =================== TS TCS at settlement, refunds, payouts ===================
  await deliver(own.orderId, new Date(Date.now() - 40 * DAY));
  const p0g = await payable(VG); // delivered, not yet settled
  const p0m = await payable(VM);
  const set1 = await settleOrderCommission(db, own.orderId, new Date());
  const led1 = await ledgerOf(own.orderId);
  const lg = led1.find((l) => l.kind === "commission" && l.vendorId === VG);
  const lm = led1.find((l) => l.kind === "commission" && l.vendorId === VM);
  const sog = await sellerOrder(own.orderId, VG);
  const p1g = await payable(VG);
  const p1m = await payable(VM);
  const sumParts = (c: Loose) => Math.round(Object.values(c ?? {}).reduce((a: number, b: Loose) => a + Number(b), 0) * 100) / 100;
  record("TS1 SETTLEMENT records the TCS components on the ledger: Gujarat seller (2 × ₹1180 incl. 18% -> base ₹2000) CGST ₹5.00 + SGST ₹5.00 = ₹10.00; Maharashtra seller (₹1050 incl. 5% -> base ₹1000) IGST ₹5.00; components reconcile to the total; mirrored on the seller record; separate from commission (₹0, 0% period) and from GST on commission",
    set1.settled === true && lg?.tcs?.status === "recorded" && lg?.tcs?.basicAmount === 2000 && lg?.tcs?.amount === 10 &&
      J(lg?.tcs?.components) === J({ cgst: 5, sgst: 5 }) && lg?.tcs?.supplyType === "intra-state" &&
      lm?.tcs?.basicAmount === 1000 && lm?.tcs?.amount === 5 && J(lm?.tcs?.components) === J({ igst: 5 }) && lm?.tcs?.supplyType === "inter-state" &&
      sumParts(lg?.tcs?.components) === lg?.tcs?.amount && sumParts(lm?.tcs?.components) === lm?.tcs?.amount &&
      lg?.amount === 0 && lg?.gstOnCommission?.gst === 0 && J(sog?.tcsSettlement?.components) === J({ cgst: 5, sgst: 5 }),
    J({ g: lg?.tcs, m: lm?.tcs, so: sog?.tcsSettlement }));
  record("TS2 PAYOUT: the payable falls by exactly the TCS (₹10 / ₹5) and nothing else; TCS is not commission",
    p1g.tcs === 10 && p1m.tcs === 5 && p1g.commission === 0 && Math.round((p0g.adjustedEarnings - p1g.adjustedEarnings) * 100) === 1000 &&
      Math.round((p0m.adjustedEarnings - p1m.adjustedEarnings) * 100) === 500,
    J({ g: [p0g.adjustedEarnings, p1g.adjustedEarnings, p1g.tcs], m: [p0m.adjustedEarnings, p1m.adjustedEarnings, p1m.tcs] }));

  // The seller later moves state (new approved GSTIN): refunds still use the ORIGINAL heads.
  await vgRef.update({ "taxProfile.gstin": GSTIN_MH, "taxProfile.gstRegistrationState": "Maharashtra", taxVerificationStatus: "VERIFIED" });
  const ir1 = await refundPendingReturn(own.orderId, "g18", 1);
  await toRefunded(ir1);
  await reverseOrderCommission(db, own.orderId, { trigger: "admin-reconcile", actorUid: "admin_t" });
  const led2 = await ledgerOf(own.orderId);
  const rev1 = led2.filter((l) => l.kind === "reversal" && l.vendorId === VG);
  const p2g = await payable(VG);
  record("TS3 PARTIAL refund (1 of 2 units) reverses the ORIGINAL heads from the immutable snapshot — CGST ₹2.50 + SGST ₹2.50 = ₹5.00 — even though the seller's CURRENT approved GSTIN is now in another state (never re-classified as IGST); net TCS ₹5",
    rev1.length === 1 && rev1[0].tcs?.amount === 5 && J(rev1[0].tcs?.components) === J({ cgst: 2.5, sgst: 2.5 }) && rev1[0].tcs?.supplyType === "intra-state" &&
      rev1[0].tcs?.basicAmount === 1000 && p2g.tcs === 5,
    J({ rev: rev1.map((r) => r.tcs), net: p2g.tcs }));

  const ir2 = await refundPendingReturn(own.orderId, "g18", 1);
  await toRefunded(ir2);
  await reverseOrderCommission(db, own.orderId, { trigger: "admin-reconcile", actorUid: "admin_t" });
  const again = await reverseOrderCommission(db, own.orderId, { trigger: "admin-reconcile", actorUid: "admin_t" });
  const led3 = await ledgerOf(own.orderId);
  const revAll = led3.filter((l) => l.kind === "reversal" && l.vendorId === VG);
  const settledG = led3.find((l) => l.kind === "commission" && l.vendorId === VG);
  const reversedParts = revAll.reduce((acc: Loose, r) => { for (const [h, v] of Object.entries(r.tcs?.components ?? {})) acc[h] = Math.round(((acc[h] ?? 0) + Number(v)) * 100) / 100; return acc; }, {});
  const so3 = await sellerOrder(own.orderId, VG);
  const p3g = await payable(VG);
  record("TS4 FULL refund (the second unit): reversals total exactly what was recorded per head (CGST ₹5.00, SGST ₹5.00 — never more); a DUPLICATE reversal run reverses nothing; the settlement entry is unchanged; net TCS ₹0 and the payout maths agree",
    revAll.length === 2 && J(reversedParts) === J({ cgst: 5, sgst: 5 }) && again.reversed === false && J(settledG) === J(lg) &&
      so3?.tcsReversedTotal === 10 && p3g.tcs === 0,
    J({ n: revAll.length, parts: reversedParts, again: again.reason, so: so3?.tcsReversedTotal, net: p3g.tcs }));
  await vgRef.update({ "taxProfile.gstin": GSTIN_GJ, "taxProfile.gstRegistrationState": "Gujarat" });

  await deliver(pend.orderId, new Date(Date.now() - 40 * DAY));
  const p0p = await payable(VP);
  await settleOrderCommission(db, pend.orderId, new Date());
  const lp = (await ledgerOf(pend.orderId)).find((l) => l.kind === "commission");
  const p1p = await payable(VP);
  record("TS5 MISSING GST evidence (seller not approved): TCS is NOT guessed — status pending-review with the reason and the ₹1000 base kept for review, ₹0 deducted, no components",
    lp?.tcs?.status === "pending-review" && lp?.tcs?.reason === "seller-gst-not-approved" && lp?.tcs?.amount === 0 && lp?.tcs?.basicAmount === 1000 &&
      lp?.tcs?.components === null && p1p.tcs === 0 && p1p.adjustedEarnings === p0p.adjustedEarnings,
    J({ tcs: lp?.tcs, pay: [p0p.adjustedEarnings, p1p.adjustedEarnings] }));

  await deliver(legacy.body.orderId, new Date(Date.now() - 40 * DAY));
  await settleOrderCommission(db, legacy.body.orderId, new Date());
  const ll = (await ledgerOf(legacy.body.orderId)).find((l) => l.kind === "commission");
  record("TS6 MISSING delivery-state evidence (legacy request): pending-review (delivery-state-missing), ₹0 deducted",
    ll?.tcs?.status === "pending-review" && ll?.tcs?.reason === "delivery-state-missing" && ll?.tcs?.amount === 0, J(ll?.tcs));

  // Legacy orders: stamped with the seller-charges policy before classification existed, and fully historical.
  const stampedOld = "legacy_stamped";
  const histOld = "legacy_historical";
  for (const [id, stamp] of [[stampedOld, sellerChargesStamp()], [histOld, {}]] as const) {
    await db.collection("orders").doc(id).set({
      userId: B1, vendorIds: [VG], items: [{ id: "g18", vendorId: VG, price: 1180, qty: 1, name: "Lamp" }], total: 1180, finalTotal: 1180,
      deliveryCost: 49, freeDeliveryApplied: true, status: "Delivered", paymentStatus: "Paid", paymentMethod: "COD",
      deliveredAt: Timestamp.fromMillis(Date.now() - 40 * DAY), createdAt: Timestamp.fromMillis(Date.now() - 45 * DAY),
      commissionStatus: "pending", commissionTerms: (await getOrder(own.orderId)).commissionTerms, ...stamp,
      taxSnapshot: { capturedAt: Timestamp.fromMillis(Date.now() - 44 * DAY), totalGst: 180,
        items: [{ productId: "g18", vendorId: VG, name: "Lamp", qty: 1, gstRate: 18, hsn: "9405", grossValue: 1180, taxableValue: 1000, gstAmount: 180 }],
        sellers: { [VG]: { gstStatus: "REGISTERED", gstin: GSTIN_GJ } } },
    });
    await db.collection("sellerOrders").doc(`${id}_${VG}`).set({ orderId: id, vendorId: VG, vendorSubtotal: 1180, vendorCommission: 0, vendorEarning: 1180, sellerDeliveryCharge: 49 });
  }
  await settleOrderCommission(db, stampedOld, new Date());
  await settleOrderCommission(db, histOld, new Date());
  const lso = (await ledgerOf(stampedOld)).find((l) => l.kind === "commission");
  const lho = (await ledgerOf(histOld)).find((l) => l.kind === "commission");
  for (const id of [stampedOld, histOld]) await db.collection("orders").doc(id).update({ status: "Delivered" });
  const invLegacy = await sellerView(VG, histOld);
  record("IN2 a LEGACY order whose snapshot predates approval evidence (GSTIN recorded but not provably approved) -> the seller invoice gets no GSTIN (null, shown \"-\"), never the seller's current profile",
    invLegacy.status === 200 && invLegacy.body.order?.sellerGstin === null && !J(invLegacy.body).includes(GSTIN_MH),
    J({ s: invLegacy.status, g: invLegacy.body.order?.sellerGstin }));
  record("TS7 LEGACY orders behave safely: a stamped order confirmed before the classification existed -> pending-review (classification-missing), ₹0, never a guessed head; a fully historical (unstamped) order -> no TCS at all, as before",
    lso?.tcs?.status === "pending-review" && lso?.tcs?.reason === "classification-missing" && lso?.tcs?.amount === 0 && lho && lho.tcs === null,
    J({ stamped: lso?.tcs, hist: lho?.tcs }));

  // Rules-level guard is covered by the rules suite; here: the server never trusts a client stateCode.
  const forgedState = await cod(B1, [{ id: "g18", qty: 1 }], { addressId: "addr_b1_gj", deliveryAddress: { source: "saved-address", addressId: "x", state: "Kerala", stateCode: "32" }, stateCode: "32" });
  const oForged = await getOrder(forgedState.orderId);
  record("TS8 a client-supplied delivery snapshot / state code is ignored: the order's state is the server's (24 Gujarat), not the forged 32",
    forgedState.status === 200 && oForged?.deliveryAddress?.stateCode === "24" && oForged?.deliveryAddress?.addressId === "addr_b1_gj", J(oForged?.deliveryAddress));
} catch (error) {
  console.error(error);
  record("harness completed without an exception", false, String((error as Error)?.stack || error));
}
try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
if (outbound.length) console.log("blocked outbound:", outbound);
process.exit(failed || outbound.length ? 1 : 0);
