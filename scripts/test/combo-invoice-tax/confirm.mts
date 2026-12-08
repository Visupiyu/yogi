/*
 * LOCAL-ONLY emulator harness — Combo INVOICE tax integrity through the real
 * app/api/confirm-order route (PR #23 follow-up).
 *
 * Proves:
 *   - a Combo with a valid private record confirms with its Combo-level rate;
 *     a pre-Stage-5A Combo (no private record) confirms with its supported
 *     legacy public rate; taxSnapshot and orderTaxPrivate record the SAME
 *     Combo-level rate / HSN
 *   - a Combo whose tax can't be resolved (malformed / empty / unsupported /
 *     another seller's private record, a conflicting legacy copy, a malformed
 *     record next to a valid legacy copy, no private record with a missing /
 *     unsupported / negative / string / NaN / infinite legacy rate) refuses
 *     the WHOLE confirmation: 409 COMBO_TAX_UNRESOLVED with the product id and
 *     no tax value; the order stays Pending; NOTHING is written (no
 *     sellerOrders, taxSnapshot, orderTaxPrivate, invoice / shipment counter,
 *     product or stock change, notification)
 *   - a mixed order (single product + an unresolvable Combo) is refused whole
 *   - repairing the private record lets the same order confirm on retry
 *   - single products: the tax snapshot is exactly as before (own rate / HSN;
 *     a stray private record ignored; no rate -> 0%)
 *
 * Orders are seeded directly as Pending (as the order routes leave them);
 * both Combo feature switches stay OFF (confirm-order does not read them).
 * Demo project only (demo-yomico-test), loopback emulator only.
 *
 * Run:  npm test -- combo-invoice-tax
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
// excluded on purpose: the admin rate limit is its own transaction, counted
// for every request (as before), before the order is looked at.
const WATCHED = ["orders", "sellerOrders", "counters", "products", TAX, OTAX, OCI, "notifications", "vendors", "deliveryJobs"];
const COLLECTIONS = [...WATCHED, "rateLimits", "vendors_public", "users", "audit_logs", "adminLogs"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const S = "seller_cit_inv";
const S2 = "seller_cit_other";
const ADMIN_UID = "admin_cit_inv";
const ID1 = "i_00000000000000d1";
const ID2 = "i_00000000000000d2";
const T0 = Timestamp.fromMillis(1_700_000_000_000);

async function confirm(orderId: string) {
  const res = await confirmOrder(new Request("http://x/api/confirm-order", {
    method: "POST",
    headers: { authorization: `Bearer test:${ADMIN_UID}:${ADMIN_EMAIL}:true`, "content-type": "application/json" },
    body: JSON.stringify({ orderId }),
  }));
  return { status: res.status, body: await res.json().catch(() => ({})) as Loose };
}

const validTax = (vendorId = S, rate = 12): Loose => ({
  vendorId, combo: { hsn: "6204", gstRate: rate },
  items: {
    [ID1]: { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
    [ID2]: { hsn: "62034200", gstRate: 12, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
  },
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T0 },
  updatedAt: T0,
});
const mutate = (f: (d: Loose) => void) => { const d = validTax(); f(d); return d; };
const comboProduct = (extra: Record<string, unknown> = {}) => ({
  vendorId: S, vendorName: "Shop", title: "Kurti Pant Combo", listingType: "set",
  setContents: [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }],
  approvalStatus: "approved", approved: true, active: true, mrp: 1999, sellingPrice: 1499, stock: 7, ...extra,
});
const singleProduct = (extra: Record<string, unknown> = {}) => ({
  vendorId: S, vendorName: "Shop", title: "Lamp", listingType: "single",
  approvalStatus: "approved", approved: true, active: true, mrp: 1599, sellingPrice: 1299, stock: 9, ...extra,
});
async function seedProduct(id: string, data: Record<string, unknown>, tax?: unknown) {
  await db.collection("products").doc(id).set(data);
  if (tax !== undefined) await db.collection(TAX).doc(id).set(tax as Loose);
}
let orderNo = 0;
async function seedOrder(id: string, lines: { id: string; price: number; qty: number; name?: string }[]) {
  const items = lines.map((l) => ({ id: l.id, name: l.name ?? l.id, price: l.price, qty: l.qty, vendorId: S }));
  const total = items.reduce((s, i) => s + i.price * i.qty, 0);
  await db.collection("orders").doc(id).set({
    userId: "buyer_cit", userEmail: "", customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road",
    orderNumber: `ORD-CIT-${++orderNo}`, status: "Pending", paymentMethod: "COD", paymentStatus: "Pending",
    items, subtotal: total, total, finalTotal: total, createdAt: Timestamp.now(),
  });
  return id;
}
const getOrder = async (id: string) => (await db.collection("orders").doc(id).get()).data() as Loose;
const getOtax = async (id: string) => { const s = await db.collection(OTAX).doc(id).get(); return s.exists ? s.data() as Loose : null; };
const sellerOrderCount = async (orderId: string) =>
  (await db.collection("sellerOrders").get()).docs.filter((d) => d.id.startsWith(`${orderId}_`)).length;
async function dump(): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const name of WATCHED) {
    const snap = await db.collection(name).get();
    out[name] = snap.docs.map((d) => [d.id, d.updateTime.toMillis(), d.data()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }
  return J(out);
}
const strip = (l: Loose) => ({ gstRate: l?.gstRate, hsn: l?.hsn, grossValue: l?.grossValue, taxableValue: l?.taxableValue, gstAmount: l?.gstAmount });

try {
  await clearAll();
  for (const uid of [S, S2]) {
    await db.collection("vendors").doc(uid).set({ uid, email: `${uid}@example.com`, businessName: `Shop ${uid}`, status: "Approved",
      kycStatus: "Approved", taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" } });
  }

  // ================= valid Combos =================
  await seedProduct("c_valid", comboProduct(), validTax());
  await seedOrder("o_valid", [{ id: "c_valid", price: 1499, qty: 2 }]);
  const cv = await confirm("o_valid");
  const ov = await getOrder("o_valid"), otv = await getOtax("o_valid");
  record("V1 a Combo with a valid private record confirms; the invoice line uses its Combo-level rate 12 / HSN 6204 (never an item rate)",
    cv.status === 200 && ov.status === "Confirmed" && J(strip(ov.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(1499, 2, 12, "6204"))),
    `${cv.status} ${J(strip(ov?.taxSnapshot?.items?.[0]))}`);
  record("V2 taxSnapshot and orderTaxPrivate agree on the Combo-level rate and HSN",
    otv?.lines?.length === 1 && otv.lines[0].comboGstRate === ov.taxSnapshot.items[0].gstRate && otv.lines[0].comboHsn === ov.taxSnapshot.items[0].hsn &&
      otv.lines[0].comboGstRate === 12, J(otv?.lines?.[0]));

  await seedProduct("c_legacy", comboProduct({ hsn: " 6204 ", gstRate: 5, gstPercent: 5 }));
  await seedOrder("o_legacy", [{ id: "c_legacy", price: 999, qty: 1 }]);
  const cl = await confirm("o_legacy");
  const ol = await getOrder("o_legacy"), otl = await getOtax("o_legacy");
  record("V3 a pre-Stage-5A Combo (no private record, supported legacy public rate 5) confirms with its legacy rate; HSN trimmed",
    cl.status === 200 && J(strip(ol.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(999, 1, 5, "6204"))),
    `${cl.status} ${J(strip(ol?.taxSnapshot?.items?.[0]))}`);
  record("V4 legacy Combo: taxSnapshot and orderTaxPrivate agree (5 / 6204)",
    otl?.lines?.[0]?.comboGstRate === 5 && otl.lines[0].comboHsn === "6204" && ol.taxSnapshot.items[0].gstRate === 5, J(otl?.lines?.[0]));

  // ================= unresolvable Combos: refused, nothing written =================
  const BAD: [string, string, Record<string, unknown>, unknown][] = [
    ["malformed: missing Combo GST rate", "b_norate", {}, mutate((d) => { delete d.combo.gstRate; })],
    ["malformed: empty private document", "b_empty", {}, {}],
    ["malformed: unsupported Combo rate 7", "b_rate7", {}, mutate((d) => { d.combo.gstRate = 7; })],
    ["malformed: string Combo rate", "b_strrate", {}, mutate((d) => { d.combo.gstRate = "12"; })],
    ["malformed: NaN Combo rate", "b_nanrate", {}, mutate((d) => { d.combo.gstRate = NaN; })],
    ["malformed: missing vendorId", "b_novendor", {}, mutate((d) => { delete d.vendorId; })],
    ["malformed: bad item entry", "b_baditem", {}, mutate((d) => { d.items[ID1].hsn = "62"; })],
    ["malformed private record next to a VALID legacy copy (no fallback)", "b_malf_legacy", { hsn: "6204", gstRate: 12, gstPercent: 12 }, mutate((d) => { delete d.combo.gstRate; })],
    ["another seller's private record", "b_vendor", {}, validTax(S2)],
    ["legacy public rate conflicting with the private record", "b_conflict", { gstRate: 5, gstPercent: 5 }, validTax()],
    ["legacy public HSN conflicting with the private record", "b_conflict_hsn", { hsn: "6203" }, validTax()],
    ["no private record, no legacy rate", "b_absent_none", {}, undefined],
    ["no private record, unsupported legacy rate 7", "b_absent_7", { gstRate: 7 }, undefined],
    ["no private record, negative legacy rate", "b_absent_neg", { gstRate: -5 }, undefined],
    ["no private record, string legacy rate", "b_absent_str", { gstRate: "5" }, undefined],
    ["no private record, NaN legacy rate", "b_absent_nan", { gstRate: NaN }, undefined],
    ["no private record, infinite legacy rate", "b_absent_inf", { gstRate: Infinity }, undefined],
    ["no private record, gstPercent disagreeing with gstRate", "b_absent_pct", { gstRate: 5, gstPercent: 12 }, undefined],
  ];
  const countersDump = async () => J((await db.collection("counters").get()).docs.map((d) => [d.id, d.data()]));
  const countersBefore = await countersDump();
  const badOut: string[] = [];
  for (const [label, pid, extra, tax] of BAD) {
    await seedProduct(pid, comboProduct(extra), tax);
    const oid = await seedOrder(`o_${pid}`, [{ id: pid, price: 1499, qty: 1 }]);
    const before = await dump();
    const r = await confirm(oid);
    const after = await dump();
    const o = await getOrder(oid);
    const bodyKeys = Object.keys(r.body).sort().join(",");
    const ok = r.status === 409 && r.body.code === "COMBO_TAX_UNRESOLVED" && r.body.error === ct.COMBO_TAX_UNRESOLVED_MESSAGE &&
      J(r.body.productIds) === J([pid]) && bodyKeys === "code,error,productIds" &&
      after === before && o.status === "Pending" && !("taxSnapshot" in o) && !("invoiceNumber" in o) &&
      (await sellerOrderCount(oid)) === 0 && (await getOtax(oid)) === null;
    if (!ok) badOut.push(`${label}: ${r.status} ${J(r.body)} unchanged=${after === before} status=${o?.status}`);
  }
  record(`R1 every unresolvable Combo (${BAD.length} cases) -> 409 COMBO_TAX_UNRESOLVED, generic message + product id only (no tax value); order still Pending; NOTHING written — no sellerOrders, taxSnapshot, invoice number, orderTaxPrivate, counter, product / stock or notification change`,
    badOut.length === 0, badOut.join(" | "));
  const sellerOrdersTotal = (await db.collection("sellerOrders").get()).size;
  record("R2 across all refusals no invoice / shipment counter moved and no sellerOrder exists beyond the two valid confirmations'",
    (await countersDump()) === countersBefore && sellerOrdersTotal === 2, `sellerOrders=${sellerOrdersTotal}`);

  // Mixed order: a single product + an unresolvable Combo -> refused whole.
  await seedProduct("s_lamp", singleProduct({ gstRate: 18, hsn: "9405" }));
  await seedOrder("o_mixed_bad", [{ id: "s_lamp", price: 1299, qty: 1 }, { id: "b_norate", price: 1499, qty: 1 }]);
  const mixedBefore = await dump();
  const mx = await confirm("o_mixed_bad");
  const mixedAfter = await dump();
  record("R3 a mixed order (valid single product + unresolvable Combo) is refused ENTIRELY: 409, only the Combo id named, nothing written, order Pending",
    mx.status === 409 && mx.body.code === "COMBO_TAX_UNRESOLVED" && J(mx.body.productIds) === J(["b_norate"]) && mixedAfter === mixedBefore &&
      (await getOrder("o_mixed_bad")).status === "Pending" && (await sellerOrderCount("o_mixed_bad")) === 0,
    `${mx.status} ${J(mx.body)}`);

  // Repair the private record -> the same order confirms on retry.
  await db.collection(TAX).doc("b_norate").set(validTax(S, 18));
  const retry = await confirm("o_b_norate");
  const orr = await getOrder("o_b_norate"), otr = await getOtax("o_b_norate");
  record("R4 after the private record is repaired, retrying the SAME order confirms with the repaired rate (18); snapshot and orderTaxPrivate agree",
    retry.status === 200 && orr.status === "Confirmed" && J(strip(orr.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(1499, 1, 18, "6204"))) &&
      otr?.lines?.[0]?.comboGstRate === 18 && (await sellerOrderCount("o_b_norate")) === 1,
    `${retry.status} ${J(strip(orr?.taxSnapshot?.items?.[0]))} ${otr?.lines?.[0]?.comboGstRate}`);
  const mx2 = await confirm("o_mixed_bad");
  const om2 = await getOrder("o_mixed_bad");
  record("R5 the mixed order also confirms after the repair: single line 18 / 9405, Combo line 18 / 6204",
    mx2.status === 200 && J(om2.taxSnapshot.items.map(strip)) === J([strip(computeLineTaxSnapshot(1299, 1, 18, "9405")), strip(computeLineTaxSnapshot(1499, 1, 18, "6204"))]),
    `${mx2.status} ${J(om2?.taxSnapshot?.items?.map(strip))}`);

  // ================= single-product controls =================
  await seedProduct("s_stray", singleProduct({ gstRate: 18, hsn: "9405" }), { vendorId: S, combo: { hsn: "0000", gstRate: 0 } });
  await seedProduct("s_norate", singleProduct({ hsn: "9405" }));
  await seedOrder("o_single", [{ id: "s_lamp", price: 1299, qty: 2 }]);
  await seedOrder("o_stray", [{ id: "s_stray", price: 1299, qty: 1 }]);
  await seedOrder("o_norate", [{ id: "s_norate", price: 1299, qty: 1 }]);
  const cs = await confirm("o_single"), cst = await confirm("o_stray"), cn = await confirm("o_norate");
  const os = await getOrder("o_single"), ost = await getOrder("o_stray"), on = await getOrder("o_norate");
  record("S1 single product: tax snapshot exactly its own public rate / HSN (18 / 9405), as before; no orderTaxPrivate",
    cs.status === 200 && J(strip(os.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(1299, 2, 18, "9405"))) && (await getOtax("o_single")) === null,
    `${cs.status} ${J(strip(os?.taxSnapshot?.items?.[0]))}`);
  record("S2 single product with a stray productTaxPrivate record: the record is ignored (18 / 9405), as before",
    cst.status === 200 && J(strip(ost.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(1299, 1, 18, "9405"))) && (await getOtax("o_stray")) === null,
    `${cst.status} ${J(strip(ost?.taxSnapshot?.items?.[0]))}`);
  record("S3 single product without a GST rate keeps the existing behaviour: confirms with 0% (unchanged)",
    cn.status === 200 && J(strip(on.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(1299, 1, 0, "9405"))),
    `${cn.status} ${J(strip(on?.taxSnapshot?.items?.[0]))}`);

  // A confirmed order is never touched again (historical snapshots immutable).
  const frozen = J((await getOrder("o_valid")).taxSnapshot);
  await db.collection(TAX).doc("c_valid").set(validTax(S, 5));
  const again = await confirm("o_valid");
  record("H1 re-confirming an already-confirmed order changes nothing, even after the Combo's private rate changes (snapshot frozen)",
    again.status === 200 && again.body.alreadyConfirmed === true && J((await getOrder("o_valid")).taxSnapshot) === frozen, `${again.status} ${J(again.body)}`);
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
