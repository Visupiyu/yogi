/*
 * LOCAL-ONLY emulator harness — PR #23 R2: a DELETED Combo must never be
 * invoiced as a single product (0% GST) by app/api/confirm-order.
 *
 * Every order path copies `listingType: "set"` onto a Combo line from the
 * product it read on the server (lib/products/setContents
 * setSnapshotForOrderLine: lib/orderPricing for the web, app/api/place-order,
 * app/api/mobile/place-order, app/api/mobile/create-payment-order ->
 * lib/mobileOnlineOrder). The order document is server-written only
 * (firestore.rules: create false; no customer / seller update branch). So the
 * stored line — never the request — says the product was a Combo. A line so
 * marked whose product is gone refuses the WHOLE confirmation, before any
 * write, with 409 COMBO_PRODUCT_MISSING.
 *
 * Proves:
 *   A  a deleted Combo (web line, mobile-style line with productId, a set line
 *      with no product id) is refused 409 COMBO_PRODUCT_MISSING
 *   B  no tax snapshot (so no 0% line) and the order stays Pending
 *   C  nothing changes on refusal (orders, sellerOrders, counters, products,
 *      tax records, notifications, ...)
 *   D  a mixed order (existing single + deleted Combo) is refused whole
 *   R  restoring the product lets the same order confirm on retry
 *   E  an existing valid Combo still confirms with the strict resolver's rate
 *   F  an existing single product confirms exactly as before
 *   G  a deleted SINGLE product (no listingType on its line) keeps the
 *      existing behaviour: confirmed with the 0% fallback (unchanged here)
 *   H  forged request fields (listingType / items in the body) change nothing:
 *      only the stored order is read
 *
 * Orders are seeded directly as Pending (as the order routes leave them).
 * Demo project only (demo-yomico-test), loopback emulator only; both Combo
 * feature switches stay OFF (confirm-order does not read them).
 *
 * Run:  npm test -- combo-invoice-tax-deleted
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
    type: "service_account", project_id: PROJECT_ID, private_key_id: "test-key-id", private_key: privateKey,
    client_email: `test@${PROJECT_ID}.iam.gserviceaccount.com`, client_id: "000000000000000000000",
    token_uri: "https://oauth2.googleapis.com/token",
  });
}
process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.RAZORPAY_KEY_ID = "rzp_test_LOCALHARNESS";
process.env.RAZORPAY_KEY_SECRET = "test_secret_local_harness";
delete process.env.RESEND_API_KEY; // never send a real email
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Loose, init?: Loose) => {
  const url = typeof input === "string" ? input : input?.url ?? "";
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    let idToken = "";
    try { idToken = JSON.parse(init?.body ?? "{}").idToken ?? ""; } catch {}
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
    return new Response(JSON.stringify({ users: [{ localId: parts[1], email: parts[2] || null, emailVerified: parts[3] === "true" }] }),
      { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input, init);
}) as typeof fetch;

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { ADMIN_EMAIL } = await import("../../../lib/adminConfig.ts");
const { POST: confirmOrder } = await import("../../../app/api/confirm-order/route.ts");
const { computeLineTaxSnapshot } = await import("../../../lib/sellerTax.ts");
const ct = await import("../../../lib/products/comboTax.ts");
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
// Everything confirm-order could write, plus what it reads. rateLimits is
// excluded on purpose: the admin rate limit is its own earlier transaction.
const WATCHED = ["orders", "sellerOrders", "counters", "products", TAX, OTAX, OCI, "notifications", "vendors", "deliveryJobs", "orderEmails"];
const COLLECTIONS = [...WATCHED, "rateLimits", "vendors_public", "users", "audit_logs", "adminLogs"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const S = "seller_cdel";
const ADMIN_UID = "admin_cdel";
const ID1 = "i_00000000000000f1";
const ID2 = "i_00000000000000f2";
const T0 = Timestamp.fromMillis(1_700_000_000_000);
const SET_CONTENTS = [{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }];

async function confirm(orderId: string, extraBody: Record<string, unknown> = {}) {
  const res = await confirmOrder(new Request("http://x/api/confirm-order", {
    method: "POST",
    headers: { authorization: `Bearer test:${ADMIN_UID}:${ADMIN_EMAIL}:true`, "content-type": "application/json" },
    body: JSON.stringify({ orderId, ...extraBody }),
  }));
  return { status: res.status, body: await res.json().catch(() => ({})) as Loose };
}

const validTax = (rate = 12): Loose => ({
  vendorId: S, combo: { hsn: "6204", gstRate: rate },
  items: {
    [ID1]: { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
    [ID2]: { hsn: "62034200", gstRate: 12, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
  },
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T0 },
  updatedAt: T0,
});
const comboProduct = () => ({
  vendorId: S, vendorName: "Shop", title: "Kurti Pant Combo", listingType: "set",
  setContents: [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }],
  approvalStatus: "approved", approved: true, active: true, mrp: 1999, sellingPrice: 1499, stock: 7,
});
const singleProduct = () => ({
  vendorId: S, vendorName: "Shop", title: "Lamp", listingType: "single",
  approvalStatus: "approved", approved: true, active: true, mrp: 1599, sellingPrice: 1299, stock: 9, gstRate: 18, hsn: "9405",
});
async function seedProduct(id: string, data: Record<string, unknown>, tax?: unknown) {
  await db.collection("products").doc(id).set(data);
  if (tax !== undefined) await db.collection(TAX).doc(id).set(tax as Loose);
}

type Line = { id: string; price: number; qty: number; combo?: boolean; productId?: string; noId?: boolean };
let orderNo = 0;
/** A Pending order as the order routes store it: a Combo line carries listingType "set" + setContents. */
async function seedOrder(id: string, lines: Line[]) {
  const items = lines.map((l) => ({
    ...(l.noId ? {} : { id: l.id }), name: l.id, price: l.price, qty: l.qty, vendorId: S,
    ...(l.productId ? { productId: l.productId } : {}),
    ...(l.combo ? { listingType: "set", setContents: SET_CONTENTS.map((c) => ({ ...c })) } : {}),
  }));
  const total = items.reduce((s, i) => s + i.price * i.qty, 0);
  await db.collection("orders").doc(id).set({
    userId: "buyer_cdel", userEmail: "", customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road",
    orderNumber: `ORD-CDEL-${++orderNo}`, status: "Pending", paymentMethod: "COD", paymentStatus: "Pending",
    items, subtotal: total, total, finalTotal: total, createdAt: Timestamp.now(),
  });
  return id;
}
const getOrder = async (id: string) => (await db.collection("orders").doc(id).get()).data() as Loose;
async function dump(): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const name of WATCHED) {
    const snap = await db.collection(name).get();
    out[name] = snap.docs.map((d) => [d.id, d.updateTime.toMillis(), d.data()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }
  return J(out);
}
const strip = (l: Loose) => ({ gstRate: l?.gstRate, hsn: l?.hsn, grossValue: l?.grossValue, taxableValue: l?.taxableValue, gstAmount: l?.gstAmount });
const isMissing = (r: { status: number; body: Loose }, ids: string[]) =>
  r.status === 409 && r.body.code === "COMBO_PRODUCT_MISSING" && J([...(r.body.productIds || [])].sort()) === J([...ids].sort()) &&
  typeof r.body.error === "string" && !/%|gst rate \d/i.test(r.body.error);

try {
  await clearAll();
  await db.collection("vendors").doc(S).set({ uid: S, email: `${S}@example.com`, businessName: "Shop", status: "Approved",
    kycStatus: "Approved", taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" } });

  // ================= A / B / C: deleted Combo (web line) =================
  await seedOrder("o_gone", [{ id: "c_gone", price: 1499, qty: 2, combo: true }]);
  const before = await dump();
  const a = await confirm("o_gone");
  const oGone = await getOrder("o_gone");
  record("A1 deleted Combo (stored line listingType \"set\", product missing) -> 409 COMBO_PRODUCT_MISSING naming the product id; no tax value in the message",
    isMissing(a, ["c_gone"]), `${a.status} ${J(a.body)}`);
  record("B1 no tax snapshot is written (so no 0% line); the order stays Pending with no invoice / shipment number",
    oGone.status === "Pending" && !("taxSnapshot" in oGone) && !("invoiceNumber" in oGone) && !("shipmentNumber" in oGone),
    J({ status: oGone.status, keys: Object.keys(oGone).filter((k) => /tax|invoice|shipment/i.test(k)) }));
  record("C1 NOTHING changed on refusal: orders, sellerOrders, counters, products, productTaxPrivate, orderTaxPrivate, orderComboItemsPrivate, notifications, vendors, deliveryJobs, orderEmails byte-identical (incl. update times)",
    (await dump()) === before);

  // Mobile-style line: id is the cart document's, productId the (deleted) product's.
  await seedOrder("o_gone_mob", [{ id: "cart_doc_1", productId: "c_gone_mob", price: 999, qty: 1, combo: true }]);
  const beforeMob = await dump();
  const am = await confirm("o_gone_mob");
  record("A2 mobile-style Combo line (id = cart doc, productId = deleted Combo) -> 409 COMBO_PRODUCT_MISSING for the product id; nothing changed",
    isMissing(am, ["c_gone_mob"]) && (await dump()) === beforeMob, `${am.status} ${J(am.body)}`);

  await seedOrder("o_gone_noid", [{ id: "", price: 999, qty: 1, combo: true, noId: true }]);
  const beforeNoId = await dump();
  const an = await confirm("o_gone_noid");
  record("A3 a Combo line naming no product at all fails closed: 409 COMBO_PRODUCT_MISSING; nothing changed",
    an.status === 409 && an.body.code === "COMBO_PRODUCT_MISSING" && (await dump()) === beforeNoId, `${an.status} ${J(an.body)}`);

  // ================= D: mixed order =================
  await seedProduct("s_live", singleProduct());
  await seedOrder("o_mixed", [{ id: "s_live", price: 1299, qty: 1 }, { id: "c_gone2", price: 1499, qty: 1, combo: true }]);
  const beforeMixed = await dump();
  const d = await confirm("o_mixed");
  const oMixed = await getOrder("o_mixed");
  record("D1 mixed order (existing single product + deleted Combo) is refused WHOLE: 409 COMBO_PRODUCT_MISSING; Pending; no tax snapshot; nothing changed",
    isMissing(d, ["c_gone2"]) && oMixed.status === "Pending" && !("taxSnapshot" in oMixed) && (await dump()) === beforeMixed,
    `${d.status} ${J(d.body)}`);

  // ================= R: restore -> retry confirms =================
  await seedProduct("c_gone", comboProduct(), validTax(12));
  const r = await confirm("o_gone");
  const oR = await getOrder("o_gone");
  record("R1 after the Combo (and its private record) is restored, the SAME order confirms on retry with the Combo-level rate 12 / 6204",
    r.status === 200 && oR.status === "Confirmed" && J(strip(oR.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(1499, 2, 12, "6204"))),
    `${r.status} ${J(strip(oR?.taxSnapshot?.items?.[0]))}`);

  // ================= E: existing valid Combo =================
  await seedProduct("c_live", comboProduct(), validTax(5));
  await seedOrder("o_live", [{ id: "c_live", price: 999, qty: 3, combo: true }]);
  const e = await confirm("o_live");
  const oE = await getOrder("o_live");
  const otE = (await db.collection(OTAX).doc("o_live").get()).data() as Loose;
  record("E1 an existing valid Combo (line marked \"set\") confirms through the strict resolver: rate 5 / HSN 6204; orderTaxPrivate agrees",
    e.status === 200 && J(strip(oE.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(999, 3, 5, "6204"))) &&
      otE?.lines?.[0]?.comboGstRate === 5 && otE.lines[0].comboHsn === "6204",
    `${e.status} ${J(strip(oE?.taxSnapshot?.items?.[0]))}`);

  // ================= F: existing single product =================
  await seedProduct("s_ok", singleProduct());
  await seedOrder("o_single", [{ id: "s_ok", price: 1299, qty: 2 }]);
  const f = await confirm("o_single");
  const oF = await getOrder("o_single");
  record("F1 an existing single product confirms exactly as before: its own public rate 18 / HSN 9405; no orderTaxPrivate",
    f.status === 200 && J(strip(oF.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(1299, 2, 18, "9405"))) &&
      !(await db.collection(OTAX).doc("o_single").get()).exists,
    `${f.status} ${J(strip(oF?.taxSnapshot?.items?.[0]))}`);

  // ================= G: deleted single product (existing behaviour) =================
  await seedOrder("o_single_gone", [{ id: "s_gone", price: 500, qty: 1 }]);
  const g = await confirm("o_single_gone");
  const oG = await getOrder("o_single_gone");
  record("G1 a deleted SINGLE product (line has no listingType) keeps the existing documented behaviour: confirmed, invoiceTaxOf fallback 0% / no HSN (unchanged by this fix)",
    g.status === 200 && oG.status === "Confirmed" && J(strip(oG.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(500, 1, 0, ""))),
    `${g.status} ${J(strip(oG?.taxSnapshot?.items?.[0]))}`);

  // ================= H: forged request fields are ignored =================
  await seedProduct("s_forge", singleProduct());
  await seedOrder("o_forge_single", [{ id: "s_forge", price: 1299, qty: 1 }]);
  const h1 = await confirm("o_forge_single", { listingType: "set", items: [{ id: "s_forge", listingType: "set" }], productIds: ["s_forge"] });
  const oH1 = await getOrder("o_forge_single");
  record("H1 a request that claims listingType \"set\" (top level and in a forged items list) for a stored single-product order is ignored: it confirms as a single product (18 / 9405)",
    h1.status === 200 && J(strip(oH1.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(1299, 1, 18, "9405"))),
    `${h1.status} ${J(strip(oH1?.taxSnapshot?.items?.[0]))}`);
  await seedOrder("o_forge_combo", [{ id: "c_gone3", price: 1499, qty: 1, combo: true }]);
  const beforeH2 = await dump();
  const h2 = await confirm("o_forge_combo", { listingType: "single", items: [{ id: "c_gone3" }] });
  record("H2 a request that claims the line is NOT a Combo cannot get a stored deleted-Combo order confirmed: still 409 COMBO_PRODUCT_MISSING; nothing changed",
    isMissing(h2, ["c_gone3"]) && (await dump()) === beforeH2, `${h2.status} ${J(h2.body)}`);
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
