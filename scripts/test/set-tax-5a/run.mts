/*
 * LOCAL-ONLY route integration test (Firestore emulator) — Combo Stage 5A:
 * seller-declared tax data kept PRIVATE.
 *
 * Exercises the real handlers: app/api/seller/create-product, update-product,
 * app/api/admin/products/[id]/moderation, app/api/place-order (web COD),
 * app/api/mobile/place-order and app/api/confirm-order. Proves:
 *   R1  create: public Combo carries no tax; productTaxPrivate written in the
 *       same transaction, vendorId from the token, statuses UNVERIFIED
 *   R2  refusals write nothing to either document (atomic: both or neither)
 *   M1  approved Combo + item-only HSN / GST edit -> re-review
 *   R3  Combo-level HSN / GST edit -> re-review; L1 whitespace-only is not
 *   R4  L2 only the changed item is reset; others keep status + timestamp
 *   M5  legacy Combo: changing one item names every item missing a declaration
 *   R5  legacy migration moves public hsn / gstRate privately, value unchanged
 *   R6  identity: reorder / removal / rename keep each declaration on its item;
 *       a foreign itemId (another Combo's) is refused
 *   R7  cross-seller: another seller cannot edit, nor reach the private record
 *   M6  deep scan: public product, storefront presentation, order, seller
 *       order and invoice snapshot carry no item tax
 *   R8  invoice amounts unchanged (legacy public vs private, mixed-rate items),
 *       orderTaxPrivate holds the item declarations; single product exact
 *   P2  approval clears re-review markers with their previous values in the
 *       audit entry; a refused approval writes no audit entry
 *
 * Demo project only, loopback emulator only (D5). Feature switches are turned
 * on only inside this process and both end OFF.
 *
 * Run:  npm test -- set-tax-5a
 */
import crypto from "node:crypto";
import { requireLoopbackEmulators } from "./emulatorHost.mts";

requireLoopbackEmulators(["FIRESTORE_EMULATOR_HOST"]);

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
const { POST: createProduct } = await import("../../../app/api/seller/create-product/route.ts");
const { POST: updateProduct } = await import("../../../app/api/seller/update-product/route.ts");
const { POST: moderateRoute } = await import("../../../app/api/admin/products/[id]/moderation/route.ts");
const { POST: webPlaceOrder } = await import("../../../app/api/place-order/route.ts");
const { POST: mobilePlaceOrder } = await import("../../../app/api/mobile/place-order/route.ts");
const { POST: confirmOrder } = await import("../../../app/api/confirm-order/route.ts");
const { POST: webCreateOrder } = await import("../../../app/api/create-order/route.ts");
const { POST: mobileCreatePaymentOrder } = await import("../../../app/api/mobile/create-payment-order/route.ts");
const { finalizeOnlineOrder, onlineOrderIdFor } = await import("../../../lib/onlineOrder.ts");
const { finalizeMobileOnlineOrder } = await import("../../../lib/mobileOnlineOrder.ts");
const { control } = await import("../mobile-variant/control.mjs");
const { SET_PRODUCTS_FLAG_ENV } = await import("../../../lib/products/setProductsFlag.ts");
const { SET_PURCHASE_GATE_ENV } = await import("../../../lib/products/setPurchaseGate.ts");
const { computeLineTaxSnapshot } = await import("../../../lib/sellerTax.ts");
const { setPresentationOf } = await import("../../../lib/storefront/setPresentation.ts");
const ct = await import("../../../lib/products/comboTax.ts");
const { COMBO_TAX_NEEDS_REVIEW_MESSAGE } = ct;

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
const COLLECTIONS = ["products", "orders", "sellerOrders", "cart", "vendors", "vendors_public", "counters", "rateLimits",
  "notifications", "audit_logs", "adminLogs", "settings", "users", "paymentIntents", "couponRedemptions", "coupons",
  "rewardTransactions", "deliveryJobs", TAX, OTAX, ct.ORDER_COMBO_ITEMS_PRIVATE_COLLECTION, "unmatchedPayments"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const S = "seller_5a";
const S2 = "seller_5a_other";
const PD = "seller_5a_pending";
const ADMIN_UID = "admin_5a";

function req(url: string, body: unknown, uid: string, email = `${uid}@example.com`) {
  return new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer test:${uid}:${email}:true`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function json(res: Response): Promise<any> { return res.json().catch(() => ({})); }
async function create(uid: string, product: Record<string, unknown>) {
  const res = await createProduct(req("http://x/api/seller/create-product", { product }, uid));
  return { status: res.status, body: await json(res) };
}
async function update(uid: string, productId: string, product: Record<string, unknown>) {
  const res = await updateProduct(req("http://x/api/seller/update-product", { productId, product }, uid));
  return { status: res.status, body: await json(res) };
}
async function moderate(id: string, body: unknown) {
  const res = await moderateRoute(req(`http://x/api/admin/products/${id}/moderation`, body, ADMIN_UID, ADMIN_EMAIL), { params: Promise.resolve({ id }) });
  return { status: res.status, body: await json(res) };
}
async function confirm(orderId: string) {
  const res = await confirmOrder(req("http://x/api/confirm-order", { orderId }, ADMIN_UID, ADMIN_EMAIL));
  return { status: res.status, body: await json(res) };
}
let n = 0;
const key = () => `t5akey${++n}x${Date.now()}`;
const BODY = { customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road" };
async function webCod(uid: string, items: unknown[]) {
  const idempotencyKey = key();
  const res = await webPlaceOrder(req("http://x/api/place-order", { ...BODY, paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey, items }, uid));
  return { status: res.status, body: await json(res), orderId: `${uid}_${idempotencyKey}` };
}
async function mobileCod(uid: string, productId: string) {
  for (const d of (await db.collection("cart").where("userId", "==", uid).get()).docs) await d.ref.delete();
  await db.collection("cart").add({ userId: uid, savedForLater: false, quantity: 1, name: "x", price: 1, productId });
  const idempotencyKey = key();
  const res = await mobilePlaceOrder(req("http://x/api/mobile/place-order", { ...BODY, deliverySlot: "", idempotencyKey }, uid));
  return { status: res.status, body: await json(res), orderId: `${uid}_${idempotencyKey}` };
}
async function getP(id: string) { return (await db.collection("products").doc(id).get()).data() as any; }
async function getTax(id: string) { const s = await db.collection(TAX).doc(id).get(); return s.exists ? (s.data() as any) : null; }
async function count(col: string) { return (await db.collection(col).get()).size; }
const flagOn = () => { process.env[SET_PRODUCTS_FLAG_ENV] = "true"; };
const flagOff = () => { delete process.env[SET_PRODUCTS_FLAG_ENV]; };
const approveDirect = (id: string) => db.collection("products").doc(id).update({ approvalStatus: "approved", approved: true, active: true });
const millis = (t: any) => (t && typeof t.toMillis === "function" ? t.toMillis() : null);

const BASE = {
  title: "Kurti Pant Dupatta Combo", description: "3-piece", brand: "Lumo", categoryId: "FASHION", sellingPrice: 1299, mrp: 1999,
  stock: 30, thumbnail: "https://x/k.jpg", images: ["https://x/k.jpg"], variants: [],
  specifications: { Fabric: "Cotton" }, warranty: "", returnDays: 7,
};
// The Combo's own declaration (rate 12) and MIXED item rates (5 / 12 / 18).
const ITEMS = [
  { name: "Kurti", qty: 1, description: "Cotton", hsn: "6204", gstRate: 5 },
  { name: "Pant", qty: 1, hsn: "6203", gstRate: 12 },
  { name: "Dupatta", qty: 1, hsn: "6214", gstRate: 18 },
];
const COMBO_IN = { ...BASE, slug: "kpd", hsn: " 6204 ", gstRate: 12, listingType: "set", setContents: ITEMS };
const PUBLIC_ITEM_KEYS = ["itemId", "name", "qty", "description"];
const publicClean = (p: any) =>
  !!p && !ct.containsTaxKeys(p) && !("gstPercent" in p) &&
  (p.setContents || []).every((c: any) => Object.keys(c).every((k) => PUBLIC_ITEM_KEYS.includes(k)));
// Editor rows the seller form sends back: the stored public items with this
// seller's private declarations merged (as app/seller/products/edit does).
async function editorItems(id: string) {
  return (ct.comboEditorView(await getP(id), await getTax(id)) as any).setContents.map((c: any) => ({ ...c }));
}

async function seed() {
  await db.collection("settings").doc("global").set({
    commissionEnabled: false, commissionRate: 0, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  const vendor = (uid: string, status: string) =>
    db.collection("vendors").add({ uid, businessName: `Biz ${uid}`, status, kycStatus: status, taxProfile: { gstStatus: "UNREGISTERED" } });
  await vendor(S, "Approved");
  await vendor(S2, "Approved");
  await vendor(PD, "Pending");
}

try {
  await clearAll();
  await seed();

  // ============ R1. Create: public has no tax; private written atomically ============
  flagOn();
  const c1 = await create(S, COMBO_IN);
  const ID = c1.body.productId as string;
  const p1 = ID ? await getP(ID) : null;
  const t1 = ID ? await getTax(ID) : null;
  const ids1 = (p1?.setContents || []).map((c: any) => c.itemId);
  record("R1 create: the public Combo carries NO hsn / gstRate / comboTaxReview and items carry only { itemId, name, qty, description? }; productTaxPrivate holds the Combo's own declaration (HSN trimmed) and every item's, keyed by opaque item id, vendorId from the token, every status UNVERIFIED",
    c1.status === 200 && publicClean(p1) && !("hsn" in p1) && !("gstRate" in p1) &&
    ids1.length === 3 && new Set(ids1).size === 3 && t1?.vendorId === S &&
    J(t1?.combo) === J({ hsn: "6204", gstRate: 12 }) &&
    ids1.every((id: string, i: number) => t1.items[id]?.hsn === ITEMS[i].hsn && t1.items[id]?.gstRate === ITEMS[i].gstRate &&
      t1.items[id]?.taxClassificationStatus === "UNVERIFIED") &&
    t1.comboTaxReview?.status === "UNVERIFIED" && Object.keys(t1.items).length === 3,
    `${c1.status} public=${J(p1?.setContents)} private=${J(t1?.combo)}`);

  // ============ R2. Refusals write nothing (atomic) ============
  const before = { p: await count("products"), t: await count(TAX) };
  const missing = await create(S, { ...COMBO_IN, slug: "m", setContents: [{ name: "Kurti", qty: 1, hsn: "6204", gstRate: 5 }, { name: "Pant", qty: 1 }] });
  const badRate = await create(S, { ...COMBO_IN, slug: "r", setContents: [{ name: "Kurti", qty: 2, hsn: "6204", gstRate: 7 }] });
  const pct = await create(S, { ...COMBO_IN, slug: "g", gstPercent: 12 });
  const comboRate = await create(S, { ...COMBO_IN, slug: "c", gstRate: 7 });
  const pending = await create(PD, { ...COMBO_IN, slug: "pd" });
  const forgedVendor = await create(S, { ...COMBO_IN, slug: "fv", vendorId: S2 });
  const forgedId = await create(S, { ...COMBO_IN, slug: "fi", setContents: [{ ...ITEMS[0], itemId: "i_00000000000000ff" }, ITEMS[1]] });
  const after = { p: await count("products"), t: await count(TAX) };
  record("R2 refusals leave BOTH documents unwritten: a missing item declaration, an unsupported item or Combo GST rate, gstPercent on a Combo, an unapproved seller, a forged vendorId and a client-invented itemId are all refused (400 / 403) with no product and no private record created",
    missing.status === 400 && missing.body.code === "INVALID_SET_CONTENTS" && badRate.status === 400 &&
    pct.status === 400 && pct.body.code === "COMBO_TAX_FIELD_NOT_ALLOWED" && comboRate.status === 400 &&
    pending.status === 403 && forgedVendor.status === 400 && forgedId.status === 400 && J(before) === J(after),
    `${missing.status}/${badRate.status}/${pct.status}/${comboRate.status}/${pending.status}/${forgedVendor.status}/${forgedId.status} counts ${J(before)}->${J(after)}`);
  flagOff();

  // ============ M1 + R4. Approved Combo: item-only declaration edit -> re-review; L2 ============
  await approveDirect(ID);
  const tBefore = await getTax(ID);
  const items1 = await editorItems(ID);
  items1[1] = { ...items1[1], gstRate: 18 };                     // Pant: 12 -> 18, nothing else changes
  await new Promise((r) => setTimeout(r, 5));
  const m1 = await update(S, ID, { setContents: items1 });
  const pM1 = await getP(ID);
  const tM1 = await getTax(ID);
  const [i0, i1, i2] = ids1;
  record("M1 an APPROVED Combo whose ONLY change is one item's GST rate goes back to moderation: pending, approved=false, active=false, reReviewFields [itemTax], re-review timestamp; the public contents are unchanged",
    m1.status === 200 && m1.body.reReview === true && pM1.approvalStatus === "pending" && pM1.approved === false && pM1.active === false &&
    J(pM1.reReviewFields) === J(["itemTax"]) && !!pM1.reReviewRequestedAt && J(pM1.setContents) === J(p1.setContents) && publicClean(pM1),
    `${m1.status} ${J(pM1.reReviewFields)} ${pM1.approvalStatus}`);
  record("R4 (L2) only the changed item's declaration is reset (new rate, UNVERIFIED, new timestamp); the other items keep their stored status AND timestamp; the Combo-level review is reset",
    tM1.items[i1].gstRate === 18 && millis(tM1.items[i1].statusUpdatedAt) !== millis(tBefore.items[i1].statusUpdatedAt) &&
    millis(tM1.items[i0].statusUpdatedAt) === millis(tBefore.items[i0].statusUpdatedAt) &&
    millis(tM1.items[i2].statusUpdatedAt) === millis(tBefore.items[i2].statusUpdatedAt) &&
    millis(tM1.comboTaxReview.updatedAt) !== millis(tBefore.comboTaxReview.updatedAt),
    J({ i0: [millis(tBefore.items[i0].statusUpdatedAt), millis(tM1.items[i0].statusUpdatedAt)] }));

  // ============ P2. Approval clears markers; refused approval -> no audit ============
  const auditBefore = await count("audit_logs");
  const apr = await moderate(ID, { action: "approve" });
  const pApr = await getP(ID);
  const audits = (await db.collection("audit_logs").where("targetId", "==", ID).get()).docs.map((d) => d.data() as any);
  const refused = await moderate(ID, { action: "approve" });          // already approved -> refused
  const bogus = await moderate(ID, { action: "certify-gst" });
  const auditAfterRefusals = await count("audit_logs");
  record("P2 a successful approval clears reReviewFields and reReviewRequestedAt and keeps their previous values in that approval's audit entry; a REFUSED approval (and an unknown action) writes no audit entry",
    apr.status === 200 && pApr.approvalStatus === "approved" && !("reReviewFields" in pApr) && !("reReviewRequestedAt" in pApr) &&
    audits.length === 1 && J(audits[0].details.previousReReviewFields) === J(["itemTax"]) && !!audits[0].details.previousReReviewRequestedAt &&
    auditBefore + 1 === auditAfterRefusals && refused.status >= 400 && refused.status < 500 && bogus.status === 400,
    `approve=${apr.status} refused=${refused.status} bogus=${bogus.status} audits=${auditBefore}->${auditAfterRefusals} ${J(audits[0]?.details)}`);

  // ============ R3. Combo-level edit -> re-review; whitespace-only (L1) does not ============
  const tPreWs = await getTax(ID);
  const ws = await update(S, ID, { hsn: "   6204   ", gstRate: 12, setContents: await editorItems(ID), stock: 29 });
  const pWs = await getP(ID);
  const tWs = await getTax(ID);
  const cl = await update(S, ID, { hsn: "6211" });
  const pCl = await getP(ID);
  const tCl = await getTax(ID);
  record("R3 (L1) re-sending the Combo's HSN padded with spaces (and unchanged items) is NOT a change: stays approved, no re-review, private record untouched; changing the Combo-level HSN sends it back to moderation with reReviewFields [comboTax] and resets the Combo-level review",
    ws.status === 200 && ws.body.reReview === false && pWs.approvalStatus === "approved" && pWs.stock === 29 &&
    millis(tWs.updatedAt) === millis(tPreWs.updatedAt) && J(tWs.items) === J(tPreWs.items) &&
    cl.status === 200 && cl.body.reReview === true && J(pCl.reReviewFields) === J(["comboTax"]) && pCl.approvalStatus === "pending" &&
    tCl.combo.hsn === "6211" && tCl.combo.gstRate === 12 && millis(tCl.comboTaxReview.updatedAt) !== millis(tWs.comboTaxReview.updatedAt) &&
    publicClean(pCl),
    `ws=${ws.status}/${ws.body.reReview} combo=${cl.status}/${J(pCl.reReviewFields)}`);
  await moderate(ID, { action: "approve" });

  // ============ R6. Identity: reorder, removal, rename; foreign ids refused ============
  const ed = await editorItems(ID);                       // [Kurti, Pant, Dupatta] with own declarations
  const reordered = [ed[2], { ...ed[0], name: "Kurti (A-line)" }, ed[1]];
  const ro = await update(S, ID, { setContents: reordered });
  const pRo = await getP(ID);
  const tRo = await getTax(ID);
  const byName = (p: any, t: any, name: string) => { const it = p.setContents.find((c: any) => c.name === name); return it ? t.items[it.itemId] : null; };
  const identityOk = ro.status === 200 && J(pRo.setContents.map((c: any) => c.itemId)) === J([i2, i0, i1]) &&
    byName(pRo, tRo, "Dupatta")?.hsn === "6214" && byName(pRo, tRo, "Kurti (A-line)")?.hsn === "6204" &&
    byName(pRo, tRo, "Pant")?.gstRate === 18 && J(pRo.reReviewFields) === J(["setContents"]);
  await moderate(ID, { action: "approve" });
  const removal = await update(S, ID, { setContents: (await editorItems(ID)).filter((c: any) => c.itemId !== i0) });
  const pRm = await getP(ID);
  const tRm = await getTax(ID);
  const removalOk = removal.status === 200 && pRm.setContents.length === 2 && !(i0 in tRm.items) &&
    tRm.items[i2].hsn === "6214" && tRm.items[i1].gstRate === 18 && J(pRm.reReviewFields) === J(["setContents"]);
  // Another Combo of the same seller: its ids cannot be used here, nor these there.
  flagOn();
  const other = await create(S, { ...COMBO_IN, slug: "kpd-2" });
  flagOff();
  const OID = other.body.productId as string;
  const otherIds = (await getP(OID)).setContents.map((c: any) => c.itemId);
  const beforeForeign = J(await getP(ID)) + J(await getTax(ID));
  const foreign = await update(S, ID, { setContents: [...(await editorItems(ID)), { itemId: otherIds[0], name: "Stolen", qty: 1, hsn: "9999", gstRate: 0 }] });
  const afterForeign = J(await getP(ID)) + J(await getTax(ID));
  record("R6 identity: after reordering and renaming, each item keeps ITS OWN declaration (by itemId, never by position); removing an item removes only its declaration; another Combo's item id is refused (400) and nothing is written",
    identityOk && removalOk && foreign.status === 400 && foreign.body.code === "INVALID_SET_CONTENTS" && beforeForeign === afterForeign,
    `reorder=${ro.status} ids=${J(pRo.setContents.map((c: any) => c.itemId))} removal=${removal.status} foreign=${foreign.status}`);

  // ============ R7. Cross-seller ============
  const beforeX = J(await getP(ID)) + J(await getTax(ID));
  const x1 = await update(S2, ID, { hsn: "0000", gstRate: 0 });
  const x2 = await update(S2, ID, { setContents: await editorItems(ID) });
  record("R7 another seller cannot change the Combo's (private) declarations or items (403) and nothing is written to either document",
    x1.status === 403 && x2.status === 403 && beforeX === J(await getP(ID)) + J(await getTax(ID)), `${x1.status}/${x2.status}`);

  // ============ R5 + M5. Legacy Combo ============
  await db.collection("products").doc("legacy_combo").set({
    ...BASE, slug: "legacy", vendorId: S, vendorName: `Biz ${S}`, listingType: "set", hsn: "6204", gstRate: 5,
    setContents: [{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }],
    approvalStatus: "approved", approved: true, active: true, featured: false, sales: 0,
  });
  const legacyStock = await update(S, "legacy_combo", { stock: 12, hsn: "6204", gstRate: 5,
    setContents: [{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }] });
  const pL = await getP("legacy_combo");
  const tL = await getTax("legacy_combo");
  record("R5 a legacy Combo (public hsn / gstRate, no item ids): an ordinary edit stays approved with no re-review, MOVES its public hsn / gstRate into productTaxPrivate unchanged (removed from the public product) and invents no item declaration",
    legacyStock.status === 200 && legacyStock.body.reReview === false && pL.approvalStatus === "approved" && pL.stock === 12 &&
    !("hsn" in pL) && !("gstRate" in pL) && publicClean(pL) && J(tL?.combo) === J({ hsn: "6204", gstRate: 5 }) &&
    J(tL?.items) === "{}" && tL?.vendorId === S && pL.setContents.every((c: any) => !("itemId" in c)),
    `${legacyStock.status} public=${J({ hsn: pL.hsn, gstRate: pL.gstRate })} private=${J(tL)}`);
  const m5 = await update(S, "legacy_combo", { setContents: [{ name: "Kurti", qty: 2, hsn: "6204", gstRate: 5 }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }] });
  const pM5 = await getP("legacy_combo");
  record("M5 changing ONE item of a legacy Combo is refused with a message naming EVERY item still missing an HSN code or GST rate; nothing is written",
    m5.status === 400 && J(m5.body.errors) === J([
      "Combo item 2 needs an HSN code.", "Combo item 2 needs a GST rate.", "Combo item 3 needs an HSN code.", "Combo item 3 needs a GST rate.",
    ]) && pM5.setContents[0].qty === 1 && pM5.stock === 12, J(m5.body.errors));
  const m5ok = await update(S, "legacy_combo", { setContents: [
    { name: "Kurti", qty: 2, hsn: "6204", gstRate: 5 }, { name: "Pant", qty: 1, hsn: "6203", gstRate: 5 }, { name: "Dupatta", qty: 1, hsn: "6214", gstRate: 5 },
  ] });
  const pM5b = await getP("legacy_combo");
  const tM5b = await getTax("legacy_combo");
  record("R5b once every item is declared, the legacy Combo's items get server-minted ids and their declarations are stored privately under those ids (re-review: setContents + itemTax)",
    m5ok.status === 200 && pM5b.setContents.every((c: any) => /^i_[0-9a-f]{16}$/.test(c.itemId)) &&
    pM5b.setContents.every((c: any) => tM5b.items[c.itemId]?.gstRate === 5) && publicClean(pM5b) &&
    J(pM5b.reReviewFields) === J(["setContents", "itemTax"]), `${m5ok.status} ${J(pM5b.reReviewFields)}`);

  // ============ F1. Legacy public gstPercent (Fix 1) ============
  // Legacy Combos written directly (as data stored before Stage 5A would be).
  const legacyBase = {
    ...BASE, vendorId: S, vendorName: `Biz ${S}`, listingType: "set",
    setContents: [{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }],
    approvalStatus: "approved", approved: true, active: true, featured: false, sales: 0,
  };
  const seedLegacy = async (id: string, extra: Record<string, unknown>, priv?: Record<string, unknown>) => {
    await db.collection("products").doc(id).set({ ...legacyBase, slug: id, ...extra });
    if (priv) await db.collection(TAX).doc(id).set(priv);
  };
  const stateOf = async (id: string) => J(await getP(id)) + "|" + J(await getTax(id));
  const PUBLIC_TAX = ["hsn", "gstRate", "gstPercent", "comboTaxReview"];
  const noPublicTax = (p: any) => PUBLIC_TAX.every((k) => !(k in p));
  const privMatch = { vendorId: S, combo: { hsn: "6204", gstRate: 5 }, items: {}, comboTaxReview: { status: "UNVERIFIED", updatedAt: new Date(0) }, updatedAt: new Date(0) };
  await seedLegacy("f1_match", { hsn: " 6204 ", gstRate: 5, gstPercent: 5, comboTaxReview: { status: "UNVERIFIED" } });
  await seedLegacy("f1_mismatch", { hsn: "6204", gstRate: 5, gstPercent: 12 });
  await seedLegacy("f1_noauth", { hsn: "6204", gstPercent: 5 });
  await seedLegacy("f1_badpct", { gstRate: 5, gstPercent: "5" });
  await seedLegacy("f1_priv_match", { hsn: "6204 ", gstRate: 5, gstPercent: 5 }, privMatch);
  await seedLegacy("f1_priv_conflict", { gstRate: 5, gstPercent: 5 }, { ...privMatch, combo: { hsn: "6204", gstRate: 12 } });
  await seedLegacy("f1_priv_pct", { gstPercent: 5 }, { ...privMatch, combo: { hsn: "6204", gstRate: 12 } });
  await seedLegacy("f1_priv_vendor", { gstRate: 5 }, { ...privMatch, vendorId: S2 });

  const fMatch = await update(S, "f1_match", { stock: 11 });
  const pMatch = await getP("f1_match");
  const tMatch = await getTax("f1_match");
  record("F1a matching legacy gstPercent (= public gstRate): the edit saves, and in the SAME write the public hsn / gstRate / gstPercent / comboTaxReview are all removed and the Combo-level HSN (trimmed) and rate are stored privately; no re-review for a stock edit",
    fMatch.status === 200 && fMatch.body.reReview === false && pMatch.stock === 11 && noPublicTax(pMatch) && publicClean(pMatch) &&
    J(tMatch?.combo) === J({ hsn: "6204", gstRate: 5 }) && tMatch?.vendorId === S && pMatch.approvalStatus === "approved",
    `${fMatch.status} public=${J(PUBLIC_TAX.filter((k) => k in (pMatch || {})))} private=${!!tMatch}`);

  const refusedIds = ["f1_mismatch", "f1_noauth", "f1_badpct", "f1_priv_conflict", "f1_priv_pct", "f1_priv_vendor"];
  const f1Refused: Record<string, string> = {};
  for (const id of refusedIds) {
    const before = await stateOf(id);
    const r = await update(S, id, { stock: 3, title: "Edited title" });
    const unchanged = before === (await stateOf(id));
    f1Refused[id] = `${r.status}/${r.body.code}/${unchanged ? "unchanged" : "WRITTEN"}/${r.body.error === COMBO_TAX_NEEDS_REVIEW_MESSAGE ? "msg" : "?"}`;
  }
  record("F1b refused with 409 COMBO_TAX_NEEDS_REVIEW and NOTHING written to either document (not even the stock / title beside it): a gstPercent that differs from the rate, a gstPercent with no authoritative rate, a non-numeric gstPercent, public values conflicting with an existing private record (rate, or gstPercent vs the private rate), and a private record belonging to another seller; the message carries no tax value",
    Object.values(f1Refused).every((x) => x === "409/COMBO_TAX_NEEDS_REVIEW/unchanged/msg") && !/\d/.test(COMBO_TAX_NEEDS_REVIEW_MESSAGE),
    J(f1Refused));

  const fPriv = await update(S, "f1_priv_match", { stock: 9 });
  const pPriv = await getP("f1_priv_match");
  const tPriv = await getTax("f1_priv_match");
  record("F1c an existing MATCHING private record: the edit saves, the public legacy copies (incl. gstPercent) are removed, and the private record keeps its values and vendor (not overwritten)",
    fPriv.status === 200 && pPriv.stock === 9 && noPublicTax(pPriv) &&
    J(tPriv?.combo) === J(privMatch.combo) && tPriv?.vendorId === S && J(tPriv?.items) === "{}",
    `${fPriv.status} public=${J(PUBLIC_TAX.filter((k) => k in (pPriv || {})))} private=${J(tPriv?.combo)}`);

  const republish = await update(S, "f1_match", { gstPercent: 5 });
  record("F1d once removed, gstPercent cannot be put back on the Combo by a later edit (400 COMBO_TAX_FIELD_NOT_ALLOWED, nothing written)",
    republish.status === 400 && republish.body.code === "COMBO_TAX_FIELD_NOT_ALLOWED" && !("gstPercent" in (await getP("f1_match"))),
    `${republish.status}/${republish.body.code}`);

  await db.collection("products").doc("f1_single").set({
    ...BASE, title: "Lamp", name: "Lamp", slug: "f1-single", vendorId: S, vendorName: `Biz ${S}`,
    hsn: "9405", gstRate: 18, gstPercent: 12, approvalStatus: "approved", approved: true, active: true, featured: false, sales: 0,
  });
  const fSingle = await update(S, "f1_single", { stock: 4 });
  const pSingle = await getP("f1_single");
  record("F1e single product unchanged by Fix 1: an edit of a single product whose gstPercent differs from its gstRate still saves exactly as before, keeping hsn / gstRate / gstPercent public and writing no private record",
    fSingle.status === 200 && pSingle.stock === 4 && pSingle.hsn === "9405" && pSingle.gstRate === 18 && pSingle.gstPercent === 12 &&
    !(await getTax("f1_single")), `${fSingle.status} ${J({ hsn: "hsn" in pSingle, gstRate: "gstRate" in pSingle, gstPercent: "gstPercent" in pSingle })}`);

  // ============ R8 + M6. Orders, invoices, privacy ============
  await moderate(ID, { action: "approve" });
  await db.collection("products").doc("legacy_public").set({
    ...BASE, slug: "legacy-public", vendorId: S, vendorName: `Biz ${S}`, listingType: "set", hsn: "6204", gstRate: 12,
    setContents: [{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }],
    approvalStatus: "approved", approved: true, active: true, featured: false, sales: 0,
  });
  await db.collection("products").doc("single_lamp").set({
    ...BASE, title: "Brass Lamp", name: "Brass Lamp", slug: "lamp", vendorId: S, vendorName: `Biz ${S}`, sellingPrice: 1299, mrp: 1999,
    hsn: "9405", gstRate: 18, gstPercent: 18, approvalStatus: "approved", approved: true, active: true, featured: false, sales: 0,
  });
  process.env[SET_PURCHASE_GATE_ENV] = "true";
  const oNew = await webCod("buyer_5a_new", [{ id: ID, qty: 2 }]);
  const oLegacy = await webCod("buyer_5a_legacy", [{ id: "legacy_public", qty: 2 }]);
  const oSingle = await webCod("buyer_5a_single", [{ id: "single_lamp", qty: 1 }]);
  const oMob = await mobileCod("buyer_5a_mob", ID);
  delete process.env[SET_PURCHASE_GATE_ENV];
  const cNew = await confirm(oNew.orderId);
  const cLegacy = await confirm(oLegacy.orderId);
  const cSingle = await confirm(oSingle.orderId);
  const cMob = await confirm(oMob.orderId);
  const ord = async (id: string) => (await db.collection("orders").doc(id).get()).data() as any;
  const newO = await ord(oNew.orderId);
  const legO = await ord(oLegacy.orderId);
  const sinO = await ord(oSingle.orderId);
  const mobO = await ord(oMob.orderId);
  const strip = (it: any) => ({ gstRate: it.gstRate, hsn: it.hsn, grossValue: it.grossValue, taxableValue: it.taxableValue, gstAmount: it.gstAmount });
  // Same price, quantity and Combo-level rate (12); the HSN is each Combo's own
  // (the 5A Combo's was changed to 6211 in R3, the legacy one keeps 6204).
  const expectedCombo = computeLineTaxSnapshot(1299, 2, 12, "6211");
  const expectedLegacy = computeLineTaxSnapshot(1299, 2, 12, "6204");
  record("R8 invoice amounts UNCHANGED: a Stage 5A Combo (private Combo-level rate 12, item rates 5/12/18) gets exactly the tax snapshot line a pre-5A Combo with public rate 12 gets — computed from the Combo-level rate only, never from item rates; a single product's line is exactly its own public rate / HSN (18, 9405)",
    oNew.status === 200 && oLegacy.status === 200 && oSingle.status === 200 && cNew.status === 200 && cLegacy.status === 200 && cSingle.status === 200 &&
    J(strip(newO.taxSnapshot.items[0])) === J(strip(expectedCombo)) && J(strip(legO.taxSnapshot.items[0])) === J(strip(expectedLegacy)) &&
    expectedCombo.gstAmount === expectedLegacy.gstAmount && expectedCombo.taxableValue === expectedLegacy.taxableValue &&
    newO.taxSnapshot.totalGst === legO.taxSnapshot.totalGst &&
    J(strip(sinO.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(1299, 1, 18, "9405"))),
    `new=${J(strip(newO?.taxSnapshot?.items?.[0] || {}))} legacy=${J(strip(legO?.taxSnapshot?.items?.[0] || {}))} single=${J(strip(sinO?.taxSnapshot?.items?.[0] || {}))}`);

  const otNew = (await db.collection(OTAX).doc(oNew.orderId).get()).data() as any;
  const otSingle = await db.collection(OTAX).doc(oSingle.orderId).get();
  const tNow = await getTax(ID);
  const pNow = await getP(ID);
  record("R9 orderTaxPrivate/{orderId} freezes each Combo item's declaration at confirmation (by item id, with status); a single-product order writes none; the mobile Combo order is confirmed the same way",
    !!otNew && otNew.orderId === oNew.orderId && otNew.lines.length === 1 && otNew.lines[0].productId === ID &&
    otNew.lines[0].comboGstRate === 12 && otNew.lines[0].comboHsn === "6211" &&
    otNew.lines[0].items.every((it: any, k: number) => it.itemId === pNow.setContents[k].itemId && it.hsn === tNow.items[it.itemId].hsn &&
      it.gstRate === tNow.items[it.itemId].gstRate && it.taxClassificationStatus === "UNVERIFIED") &&
    !otSingle.exists && oMob.status === 200 && cMob.status === 200 && (await db.collection(OTAX).doc(oMob.orderId).get()).exists,
    `mob=${oMob.status}/${cMob.status} ${J(oMob.body).slice(0, 200)} single=${otSingle.exists} line=${J(otNew?.lines?.[0]).slice(0, 200)}`);

  const sellerDocs = (await db.collection("sellerOrders").get()).docs.map((d) => d.data());
  const storefront = setPresentationOf(pNow);
  const publicSurfaces: Record<string, unknown> = {
    product: pNow, legacyMigrated: await getP("legacy_combo"), webOrderLines: newO.items, mobileOrderLines: mobO.items,
    sellerOrders: sellerDocs.map((d: any) => d.items), storefront,
  };
  const leaks = Object.entries(publicSurfaces).filter(([, v]) => ct.containsTaxKeys(v)).map(([k]) => k);
  const itemRatesInSnapshot = newO.taxSnapshot.items.some((it: any) => it.gstRate !== 12);
  const orderLineKeys = [...new Set([...newO.items, ...mobO.items].flatMap((l: any) => l.setContents.flatMap((c: any) => Object.keys(c))))].sort().join(",");
  record("M6 deep scan: the public Combo, a migrated legacy Combo, the web and mobile order lines, the seller order records and the storefront presentation contain NO hsn / gstRate / taxClassificationStatus / comboTaxReview at any depth; order lines keep the Stage 4 item shape { name, qty, description? }; the invoice snapshot carries only the Combo-level rate (D-c)",
    leaks.length === 0 && !itemRatesInSnapshot && ["name,qty", "description,name,qty"].includes(orderLineKeys),
    `leaks=${J(leaks)} lineKeys=${orderLineKeys}`);

  // ============ F2. Order-time Combo items (Fix 2): all four order paths ============
  const OCI = ct.ORDER_COMBO_ITEMS_PRIVATE_COLLECTION;
  const IA = "i_00000000000000f1", IB = "i_00000000000000f2", IC = "i_00000000000000f3";
  // Two items share the name "Kurti" (distinct ids, distinct declarations).
  const F2_CONTENTS = [{ itemId: IA, name: "Kurti", qty: 1, description: "Cotton" }, { itemId: IB, name: "Kurti", qty: 1 }, { itemId: IC, name: "Dupatta", qty: 2 }];
  const decl = (hsn: string, gstRate: number) => ({ hsn, gstRate, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: new Date(0) });
  const F2_DECL: Record<string, unknown> = { [IA]: decl("6204", 5), [IB]: decl("6206", 12), [IC]: decl("6214", 18) };
  const f2Tax = (items: Record<string, unknown> = F2_DECL) =>
    ({ vendorId: S, combo: { hsn: "6204", gstRate: 12 }, items, comboTaxReview: { status: "UNVERIFIED", updatedAt: new Date(0) }, updatedAt: new Date(0) });
  const seedCombo = async (id: string, contents: unknown[] = F2_CONTENTS, tax: unknown = f2Tax()) => {
    await db.collection("products").doc(id).set({
      ...BASE, title: `Combo ${id}`, name: `Combo ${id}`, slug: id, vendorId: S, vendorName: `Biz ${S}`, stock: 50,
      listingType: "set", setContents: contents, approvalStatus: "approved", approved: true, active: true, featured: false, sales: 0,
    });
    if (tax) await db.collection(TAX).doc(id).set(tax as Record<string, unknown>);
  };
  const seedSingle = (id: string) => db.collection("products").doc(id).set({
    ...BASE, title: `Single ${id}`, name: `Single ${id}`, slug: id, vendorId: S, vendorName: `Biz ${S}`, stock: 50,
    hsn: "9405", gstRate: 18, gstPercent: 18, approvalStatus: "approved", approved: true, active: true, featured: false, sales: 0,
  });
  const setCart = async (uid: string, productIds: string[]) => {
    for (const d of (await db.collection("cart").where("userId", "==", uid).get()).docs) await d.ref.delete();
    for (const productId of productIds) await db.collection("cart").add({ userId: uid, savedForLater: false, quantity: 1, name: "x", price: 1, productId });
  };
  const webCodKey = async (uid: string, items: unknown[], idempotencyKey: string) => {
    const res = await webPlaceOrder(req("http://x/api/place-order", { ...BODY, paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey, items }, uid));
    return { status: res.status, body: await json(res), orderId: `${uid}_${idempotencyKey}` };
  };
  const mobileCodCart = async (uid: string, productIds: string[]) => {
    await setCart(uid, productIds);
    const idempotencyKey = key();
    const res = await mobilePlaceOrder(req("http://x/api/mobile/place-order", { ...BODY, deliverySlot: "", idempotencyKey }, uid));
    return { status: res.status, body: await json(res), orderId: `${uid}_${idempotencyKey}` };
  };
  const intentOf = async (uid: string) => {
    const docs = (await db.collection("paymentIntents").where("uid", "==", uid).get()).docs;
    return docs.length === 1 ? { id: docs[0].id, data: docs[0].data() as any } : null;
  };
  // Web / mobile ONLINE: the real create route (local fake Razorpay), then the
  // same finalize function the browser callback and the webhook both call.
  const webOnlineIntent = async (uid: string, items: unknown[]) => {
    control.reset();
    const res = await webCreateOrder(req("http://x/api/create-order", { ...BODY, items }, uid));
    return { status: res.status, body: await json(res), intent: await intentOf(uid) };
  };
  const mobileOnlineIntent = async (uid: string, productIds: string[]) => {
    await setCart(uid, productIds);
    control.reset();
    const res = await mobileCreatePaymentOrder(req("http://x/api/mobile/create-payment-order", { ...BODY, deliverySlot: "" }, uid));
    return { status: res.status, body: await json(res), intent: await intentOf(uid) };
  };
  const finalizeWeb = (intent: { id: string; data: any }, paymentId: string, source = "browser") =>
    finalizeOnlineOrder({ razorpayPaymentId: paymentId, razorpayOrderId: intent.id, intent: intent.data, capturedAmountPaise: Number(intent.data.expectedAmountPaise), source });
  const finalizeMobile = (intent: { id: string; data: any }, paymentId: string, source = "mobile-app") =>
    finalizeMobileOnlineOrder({ razorpayPaymentId: paymentId, razorpayOrderId: intent.id, intent: intent.data, capturedAmountPaise: Number(intent.data.expectedAmountPaise), source });
  const oci = async (orderId: string) => { const s = await db.collection(OCI).doc(orderId).get(); return s.exists ? (s.data() as any) : null; };
  const otp = async (orderId: string) => { const s = await db.collection(OTAX).doc(orderId).get(); return s.exists ? (s.data() as any) : null; };
  const ord2 = async (id: string) => (await db.collection("orders").doc(id).get()).data() as any;
  const hasKeyDeep = (v: unknown, k: string): boolean =>
    Array.isArray(v) ? v.some((x) => hasKeyDeep(x, k)) : !!v && typeof v === "object" && Object.entries(v as object).some(([kk, x]) => kk === k || hasKeyDeep(x, k));
  const triples = (items: any[]) => J((items || []).map((i) => [i.itemId, i.name, i.qty]));
  const declOut = (items: any[]) => J((items || []).map((i) => [i.itemId, i.hsn, i.gstRate, i.declaration]));
  const PURCHASED = J([[IA, "Kurti", 1], [IB, "Kurti", 1], [IC, "Dupatta", 2]]);
  const DECLARED = J([[IA, "6204", 5, "DECLARED"], [IB, "6206", 12, "DECLARED"], [IC, "6214", 18, "DECLARED"]]);

  process.env[SET_PURCHASE_GATE_ENV] = "true";
  await seedCombo("f2_combo");
  await seedSingle("f2_single");

  // ---- F2a: all four paths, unchanged Combo, single + Combo mixed carts ----
  const wc = await webCod("f2_wc", [{ id: "f2_single", qty: 1 }, { id: "f2_combo", qty: 1 }]);
  const mc = await mobileCodCart("f2_mc", ["f2_single", "f2_combo"]);
  const wi = await webOnlineIntent("f2_wo", [{ id: "f2_single", qty: 1 }, { id: "f2_combo", qty: 1 }]);
  const mi = await mobileOnlineIntent("f2_mo", ["f2_single", "f2_combo"]);
  const wiFields = wi.intent?.data ?? {};
  const miFields = mi.intent?.data ?? {};
  // The Combo's position in a list of lines (mobile carts are read in
  // document-id order, so it is not always the second line).
  const comboIdx = (lines: any[], idKey: string) => (lines || []).findIndex((l: any) => l?.[idKey] === "f2_combo");
  const intentPrivateOk = (f: any, lines: any[], idKey: string) =>
    Array.isArray(f.comboItemsPrivate) && f.comboItemsPrivate.length === 1 && comboIdx(lines, idKey) >= 0 &&
    f.comboItemsPrivate[0].lineIndex === comboIdx(lines, idKey) &&
    f.comboItemsPrivate[0].productId === "f2_combo" && triples(f.comboItemsPrivate[0].items) === PURCHASED;
  record("F2a-1 web online + mobile online: the payment intent carries the order-time Combo items (ids from the same product read as the priced lines) in a SEPARATE server-only field; the intent's public line data (pricing.items / items) has no itemId",
    wi.status === 200 && mi.status === 200 && intentPrivateOk(wiFields, wiFields.pricing?.items, "id") && intentPrivateOk(miFields, miFields.items, "productId") &&
      !hasKeyDeep(wiFields.pricing, "itemId") && !hasKeyDeep(miFields.items, "itemId") &&
      !hasKeyDeep(wi.body, "itemId") && !hasKeyDeep(mi.body, "itemId") && !("comboItemsPrivate" in wi.body) && !("comboItemsPrivate" in mi.body),
    `${wi.status}/${mi.status} web=${J(wiFields.comboItemsPrivate)} mob=${J(miFields.comboItemsPrivate)}`);

  const wf = await finalizeWeb(wi.intent!, "pay_f2_web_1");
  const mf = await finalizeMobile(mi.intent!, "pay_f2_mob_1");
  const wo = (wf as any).orderId as string;
  const mo = (mf as any).orderId as string;
  const fourIds = { wc: wc.orderId, mc: mc.orderId, wo, mo };
  const fourOci: Record<string, any> = {};
  for (const [k, id] of Object.entries(fourIds)) fourOci[k] = await oci(id);
  const comboLineOf = (o: any) => (o?.items || []).findIndex((l: any) => (l?.productId ?? l?.id) === "f2_combo");
  const ociOk = (d: any, id: string, o: any) =>
    !!d && d.orderId === id && Array.isArray(d.lines) && d.lines.length === 1 && comboLineOf(o) >= 0 && d.lines[0].lineIndex === comboLineOf(o) &&
    o.items[comboLineOf(o)].listingType === "set" &&
    d.lines[0].productId === "f2_combo" && triples(d.lines[0].items) === PURCHASED && !ct.containsTaxKeys(d);
  const fourOrders: Record<string, any> = {};
  for (const [k, id] of Object.entries(fourIds)) fourOrders[k] = await ord2(id);
  record("F2a-2 web COD, mobile COD, web online and mobile online (each a single + Combo mixed cart) all create orderComboItemsPrivate/{orderId} with the order: one line, whose lineIndex is the Combo's own line in that order, the purchased items with their ids (duplicate name \"Kurti\" kept as two ids), no tax data",
    wc.status === 200 && mc.status === 200 && wf.kind === "created" && mf.kind === "created" &&
      Object.entries(fourIds).every(([k, id]) => ociOk(fourOci[k], id, fourOrders[k])) &&
      Object.values(fourOrders).every((o) => !!o && Array.isArray(o.items) && o.items.length === 2),
    `${wc.status}/${mc.status}/${wf.kind}/${mf.kind} ${J(Object.fromEntries(Object.entries(fourOci).map(([k, d]) => [k, d ? [d.lines?.[0]?.lineIndex, comboLineOf(fourOrders[k])] : null])))}`);

  const lineKeysOf = (o: any) => [...new Set((o?.items || []).flatMap((l: any) => (l.setContents || []).flatMap((c: any) => Object.keys(c))))].sort().join(",");
  record("F2a-3 the public order lines keep the Stage 4 shape on all four paths: no itemId and no comboItemsPrivate anywhere in the order document",
    Object.values(fourOrders).every((o) => !hasKeyDeep(o, "itemId") && !hasKeyDeep(o, "comboItemsPrivate") && ["description,name,qty"].includes(lineKeysOf(o))),
    J(Object.fromEntries(Object.entries(fourOrders).map(([k, o]) => [k, lineKeysOf(o)]))));

  const fourConf: Record<string, number> = {};
  for (const [k, id] of Object.entries(fourIds)) fourConf[k] = (await confirm(id)).status;
  const fourOtp: Record<string, any> = {};
  for (const [k, id] of Object.entries(fourIds)) fourOtp[k] = await otp(id);
  const otpOk = (d: any, o: any) => !!d && d.lines.length === 1 && d.lines[0].lineIndex === comboLineOf(o) && d.lines[0].itemsSource === "ORDER_TIME_SNAPSHOT" &&
    triples(d.lines[0].items) === PURCHASED && declOut(d.lines[0].items) === DECLARED && d.lines[0].comboGstRate === 12;
  record("F2a-4 confirmation of each of the four orders freezes the PURCHASED items in orderTaxPrivate, each matched to its own declaration by id (the two \"Kurti\" items get their own 6204/5 and 6206/12)",
    Object.values(fourConf).every((s) => s === 200) && Object.entries(fourOtp).every(([k, d]) => otpOk(d, fourOrders[k])),
    `${J(fourConf)} ${J(Object.fromEntries(Object.entries(fourOtp).map(([k, d]) => [k, d ? declOut(d.lines?.[0]?.items) : null])))}`);

  const sellerDocsF2 = (await db.collection("sellerOrders").get()).docs.map((d) => d.data());
  record("F2a-5 seller order records built at confirmation carry no itemId and no comboItemsPrivate",
    sellerDocsF2.length > 0 && !hasKeyDeep(sellerDocsF2, "itemId") && !hasKeyDeep(sellerDocsF2, "comboItemsPrivate"), `records=${sellerDocsF2.length}`);

  // ---- F2b: retries and duplicate callbacks ----
  const wcKey = key();
  const wcR1 = await webCodKey("f2_wcr", [{ id: "f2_combo", qty: 1 }], wcKey);
  const ociR1 = J(await oci(wcR1.orderId));
  const wcR2 = await webCodKey("f2_wcr", [{ id: "f2_combo", qty: 1 }], wcKey);
  const ociR2 = J(await oci(wcR1.orderId));
  const otherKey = (await db.collection(OCI).get()).docs.filter((d) => d.id.startsWith("f2_wcr_")).length;
  const wfAgain = await finalizeWeb(wi.intent!, "pay_f2_web_1", "webhook");
  const mfAgain = await finalizeMobile(mi.intent!, "pay_f2_mob_1", "webhook");
  const wDup = await finalizeWeb(wi.intent!, "pay_f2_web_2", "webhook");
  const mDup = await finalizeMobile(mi.intent!, "pay_f2_mob_2", "webhook");
  const dupPrivate = [await oci(onlineOrderIdFor("pay_f2_web_2")), await oci(onlineOrderIdFor("pay_f2_mob_2"))];
  // A second payment is recorded as an inert duplicate (orders/{paymentId}
  // with duplicateIntentPayment = the first payment) and reported "already".
  const dupRecords = [await ord2(onlineOrderIdFor("pay_f2_web_2")), await ord2(onlineOrderIdFor("pay_f2_mob_2"))];
  record("F2b-1 retries write nothing new: a repeated web COD request (same idempotency key) keeps the one private record unchanged; a repeated web / mobile callback (same payment, from the webhook) is 'already'; a SECOND payment on the same intent is an inert duplicate with NO private record of its own; the original records are unchanged",
    wcR1.status === 200 && ociR1 !== "null" && ociR1 === ociR2 && otherKey === 1 &&
      wfAgain.kind === "already" && mfAgain.kind === "already" && wDup.kind === "already" && mDup.kind === "already" &&
      dupRecords[0]?.duplicateIntentPayment === "pay_f2_web_1" && dupRecords[1]?.duplicateIntentPayment === "pay_f2_mob_1" &&
      dupPrivate.every((d) => d === null) && ociOk(await oci(wo), wo, fourOrders.wo) && ociOk(await oci(mo), mo, fourOrders.mo),
    `retry=${wcR2.status} ${wfAgain.kind}/${mfAgain.kind} dup=${wDup.kind}/${mDup.kind} dupOf=${J(dupRecords.map((d) => d?.duplicateIntentPayment ?? null))} dupPrivate=${J(dupPrivate.map((d) => !!d))}`);

  const otpBefore = J(await otp(wc.orderId));
  const confirmedAtBefore = millis((await ord2(wc.orderId)).confirmedAt);
  const reconf = await confirm(wc.orderId);
  record("F2b-2 confirmation retry: confirming an already-confirmed Combo order changes nothing (orderTaxPrivate and confirmedAt identical)",
    reconf.status === 200 && reconf.body.alreadyConfirmed === true && J(await otp(wc.orderId)) === otpBefore &&
      millis((await ord2(wc.orderId)).confirmedAt) === confirmedAtBefore, `${reconf.status} ${J(reconf.body)}`);

  // ---- F2c: seller edits AFTER placement, BEFORE confirmation (real update route) ----
  const editCases: Record<string, (rows: any[]) => any[]> = {
    add: (rows) => [...rows, { name: "Stole", qty: 1, hsn: "6117", gstRate: 12 }],
    remove: (rows) => rows.filter((r) => r.itemId !== IB),
    renameQty: (rows) => rows.map((r) => (r.itemId === IA ? { ...r, name: "Kurta", qty: 3 } : r)),
    reorder: (rows) => [...rows].reverse(),
  };
  const editOut: Record<string, string> = {};
  let editOk = true;
  for (const [name, change] of Object.entries(editCases)) {
    const pid = `f2_edit_${name}`;
    await seedCombo(pid);
    // Alternate the paths: web COD, mobile COD, web online, mobile online.
    let orderId = "";
    if (name === "add") orderId = (await webCod(`f2_e_${name}`, [{ id: pid, qty: 1 }])).orderId;
    if (name === "remove") orderId = (await mobileCodCart(`f2_e_${name}`, [pid])).orderId;
    if (name === "renameQty") { const i = await webOnlineIntent(`f2_e_${name}`, [{ id: pid, qty: 1 }]); orderId = ((await finalizeWeb(i.intent!, `pay_f2_e_${name}`)) as any).orderId; }
    if (name === "reorder") { const i = await mobileOnlineIntent(`f2_e_${name}`, [pid]); orderId = ((await finalizeMobile(i.intent!, `pay_f2_e_${name}`)) as any).orderId; }
    flagOn();
    const u = await update(S, pid, { setContents: change(await editorItems(pid)) });
    flagOff();
    const nowContents = J((await getP(pid)).setContents.map((c: any) => [c.itemId, c.name, c.qty]));
    const c = await confirm(orderId);
    const d = await otp(orderId);
    const items = d?.lines?.[0]?.items ?? [];
    const taxNow = await getTax(pid);
    // Declarations are whatever the private record holds NOW for each
    // PURCHASED id (an id the edit removed is NOT_DECLARED) — never by name.
    const expected = J([IA, IB, IC].map((id) => (taxNow?.items?.[id] ? "DECLARED" : "NOT_DECLARED")));
    const pass = u.status === 200 && c.status === 200 && d?.lines?.[0]?.itemsSource === "ORDER_TIME_SNAPSHOT" &&
      triples(items) === PURCHASED && J(items.map((i: any) => i.declaration)) === expected &&
      nowContents !== PURCHASED && J((await ord2(orderId)).items[0].setContents.map((x: any) => [x.name, x.qty])) === J([["Kurti", 1], ["Kurti", 1], ["Dupatta", 2]]);
    editOk = editOk && pass;
    editOut[name] = `${pass ? "ok" : "FAIL"} upd=${u.status} conf=${c.status} private=${triples(items)} decl=${J(items.map((i: any) => i.declaration))} now=${nowContents}`;
  }
  record("F2c a seller edit made after the order was placed — an item ADDED (web COD), REMOVED (mobile COD), RENAMED with a new quantity (web online), REORDERED (mobile online) — does not reach the confirmed private snapshot: it holds the purchased items (ids, names, quantities, order), each declaration found by id only, and the public order line is unchanged",
    editOk, J(editOut));

  // ---- F2d: missing item ids / missing declarations ----
  await seedCombo("f2_legacy", [{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }], null);
  const lg = await webCod("f2_lg", [{ id: "f2_legacy", qty: 1 }]);
  const lgPrivate = await oci(lg.orderId);
  // After placement the Combo is given ids and declarations (as a later
  // migration / edit would): a purchased item without an id must still NOT
  // be matched to them by name or position.
  await db.collection("products").doc("f2_legacy").update({ setContents: [{ itemId: IA, name: "Kurti", qty: 1 }, { itemId: IB, name: "Pant", qty: 1 }] });
  await db.collection(TAX).doc("f2_legacy").set(f2Tax({ [IA]: decl("6204", 5), [IB]: decl("6203", 12) }));
  const lgC = await confirm(lg.orderId);
  const lgOt = await otp(lg.orderId);
  record("F2d-1 a Combo bought with legacy items (no ids): the private snapshot records itemId null; at confirmation every item is ITEM_ID_MISSING with null HSN / rate — even though the product later gained ids and declarations for items of the same names",
    lg.status === 200 && triples(lgPrivate?.lines?.[0]?.items) === J([[null, "Kurti", 1], [null, "Pant", 1]]) && lgC.status === 200 &&
      lgOt?.lines?.[0]?.itemsSource === "ORDER_TIME_SNAPSHOT" && declOut(lgOt.lines[0].items) === J([[null, null, null, "ITEM_ID_MISSING"], [null, null, null, "ITEM_ID_MISSING"]]),
    `${lg.status}/${lgC.status} ${declOut(lgOt?.lines?.[0]?.items)}`);

  await seedCombo("f2_partial", F2_CONTENTS, f2Tax({ [IA]: decl("6204", 5) }));
  const pt = await mobileCodCart("f2_pt", ["f2_partial"]);
  const ptC = await confirm(pt.orderId);
  const ptOt = await otp(pt.orderId);
  record("F2d-2 purchased items whose ids have no private declaration are NOT_DECLARED (null HSN / rate); the declared one is DECLARED — no substitution from the other \"Kurti\"",
    pt.status === 200 && ptC.status === 200 &&
      declOut(ptOt?.lines?.[0]?.items) === J([[IA, "6204", 5, "DECLARED"], [IB, null, null, "NOT_DECLARED"], [IC, null, null, "NOT_DECLARED"]]),
    `${pt.status}/${ptC.status} ${declOut(ptOt?.lines?.[0]?.items)}`);

  // ---- F2e: absent / malformed private snapshot ----
  const ab = await webCod("f2_ab", [{ id: "f2_combo", qty: 1 }]);
  await db.collection(OCI).doc(ab.orderId).delete(); // as an order placed before Fix 2 has none
  const mf2 = await webCod("f2_mf", [{ id: "f2_combo", qty: 1 }]);
  await db.collection(OCI).doc(mf2.orderId).set({ orderId: mf2.orderId, lines: [{ lineIndex: 0, productId: "f2_combo", items: [{ itemId: 42, name: "Kurti", qty: 1 }] }] });
  const wr = await webCod("f2_wr", [{ id: "f2_combo", qty: 1 }]);
  await db.collection(OCI).doc(wr.orderId).set({ orderId: wr.orderId, lines: [{ lineIndex: 0, productId: "another_product", items: [{ itemId: IA, name: "Kurti", qty: 1 }] }] });
  const absentOut: Record<string, string> = {};
  for (const [k, id] of Object.entries({ absent: ab.orderId, malformed: mf2.orderId, wrongProduct: wr.orderId })) {
    const c = await confirm(id);
    const d = await otp(id);
    absentOut[k] = `${c.status}/${d?.lines?.[0]?.itemsSource}/${d?.lines?.[0]?.items?.length}/${d?.lines?.[0]?.comboGstRate}`;
  }
  record("F2e-1 a Combo order with NO order-time record (placed before Fix 2), a MALFORMED one, or one for another product still confirms (Combo-level invoice unchanged) with itemsSource UNAVAILABLE and no items — the product's current contents are never used instead",
    Object.values(absentOut).every((x) => x === "200/UNAVAILABLE/0/12"), J(absentOut));

  // A malformed / mismatched private field on an ONLINE intent: finalize
  // creates the order but no private record (nothing repaired or re-pointed).
  const bi = await webOnlineIntent("f2_bi", [{ id: "f2_combo", qty: 1 }]);
  await db.collection("paymentIntents").doc(bi.intent!.id).update({ comboItemsPrivate: [{ lineIndex: 0, productId: "f2_combo", items: [{ itemId: IA, name: "Renamed", qty: 1 }] }] });
  const biIntent = await intentOf("f2_bi");
  const bf = await finalizeWeb(biIntent!, "pay_f2_bi");
  const bfId = (bf as any).orderId as string;
  record("F2e-2 an online intent whose private items no longer match its own priced line: finalize still creates the order (unchanged) but writes NO private record; confirmation then reports UNAVAILABLE",
    bf.kind === "created" && (await oci(bfId)) === null && (await confirm(bfId)).status === 200 && (await otp(bfId))?.lines?.[0]?.itemsSource === "UNAVAILABLE",
    `${bf.kind} private=${J(await oci(bfId))}`);

  // ---- F2f: single product only ----
  const sw = await webCod("f2_sw", [{ id: "f2_single", qty: 1 }]);
  const sm = await mobileCodCart("f2_sm", ["f2_single"]);
  const swi = await webOnlineIntent("f2_swi", [{ id: "f2_single", qty: 1 }]);
  const smi = await mobileOnlineIntent("f2_smi", ["f2_single"]);
  const swf = await finalizeWeb(swi.intent!, "pay_f2_swi");
  const smf = await finalizeMobile(smi.intent!, "pay_f2_smi");
  const singleIds = [sw.orderId, sm.orderId, (swf as any).orderId, (smf as any).orderId];
  const singleConf = [];
  for (const id of singleIds) singleConf.push((await confirm(id)).status);
  const singlePrivate = [];
  for (const id of singleIds) singlePrivate.push([!!(await oci(id)), !!(await otp(id))]);
  const sOrder = await ord2(sw.orderId);
  record("F2f single-product orders on all four paths: no comboItemsPrivate on the intent, no orderComboItemsPrivate and no orderTaxPrivate record; the order line and invoice line are exactly the product's own (18 / 9405)",
    sw.status === 200 && sm.status === 200 && swf.kind === "created" && smf.kind === "created" && singleConf.every((s) => s === 200) &&
      !("comboItemsPrivate" in (swi.intent?.data ?? {})) && !("comboItemsPrivate" in (smi.intent?.data ?? {})) &&
      singlePrivate.every(([a, b]) => !a && !b) && J(sOrder.taxSnapshot.items[0].gstRate) === "18" && sOrder.taxSnapshot.items[0].hsn === "9405" &&
      !("listingType" in sOrder.items[0]),
    `${J(singleConf)} ${J(singlePrivate)}`);

  delete process.env[SET_PURCHASE_GATE_ENV];

  // ============ R10. Single product create / update unchanged ============
  flagOn();
  const sc = await create(S, { ...BASE, title: "Brass Lamp 2", slug: "lamp2", hsn: " 9405 ", gstRate: 18 });
  flagOff();
  const sp = await getP(sc.body.productId);
  await approveDirect(sc.body.productId);
  const su = await update(S, sc.body.productId, { hsn: "9406", gstRate: 12 });
  const sp2 = await getP(sc.body.productId);
  record("R10 single products are untouched by Stage 5A: hsn / gstRate stay on the product exactly as sent, no private record is written, and a GST edit on an approved single product is judged exactly as before (no itemTax / comboTax)",
    sc.status === 200 && sp.hsn === " 9405 " && sp.gstRate === 18 && !(await getTax(sc.body.productId)) &&
    su.status === 200 && sp2.hsn === "9406" && sp2.gstRate === 12 &&
    !(sp2.reReviewFields || []).some((f: string) => f === "itemTax" || f === "comboTax") && !(await getTax(sc.body.productId)),
    `${sc.status}/${su.status} hsn=${J(sp?.hsn)} rr=${J(sp2?.reReviewFields)}`);

  record("R11 both switches are OFF at the end of the suite",
    process.env[SET_PRODUCTS_FLAG_ENV] === undefined && process.env[SET_PURCHASE_GATE_ENV] === undefined);
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
