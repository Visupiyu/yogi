/*
 * LOCAL-ONLY emulator harness — PR #23 R1: MOBILE Combo invoice GST.
 *
 * A mobile order line stores the CART document's id in `id` and the product's
 * id in `productId` (app/api/mobile/place-order, app/api/mobile/
 * create-payment-order -> lib/mobileOnlineOrder). confirm-order's invoice
 * snapshot looked a line up by `id`, so a mobile Combo line found no product
 * and got the 0% default while orderTaxPrivate (by productId) had the right
 * rate. A Combo line is now matched by its real product id and takes the
 * Combo's strictly resolved declaration — the same values orderTaxPrivate
 * records.
 *
 * Orders are created through the REAL routes: mobile COD
 * (app/api/mobile/place-order) and mobile online (app/api/mobile/
 * create-payment-order, then lib/mobileOnlineOrder finalizeMobileOnlineOrder —
 * what app/api/mobile/finalize-payment and the webhook call once Razorpay has
 * verified a CAPTURED payment; the `razorpay` package is the local fake), then
 * confirmed through the REAL app/api/confirm-order.
 *
 * Proves:
 *   M1  mobile COD Combo (cart id != product id), valid private record:
 *       taxSnapshot = Combo rate / HSN, productId = the product; agrees with
 *       orderTaxPrivate
 *   M2  the same through mobile ONLINE (captured payment finalized)
 *   M3  a valid declared 0% Combo is recorded as 0% (a declared slab, not a
 *       default) and agrees
 *   M4  missing private record with no usable legacy rate -> 409
 *       COMBO_TAX_UNRESOLVED, nothing written (no counter, sellerOrders,
 *       snapshot, stock, notification)
 *   M5  malformed private record -> 409, nothing written (mobile online, paid)
 *   M6  mixed mobile order: the Combo line gets its rate, the single line is
 *       snapshotted exactly as before
 *   M7  web Combo and web / mobile single-product snapshots unchanged
 *   M8  historical confirmed order not re-snapshotted
 *
 * Firestore EMULATOR only (demo-* project); no network. The purchase gate is
 * opened inside this process only; both switches end OFF.
 *
 * Run:  npm test -- combo-invoice-tax-mobile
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
const { POST: mobilePlaceOrder } = await import("../../../app/api/mobile/place-order/route.ts");
const { POST: mobileCreatePaymentOrder } = await import("../../../app/api/mobile/create-payment-order/route.ts");
const { finalizeMobileOnlineOrder } = await import("../../../lib/mobileOnlineOrder.ts");
const { POST: confirmRoute } = await import("../../../app/api/confirm-order/route.ts");
const { computeLineTaxSnapshot } = await import("../../../lib/sellerTax.ts");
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
const OTAX = ct.ORDER_TAX_PRIVATE_COLLECTION;
const OCI = ct.ORDER_COMBO_ITEMS_PRIVATE_COLLECTION;
const WATCHED = ["orders", "sellerOrders", "counters", "products", TAX, OTAX, OCI, "notifications", "deliveryJobs", "orderEmails", "paymentIntents"];
const COLLECTIONS = [...WATCHED, "cart", "coupons", "couponRedemptions", "rateLimits", "settings", "users", "rewardTransactions",
  "unmatchedPayments", "vendors", "vendors_public", "audit_logs", "adminLogs", "orderConfirmationHolds"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }
async function dump(): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const name of WATCHED) {
    const snap = await db.collection(name).get();
    out[name] = snap.docs.map((d) => [d.id, d.updateTime.toMillis(), d.data()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }
  return J(out);
}

const VENDOR = "vendor_r1";
const ADMIN_UID = "admin_r1";
const ID1 = "i_00000000000000e1";
const ID2 = "i_00000000000000e2";
const T0 = Timestamp.fromMillis(1_700_000_000_000);
const LIVE = { active: true, approved: true, approvalStatus: "approved", archived: false, vendorId: VENDOR, vendorName: "R1 Traders", sales: 0 };
const STORED_ITEMS = [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }];
const combo = (title: string, extra: Record<string, unknown> = {}) => ({
  ...LIVE, title, name: title, sellingPrice: 999, mrp: 1499, stock: 30, thumbnail: "https://x/c.jpg", listingType: "set", setContents: STORED_ITEMS, ...extra,
});
const single = (title: string, extra: Record<string, unknown> = {}) => ({
  ...LIVE, title, name: title, sellingPrice: 799, mrp: 999, stock: 30, thumbnail: "https://x/s.jpg", gstRate: 18, hsn: "9405", ...extra,
});
const taxDoc = (rate: number, hsn = "6204"): Loose => ({
  vendorId: VENDOR, combo: { hsn, gstRate: rate },
  items: {
    [ID1]: { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
    [ID2]: { hsn: "6203", gstRate: 12, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
  },
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T0 },
  updatedAt: T0,
});

function req(url: string, body: unknown, uid: string, email = `${uid}@example.com`) {
  return new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer test:${uid}:${email}:true`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
const out = async (res: Response) => ({ status: res.status, body: (await res.json().catch(() => ({}))) as Loose });
const BODY = { customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road" };
let n = 0;
const key = () => `r1key${++n}x${Date.now()}`;
async function setCart(uid: string, lines: Record<string, unknown>[]) {
  for (const d of (await db.collection("cart").where("userId", "==", uid).get()).docs) await d.ref.delete();
  for (const l of lines) await db.collection("cart").add({ userId: uid, savedForLater: false, quantity: 1, name: "x", price: 1, ...l });
}
async function mobileCod(uid: string, lines: Record<string, unknown>[]) {
  await setCart(uid, lines);
  const idempotencyKey = key();
  const r = await out(await mobilePlaceOrder(req("http://x/api/mobile/place-order", { ...BODY, deliverySlot: "", idempotencyKey }, uid)));
  return { ...r, orderId: `${uid}_${idempotencyKey}` };
}
let pay = 0;
async function mobileOnline(uid: string, lines: Record<string, unknown>[]) {
  await setCart(uid, lines);
  control.reset();
  const r = await out(await mobileCreatePaymentOrder(req("http://x/api/mobile/create-payment-order", { ...BODY, deliverySlot: "" }, uid)));
  if (r.status !== 200) return { ...r, orderId: "" };
  const intent = (await db.collection("paymentIntents").doc(r.body.razorpayOrderId).get()).data() as Loose;
  const fin = await finalizeMobileOnlineOrder({
    razorpayPaymentId: `pay_r1_${++pay}`, razorpayOrderId: r.body.razorpayOrderId, intent,
    capturedAmountPaise: intent.expectedAmountPaise, source: "mobile-app",
  }) as Loose;
  return { status: 200, body: fin, orderId: (fin?.orderId as string) || "" };
}
async function webCod(uid: string, items: unknown[]) {
  const idempotencyKey = key();
  const r = await out(await webPlaceOrder(req("http://x/api/place-order", { ...BODY, paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey, items }, uid)));
  return { ...r, orderId: `${uid}_${idempotencyKey}` };
}
const confirm = async (orderId: string) => out(await confirmRoute(req("http://x/api/confirm-order", { orderId }, ADMIN_UID, ADMIN_EMAIL)));
const getOrder = async (id: string) => (await db.collection("orders").doc(id).get()).data() as Loose;
const getOtax = async (id: string) => { const s = await db.collection(OTAX).doc(id).get(); return s.exists ? (s.data() as Loose) : null; };
const strip = (l: Loose) => ({ gstRate: l?.gstRate, hsn: l?.hsn, grossValue: l?.grossValue, taxableValue: l?.taxableValue, gstAmount: l?.gstAmount });
const expectLine = (price: number, qty: number, rate: number, hsn: string) => strip(computeLineTaxSnapshot(price, qty, rate, hsn));

/** The confirmed order's Combo line: snapshot == resolved Combo rate / HSN, productId == the product, orderTaxPrivate agrees. */
async function comboLineAgrees(orderId: string, lineIndex: number, productId: string, rate: number, hsn: string) {
  const o = await getOrder(orderId), ot = await getOtax(orderId);
  const it = o?.items?.[lineIndex];
  const snap = o?.taxSnapshot?.items?.[lineIndex];
  const otLine = (ot?.lines || []).find((l: Loose) => l.lineIndex === lineIndex);
  const ok = !!snap && J(strip(snap)) === J(expectLine(Number(it.price), Number(it.qty), rate, hsn)) && snap.productId === productId &&
    otLine?.comboGstRate === rate && otLine?.comboHsn === hsn && otLine.comboGstRate === snap.gstRate && otLine.comboHsn === snap.hsn;
  return { ok, detail: J({ lineId: it?.id, productId: it?.productId, snap: strip(snap), snapPid: snap?.productId, ot: otLine && { r: otLine.comboGstRate, h: otLine.comboHsn } }) };
}

try {
  await clearAll();
  await db.collection("settings").doc("global").set({
    commissionEnabled: false, commissionRate: 0, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  await db.collection("vendors").add({ uid: VENDOR, status: "Approved", kycStatus: "Approved", businessName: "R1 Traders",
    taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" }, taxVerificationStatus: "VERIFIED" });
  const put = (id: string, d: Record<string, unknown>, tax?: unknown) => Promise.all([
    db.collection("products").doc(id).set(d), tax === undefined ? null : db.collection(TAX).doc(id).set(tax as Loose),
  ]);
  await put("c_valid", combo("Valid Combo"), taxDoc(12, "6204"));
  await put("c_zero", combo("Zero Combo"), taxDoc(0, "4901"));
  await put("c_missing", combo("No Record Combo"));
  await put("c_bad", combo("Malformed Combo"), (() => { const d = taxDoc(12); delete d.combo.gstRate; return d; })());
  await put("s_lamp", single("Brass Lamp"));
  process.env[GATE] = "true";

  // ---- M1 mobile COD ----
  const m1 = await mobileCod("buyer_r1a", [{ productId: "c_valid", quantity: 2 }]);
  const o1 = await getOrder(m1.orderId);
  const c1 = await confirm(m1.orderId);
  const a1 = await comboLineAgrees(m1.orderId, 0, "c_valid", 12, "6204");
  record("M1 mobile COD Combo (line id = cart document, productId = the Combo): confirmed; taxSnapshot carries the Combo-level 12% / 6204 and the real product id — never 0% — and agrees with orderTaxPrivate",
    m1.status === 200 && o1?.items?.[0]?.id !== "c_valid" && o1?.items?.[0]?.productId === "c_valid" && c1.status === 200 && a1.ok,
    `${m1.status}/${c1.status} ${a1.detail}`);

  // ---- M2 mobile online (captured, finalized) ----
  const m2 = await mobileOnline("buyer_r1b", [{ productId: "c_valid", quantity: 1 }]);
  const o2 = await getOrder(m2.orderId);
  const c2 = await confirm(m2.orderId);
  const a2 = await comboLineAgrees(m2.orderId, 0, "c_valid", 12, "6204");
  record("M2 mobile ONLINE Combo (captured payment finalized, paymentStatus Paid): confirmed with 12% / 6204 on the snapshot, matching orderTaxPrivate",
    !!m2.orderId && o2?.paymentStatus === "Paid" && o2?.items?.[0]?.id !== "c_valid" && c2.status === 200 && a2.ok,
    `${m2.status}/${c2.status} pay=${o2?.paymentStatus} ${a2.detail}`);

  // ---- M3 declared 0% ----
  const m3 = await mobileCod("buyer_r1c", [{ productId: "c_zero", quantity: 1 }]);
  const c3 = await confirm(m3.orderId);
  const a3 = await comboLineAgrees(m3.orderId, 0, "c_zero", 0, "4901");
  record("M3 a Combo with a valid DECLARED 0% rate (a supported slab) is confirmed at 0% with its HSN, agreeing with orderTaxPrivate — 0% only because it was declared",
    m3.status === 200 && c3.status === 200 && a3.ok, `${c3.status} ${a3.detail}`);

  // ---- M4 missing private record (no legacy rate) ----
  const m4 = await mobileCod("buyer_r1d", [{ productId: "c_missing", quantity: 1 }]);
  const b4 = await dump();
  const c4 = await confirm(m4.orderId);
  const o4 = await getOrder(m4.orderId);
  record("M4 mobile Combo with NO private tax record and no legacy rate: 409 COMBO_TAX_UNRESOLVED naming the product; order stays Pending with no snapshot; NOTHING written (no invoice / shipment counter, sellerOrders, stock, notification)",
    m4.status === 200 && c4.status === 409 && c4.body.code === "COMBO_TAX_UNRESOLVED" && J(c4.body.productIds) === J(["c_missing"]) &&
      o4.status === "Pending" && !("taxSnapshot" in o4) && (await dump()) === b4,
    `${m4.status}/${c4.status} ${J(c4.body)}`);

  // ---- M5 malformed private record, mobile ONLINE (paid) ----
  const m5 = await mobileOnline("buyer_r1e", [{ productId: "c_bad", quantity: 1 }]);
  const b5 = await dump();
  const c5 = await confirm(m5.orderId);
  const o5 = await getOrder(m5.orderId);
  record("M5 PAID mobile online Combo with a MALFORMED private record: 409 COMBO_TAX_UNRESOLVED; Pending, paymentStatus still Paid, no snapshot; nothing written",
    !!m5.orderId && c5.status === 409 && c5.body.code === "COMBO_TAX_UNRESOLVED" && o5.status === "Pending" && o5.paymentStatus === "Paid" &&
      !("taxSnapshot" in o5) && (await dump()) === b5, `${c5.status} ${J(c5.body)}`);

  // ---- M6 mixed mobile order ----
  const m6 = await mobileCod("buyer_r1f", [{ productId: "c_valid", quantity: 1 }, { productId: "s_lamp", quantity: 1 }]);
  const o6 = await getOrder(m6.orderId);
  const c6 = await confirm(m6.orderId);
  const o6c = await getOrder(m6.orderId);
  const ci = (o6?.items || []).findIndex((i: Loose) => i.productId === "c_valid");
  const si = (o6?.items || []).findIndex((i: Loose) => i.productId === "s_lamp");
  const a6 = ci >= 0 ? await comboLineAgrees(m6.orderId, ci, "c_valid", 12, "6204") : { ok: false, detail: "no combo line" };
  const s6 = o6c?.taxSnapshot?.items?.[si];
  // The single line keeps the EXISTING lookup (by `id`, the cart document): unchanged by this fix.
  const singleUnchanged = !!s6 && s6.productId === o6.items[si].id && J(strip(s6)) === J(expectLine(Number(o6.items[si].price), 1, 0, ""));
  record("M6 mixed mobile order: the Combo line gets 12% / 6204 (agreeing with orderTaxPrivate); the single-product line is snapshotted EXACTLY as before this fix (existing lookup by line id — see report: pre-existing mobile single-product finding)",
    c6.status === 200 && a6.ok && singleUnchanged, `${c6.status} combo=${a6.detail} single=${J(s6 && { pid: s6.productId, ...strip(s6) })}`);

  // ---- M7 web paths unchanged ----
  const w = await webCod("buyer_r1g", [{ id: "c_valid", qty: 1 }, { id: "s_lamp", qty: 1 }]);
  const cw = await confirm(w.orderId);
  const ow = await getOrder(w.orderId);
  const wci = ow.items.findIndex((i: Loose) => i.id === "c_valid");
  const wsi = ow.items.findIndex((i: Loose) => i.id === "s_lamp");
  const aw = await comboLineAgrees(w.orderId, wci, "c_valid", 12, "6204");
  const ws = ow.taxSnapshot.items[wsi];
  record("M7 web order (line id = product id): Combo 12% / 6204 and single product 18% / 9405 from its own fields — both exactly as before",
    w.status === 200 && cw.status === 200 && aw.ok && ws.productId === "s_lamp" && J(strip(ws)) === J(expectLine(Number(ow.items[wsi].price), 1, 18, "9405")),
    `${w.status}/${cw.status} ${aw.detail} single=${J(strip(ws))}`);

  // ---- M8 historical confirmed order ----
  const hist = { capturedAt: T0, totalGst: 0, items: [{ productId: "cart_old", gstRate: 0, hsn: "", grossValue: 999, taxableValue: 999, gstAmount: 0 }], sellers: {} };
  await db.collection("orders").doc("o_hist_r1").set({ userId: "buyer_old", status: "Confirmed", paymentMethod: "COD", paymentStatus: "Pending",
    items: [{ id: "cart_old", productId: "c_valid", name: "Valid Combo", price: 999, qty: 1, vendorId: VENDOR, listingType: "set",
      setContents: [{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }] }], total: 999, finalTotal: 999, taxSnapshot: hist, createdAt: T0 });
  const bh = await dump();
  const ch = await confirm("o_hist_r1");
  record("M8 a historical CONFIRMED mobile Combo order (old 0% snapshot) is never re-snapshotted or rewritten",
    ch.status === 200 && ch.body.alreadyConfirmed === true && (await dump()) === bh && J((await getOrder("o_hist_r1")).taxSnapshot) === J(hist),
    `${ch.status} ${J(ch.body)}`);

  record("NET no request left this machine", outbound.length === 0, J(outbound));
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

delete process.env[GATE];
try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
