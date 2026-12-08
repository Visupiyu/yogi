/*
 * LOCAL-ONLY emulator regression harness — Set Products P3 (seller form +
 * admin moderation), end to end through the real routes.
 * ---------------------------------------------------------------------------
 *   app/api/seller/set-products-availability (new), create-product,
 *   update-product, admin products moderation, and the order paths (to prove
 *   sets stay unpurchasable). Payloads are built with the SAME helpers the
 *   seller form uses (lib/products/setContentsForm.ts, pickSellerProductFields,
 *   sellerEditPayload).
 *
 * Proves: the availability endpoint is signed-in only and reports only the
 * creation switch; a seller creates a set through the form's payload builder
 * and edits it (unchanged contents: no re-review; changed contents on an
 * approved set: re-review); the form surfaces exactly the server's validation
 * errors; single products are unchanged; listingType stays fixed; Pending /
 * Blocked / GST-ineligible sellers are refused; another seller cannot edit;
 * admins (and only admins) moderate a set and its contents are what the
 * admin card displays; with the switches OFF nothing can be created and an
 * approved set cannot be bought or seen.
 *
 * Firestore EMULATOR only; `razorpay` aliased to the local fake. Switches are
 * set only inside this process and both end OFF.
 *
 * Run:  npm test -- set-products-p3
 */
import crypto from "node:crypto";
import { requireLoopbackEmulators } from "../set-tax-5a/emulatorHost.mts";

// Stage 5A (D5): a LOOPBACK emulator host and a demo-* project only — not
// merely "some host is set".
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
const { GET: availability } = await import("../../../app/api/seller/set-products-availability/route.ts");
const { POST: createProduct } = await import("../../../app/api/seller/create-product/route.ts");
const { POST: updateProduct } = await import("../../../app/api/seller/update-product/route.ts");
const { POST: moderateRoute } = await import("../../../app/api/admin/products/[id]/moderation/route.ts");
const { POST: webPlaceOrder } = await import("../../../app/api/place-order/route.ts");
const { POST: mobilePlaceOrder } = await import("../../../app/api/mobile/place-order/route.ts");
const { SET_PRODUCTS_FLAG_ENV } = await import("../../../lib/products/setProductsFlag.ts");
const { SET_PURCHASE_GATE_ENV } = await import("../../../lib/products/setPurchaseGate.ts");
const { pickSellerProductFields } = await import("../../../lib/products/sellerProductFields.ts");
const { sellerEditPayload } = await import("../../../lib/products/sellerProductEdit.ts");
const form = await import("../../../lib/products/setContentsForm.ts");
const { comboEditorView, PRODUCT_TAX_PRIVATE_COLLECTION } = await import("../../../lib/products/comboTax.ts");
const { isProductVisible } = await import("../../../lib/products/visibility.ts");

const db = getAdminDb();

type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const COLLECTIONS = ["products", "orders", "cart", "vendors", "vendors_public", "counters", "rateLimits", "notifications",
  "audit_logs", "adminLogs", "settings", "users", "paymentIntents", "couponRedemptions", "sellerOrders",
  PRODUCT_TAX_PRIVATE_COLLECTION, "orderTaxPrivate"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const ADMIN_UID = "admin_p3";
const S = "seller_p3";            // Approved, unregistered GST (may list)
const S2 = "seller_p3_other";     // Approved, a different seller
const PD = "seller_p3_pending";
const BL = "seller_p3_blocked";
const S3 = "seller_p3_stage2";   // Approved, unregistered GST — Stage 2 cases 13-16
const GST = "seller_p3_gst";      // Approved, REGISTERED but GSTIN not verified -> may not list

function req(url: string, body: unknown, uid: string | null, method = "POST", email = uid ? `${uid}@example.com` : "") {
  return new Request(url, {
    method,
    headers: { ...(uid ? { authorization: `Bearer test:${uid}:${email}:true` } : {}), "content-type": "application/json" },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
}
async function json(res: Response): Promise<any> { return res.json().catch(() => ({})); }
async function avail(uid: string | null) {
  const res = await availability(req("http://x/api/seller/set-products-availability", null, uid, "GET"));
  return { status: res.status, body: await json(res) };
}
async function create(uid: string, product: Record<string, unknown>) {
  const res = await createProduct(req("http://x/api/seller/create-product", { product }, uid));
  return { status: res.status, body: await json(res) };
}
async function update(uid: string, productId: string, product: Record<string, unknown>) {
  const res = await updateProduct(req("http://x/api/seller/update-product", { productId, product }, uid));
  return { status: res.status, body: await json(res) };
}
async function moderate(id: string, body: unknown, uid = ADMIN_UID, email = ADMIN_EMAIL) {
  const res = await moderateRoute(req(`http://x/api/admin/products/${id}/moderation`, body, uid, "POST", email), { params: Promise.resolve({ id }) });
  return { status: res.status, body: await json(res) };
}
async function getP(id: string) { return (await db.collection("products").doc(id).get()).data() as any; }
// Stage 5A: what the seller's edit page gives ProductForm — the public product
// with the seller's private HSN / GST declarations merged back in.
async function editorOf(id: string) {
  const tax = (await db.collection(PRODUCT_TAX_PRIVATE_COLLECTION).doc(id).get()).data() ?? null;
  return { ...comboEditorView(await getP(id), tax), id } as any;
}
// The public contents without the server-minted item ids (for comparisons).
const pub = (list: any) => (Array.isArray(list) ? list.map(({ itemId: _id, ...rest }: any) => rest) : list);
type Row = { itemId?: string; name: string; qty: string; description: string; hsn?: string; gstRate?: string };
const flagOn = () => { process.env[SET_PRODUCTS_FLAG_ENV] = "true"; };
const flagOff = () => { delete process.env[SET_PRODUCTS_FLAG_ENV]; };

// What the seller form holds before submit (its "Basic", pricing, inventory,
// images … sections), WITHOUT the listing fields.
const FORM_BASE = {
  title: "Cotton Kurti Set", description: "3-piece set", brand: "Lumo", categoryId: "FASHION", sellingPrice: 1299, mrp: 1999,
  stock: 10, gstRate: 5, hsn: "6204", thumbnail: "https://x/k.jpg", images: ["https://x/k.jpg"], slug: "cotton-kurti-set", variants: [],
  specifications: { Fabric: "Cotton" }, warranty: "", returnDays: 7, sku: "KS-1",
};
// Exactly how ProductForm builds the CREATE body.
function formCreateBody(base: Record<string, unknown>, listingType: "single" | "set", rows: Row[]) {
  let setContents: unknown = undefined;
  if (listingType === "set") {
    const r = form.setContentsForSubmit(rows);
    if (!r.ok) return { ok: false as const, errors: r.errors };
    setContents = r.setContents;
  }
  return { ok: true as const, body: pickSellerProductFields(form.applyListingFields(base, { listingType, setContents })) };
}
// Exactly how ProductForm builds the EDIT body.
function formEditBody(existing: Record<string, unknown>, formState: Record<string, unknown>, rows: Row[] | null) {
  const listingType = existing.listingType === "set" ? "set" : "single";
  let setContents: unknown = undefined;
  if (listingType === "set" && rows) {
    const r = form.setContentsForSubmit(rows, existing.setContents);
    if (!r.ok) return { ok: false as const, errors: r.errors };
    setContents = r.setContents;
  }
  return { ok: true as const, body: sellerEditPayload(existing, form.applyListingFields(formState, { listingType, setContents })) };
}
// Stage 5A: each row also carries the seller's HSN code and GST rate.
const ROWS: Row[] = [
  { name: "Kurti", qty: "1", description: "Cotton, straight cut", hsn: "6204", gstRate: "5" },
  { name: "Pant", qty: "1", description: "", hsn: "6203", gstRate: "5" },
  { name: "Dupatta", qty: "1", description: "", hsn: "6214", gstRate: "12" },
];

async function seed() {
  await db.collection("settings").doc("global").set({
    commissionEnabled: false, commissionRate: 0, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  const vendor = (uid: string, status: string, taxProfile: Record<string, unknown> = { gstStatus: "UNREGISTERED" }) =>
    db.collection("vendors").add({ uid, businessName: `Biz ${uid}`, status, kycStatus: status, taxProfile });
  await vendor(S, "Approved");
  await vendor(S2, "Approved");
  await vendor(S3, "Approved");
  await vendor(PD, "Pending");
  await vendor(BL, "Blocked");
  await vendor(GST, "Approved", { gstStatus: "REGISTERED", gstin: "27AAAAA0000A1Z5" });
}

try {
  await clearAll();
  await seed();

  // ============ 1. Availability endpoint ============
  const a0 = await avail(null);
  const a1 = await avail(S);
  process.env[SET_PURCHASE_GATE_ENV] = "true";
  const a2 = await avail(S);              // the PURCHASE gate must not leak into this answer
  delete process.env[SET_PURCHASE_GATE_ENV];
  process.env[SET_PRODUCTS_FLAG_ENV] = "TRUE";
  const a3 = await avail(S);
  flagOn();
  const a4 = await avail(S);
  flagOff();
  record("1  availability endpoint: signed-out 401; reports ONLY { enabled } — false by default, false for the purchase gate or a non-exact value, true only when the creation switch is exactly \"true\"",
    a0.status === 401 && a1.status === 200 && JSON.stringify(a1.body) === '{"enabled":false}' &&
    JSON.stringify(a2.body) === '{"enabled":false}' && a3.body.enabled === false &&
    a4.status === 200 && JSON.stringify(a4.body) === '{"enabled":true}',
    `${a0.status} ${JSON.stringify(a1.body)} ${JSON.stringify(a2.body)} ${JSON.stringify(a3.body)} ${JSON.stringify(a4.body)}`);

  // ============ 2. Switch OFF: no set can be created ============
  const off = formCreateBody(FORM_BASE, "set", ROWS);
  const offRes = off.ok ? await create(S, off.body) : { status: 0, body: {} };
  record("2  creation switch OFF: a set built by the form is refused (403 SET_PRODUCTS_DISABLED) and nothing is created",
    offRes.status === 403 && offRes.body.code === "SET_PRODUCTS_DISABLED" &&
    (await db.collection("products").where("vendorId", "==", S).get()).empty, `${offRes.status}/${offRes.body.code}`);

  // ============ 3. Seller creates a set through the form's payload ============
  flagOn();
  const built = formCreateBody(FORM_BASE, "set", ROWS);
  const c = built.ok ? await create(S, built.body) : { status: 0, body: {} };
  const SETID = c.body.productId as string;
  const stored = SETID ? await getP(SETID) : null;
  record("3  a seller creates a set through the exact payload the form sends: 200, stored listingType \"set\" with cleaned contents, pending review and hidden, vendorId from the token",
    c.status === 200 && stored?.listingType === "set" && stored?.approvalStatus === "pending" && stored?.active === false &&
    stored?.vendorId === S &&
    JSON.stringify(pub(stored?.setContents)) === JSON.stringify([{ name: "Kurti", qty: 1, description: "Cotton, straight cut" }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }]),
    `${c.status} ${JSON.stringify(stored?.setContents)}`);

  // ============ 4. Validation errors surfaced exactly ============
  const badRows = [{ name: "Kurti", qty: "0", description: "" }, { name: "   ", qty: "2", description: "d".repeat(201) }];
  const clientCheck = form.setContentsForSubmit(badRows);
  // What the server answers to the same rows (the form never sends them;
  // this proves the messages the form shows are the server's).
  const serverAns = await create(S, pickSellerProductFields(form.applyListingFields(FORM_BASE, { listingType: "set", setContents: form.rowsToSetContents(badRows) })));
  record("4  validation errors: the form's pre-submit check refuses invalid rows with EXACTLY the messages the server returns for them (400 INVALID_SET_CONTENTS)",
    !clientCheck.ok && serverAns.status === 400 && serverAns.body.code === "INVALID_SET_CONTENTS" &&
    JSON.stringify((clientCheck as any).errors) === JSON.stringify(serverAns.body.errors),
    `client=${JSON.stringify((clientCheck as any).errors)} server=${JSON.stringify(serverAns.body.errors)}`);

  // ============ 5. Single products unchanged ============
  const single = formCreateBody({ ...FORM_BASE, title: "Brass Lamp", slug: "brass-lamp", sku: "LMP-1" }, "single", ROWS);
  const sc = single.ok ? await create(S, single.body) : { status: 0, body: {} };
  const sStored = sc.body.productId ? await getP(sc.body.productId) : null;
  record("5  a single product built by the form (even with set rows left in form state) sends no set fields and is stored exactly as before",
    single.ok && !("listingType" in single.body) && !("setContents" in single.body) &&
    sc.status === 200 && !("listingType" in (sStored || {})) && !("setContents" in (sStored || {})),
    `${sc.status}`);
  flagOff();

  // ============ 6. Editing: unchanged / changed contents, re-review ============
  await db.collection("products").doc(SETID).update({ approvalStatus: "approved", approved: true, active: true });
  const live = await editorOf(SETID);
  const unchanged = formEditBody(live, { ...live, stock: 12 }, form.setContentsToRows(live.setContents));
  const u1 = unchanged.ok ? await update(S, SETID, unchanged.body) : { status: 0, body: {} };
  const afterU1 = await getP(SETID);
  const editor6 = await editorOf(SETID);
  const changedRows = [...form.setContentsToRows(editor6.setContents), { name: "Potli bag", qty: "1", description: "", hsn: "4202", gstRate: "12" }];
  const changed = formEditBody(editor6, { ...editor6 }, changedRows);
  const u2 = changed.ok ? await update(S, SETID, changed.body) : { status: 0, body: {} };
  const afterU2 = await getP(SETID);
  record("6  editing with the switch OFF: a stock edit that leaves the rows untouched saves with NO re-review; adding an item to the approved set sends it back to review (pending, hidden, reReviewFields [setContents, itemTax] — Stage 5A: the new item's declaration)",
    u1.status === 200 && u1.body.reReview === false && afterU1.stock === 12 && afterU1.approvalStatus === "approved" &&
    u2.status === 200 && u2.body.reReview === true && afterU2.approvalStatus === "pending" && afterU2.active === false &&
    JSON.stringify(afterU2.reReviewFields) === '["setContents","itemTax"]' && afterU2.setContents.length === 4,
    `u1=${u1.status}/${u1.body.reReview} u2=${u2.status}/${u2.body.reReview} ${JSON.stringify(afterU2.reReviewFields)}`);

  // ============ 7. Legacy invalid stored contents do not block a form edit ============
  await db.collection("products").doc("legacy_set").set({
    ...FORM_BASE, slug: "legacy", vendorId: S, vendorName: `Biz ${S}`, listingType: "set",
    setContents: [{ name: "Kurti", qty: 0 }, { name: "x".repeat(90), qty: 1 }],
    approvalStatus: "approved", approved: true, active: true, featured: false, sales: 0,
  });
  const legacy = await editorOf("legacy_set");
  const lEdit = formEditBody(legacy, { ...legacy, stock: 3 }, form.setContentsToRows(legacy.setContents));
  const l1 = lEdit.ok ? await update(S, "legacy_set", lEdit.body) : { status: 0, body: {} };
  record("7  a set whose STORED contents fail today's rules can still get an ordinary stock edit through the form (contents untouched, sent verbatim, not re-checked)",
    lEdit.ok && l1.status === 200 && (await getP("legacy_set")).stock === 3, `${lEdit.ok}/${l1.status}`);

  // ============ 8. listingType stays fixed ============
  const tamperToSingle = await update(S, SETID, { listingType: "single", stock: 5 });
  const tamperToSet = await update(S, sc.body.productId, { listingType: "set", setContents: form.rowsToSetContents(ROWS) });
  record("8  listingType is fixed: a tampered edit body cannot turn the set into a single or a single into a set (403 LISTING_TYPE_LOCKED, nothing written)",
    tamperToSingle.status === 403 && tamperToSingle.body.code === "LISTING_TYPE_LOCKED" && (await getP(SETID)).listingType === "set" &&
    tamperToSet.status === 403 && !("listingType" in (await getP(sc.body.productId))),
    `${tamperToSingle.status}/${tamperToSet.status}`);

  // ============ 9. Seller authorization, KYC/approval and GST gates ============
  flagOn();
  const body9 = (formCreateBody({ ...FORM_BASE, slug: "s9" }, "set", ROWS) as any).body;
  const pd = await create(PD, body9);
  const bl = await create(BL, body9);
  const none = await create("seller_p3_nobody", body9);
  const gst = await create(GST, body9);
  const other = await update(S2, SETID, { stock: 1 });
  const otherContents = await update(S2, SETID, { setContents: form.rowsToSetContents(ROWS) });
  flagOff();
  record("9  seller gates hold for sets: Pending / Blocked / no-account sellers 403; an Approved seller whose GSTIN is not verified 403 GST_LISTING_BLOCKED; another seller cannot edit the set or its contents (403)",
    pd.status === 403 && bl.status === 403 && none.status === 403 &&
    gst.status === 403 && gst.body.code === "GST_LISTING_BLOCKED" &&
    other.status === 403 && otherContents.status === 403 && (await getP(SETID)).stock === 12,
    `pd=${pd.status} bl=${bl.status} none=${none.status} gst=${gst.status}/${gst.body.code} other=${other.status}/${otherContents.status}`);

  // ============ 13-16. Stage 2 seller workflow (Combo; stored listingType "set") ============
  // Own seller (S3) and own products, so cases 10-12 below see exactly the
  // state they did before. Payloads go through the form's own builders.
  const approveDirect = (id: string) => db.collection("products").doc(id).update({
    approvalStatus: "approved", approved: true, active: true, reReviewFields: [],
  });
  // Stage 5A: rows are derived from the editor's own rows (item ids and
  // declarations kept), exactly as a seller edits them in the form.
  const editRows = async (id: string, rowsOf: (rows: Row[]) => Row[], extra: Record<string, unknown> = {}) => {
    const existing = await editorOf(id);
    const b = formEditBody(existing, { ...existing, ...extra }, rowsOf(form.setContentsToRows(existing.setContents)));
    if (!b.ok) return { status: -1, body: { errors: b.errors } as any };
    return update(S3, id, b.body);
  };
  const contentsOf = async (id: string) => JSON.stringify((await getP(id)).setContents);
  const NEW_POTLI: Row = { name: "Potli bag", qty: "1", description: "", hsn: "4202", gstRate: "12" };

  // ---- 13 (A). Pending / rejected Combo: add, edit and remove items — no re-review ----
  flagOn();
  const c13 = await create(S3, (formCreateBody({ ...FORM_BASE, slug: "s2a" }, "set", ROWS) as any).body);
  flagOff();
  const A13 = c13.body.productId as string;
  const pendEdit = await editRows(A13, (r) => [
    { ...r[0], description: "Cotton, A-line" },   // edited description
    { ...r[1], qty: "2" },                        // edited qty
    NEW_POTLI,                                    // added; Dupatta removed
  ]);
  const afterPend = await getP(A13);
  await db.collection("products").doc(A13).update({ approvalStatus: "rejected", approved: false, active: false });
  const rejEdit = await editRows(A13, (r) => [{ ...r[0], description: "" }, { ...r[1], qty: "1" }]);
  const afterRej13 = await getP(A13);
  const a13Now = await editorOf(A13);
  const tooFewForm = formEditBody(a13Now, { ...a13Now }, [{ ...form.setContentsToRows(a13Now.setContents)[0], qty: "1" }]);
  const beforeTooFew = await contentsOf(A13);
  const tooFewApi = await update(S3, A13, { setContents: [{ name: "Kurti", qty: 1 }] });
  record("13 (A) a PENDING Combo's items can be added, edited and removed with no re-review (stays pending); a REJECTED Combo's items can be edited with no re-review (not published); dropping below 2 pieces is refused by the form and by the server (400 INVALID_SET_CONTENTS, nothing written)",
    c13.status === 200 &&
    pendEdit.status === 200 && pendEdit.body.reReview === false && afterPend.approvalStatus === "pending" && afterPend.active === false &&
    JSON.stringify(pub(afterPend.setContents)) === JSON.stringify([{ name: "Kurti", qty: 1, description: "Cotton, A-line" }, { name: "Pant", qty: 2 }, { name: "Potli bag", qty: 1 }]) &&
    rejEdit.status === 200 && rejEdit.body.reReview === false && afterRej13.approvalStatus !== "approved" && afterRej13.active === false &&
    JSON.stringify(pub(afterRej13.setContents)) === JSON.stringify([{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }]) &&
    tooFewForm.ok === false &&
    tooFewApi.status === 400 && tooFewApi.body.code === "INVALID_SET_CONTENTS" && (await contentsOf(A13)) === beforeTooFew,
    `create=${c13.status} pending=${pendEdit.status}/${pendEdit.body.reReview} rejected=${rejEdit.status}/${rejEdit.body.reReview}/${afterRej13.approvalStatus} tooFew=${tooFewForm.ok}/${tooFewApi.status}`);

  // ---- 14 (B). Approved Combo: editing a description, removing or changing an item → re-review ----
  flagOn();
  const c14 = await create(S3, (formCreateBody({ ...FORM_BASE, slug: "s2b" }, "set", ROWS) as any).body);
  flagOff();
  const B14 = c14.body.productId as string;
  await approveDirect(B14);
  const descEdit = await editRows(B14, (r) => [{ ...r[0], description: "Cotton, straight cut, with lining" }, r[1], r[2]]);
  const afterDesc = await getP(B14);
  await approveDirect(B14);
  const removeEdit = await editRows(B14, (r) => [r[0], r[1]]);
  const afterRemove = await getP(B14);
  await approveDirect(B14);
  const qtyEdit = await editRows(B14, (r) => [r[0], { ...r[1], qty: "2" }]);
  const afterQty = await getP(B14);
  await approveDirect(B14);
  const untouched = await editRows(B14, (r) => r, { stock: 4 });
  const afterUntouched = await getP(B14);
  const rr = (p: any) => p.approvalStatus === "pending" && p.active === false && JSON.stringify(p.reReviewFields) === '["setContents"]';
  record("14 (B) on an APPROVED Combo, editing only an item's description, removing an item, or changing a quantity each sends it back to review (pending, hidden, reReviewFields [\"setContents\"]); a stock-only edit with untouched items stays approved",
    descEdit.status === 200 && descEdit.body.reReview === true && rr(afterDesc) &&
    removeEdit.status === 200 && removeEdit.body.reReview === true && rr(afterRemove) && afterRemove.setContents.length === 2 &&
    qtyEdit.status === 200 && qtyEdit.body.reReview === true && rr(afterQty) &&
    untouched.status === 200 && untouched.body.reReview === false && afterUntouched.approvalStatus === "approved" && afterUntouched.stock === 4,
    `desc=${descEdit.status}/${descEdit.body.reReview} remove=${removeEdit.status}/${removeEdit.body.reReview} qty=${qtyEdit.status}/${qtyEdit.body.reReview} untouched=${untouched.status}/${untouched.body.reReview}`);

  // ---- 15 (C). Own variants, own price and own stock; other products untouched ----
  const kurtiSingle = await create(S3, (formCreateBody({ ...FORM_BASE, slug: "kurti-single", title: "Kurti", stock: 20, sellingPrice: 599, mrp: 999 }, "single", ROWS) as any).body);
  const KS = kurtiSingle.body.productId as string;
  flagOn();
  const c15 = await create(S3, (formCreateBody({
    ...FORM_BASE, slug: "s2c", sellingPrice: 699, mrp: 999, stock: 0,
    variants: [
      { id: "v_s", attributes: { Size: "S" }, stock: 3, price: 599 },
      { id: "v_m", attributes: { Size: "M" }, stock: 4, price: 0 },
    ],
  }, "set", ROWS) as any).body);
  flagOff();
  const C15 = c15.body.productId as string;
  const c15P = await getP(C15);
  const vEdit = await editRows(C15, (r) => r, {
    variants: [
      { id: "v_s", attributes: { Size: "S" }, stock: 7, price: 649 },
      { id: "v_m", attributes: { Size: "M" }, stock: 4, price: 0 },
    ],
  });
  const afterV = await getP(C15);
  const vLow = await editRows(C15, (r) => r, {
    variants: [
      { id: "v_s", attributes: { Size: "S" }, stock: 7, price: 450 },
      { id: "v_m", attributes: { Size: "M" }, stock: 4, price: 0 },
    ],
  });
  const afterVLow = await getP(C15);
  const ksAfter = await getP(KS);
  record("15 (C) a Combo has its OWN variants, prices and stock: variant stock/price edits save (₹649); a ₹450 variant is refused (400, nothing written); a separate single product named like an item ('Kurti') keeps its own stock (20) — items carry no stock or product link",
    kurtiSingle.status === 200 && c15.status === 200 && c15P.variants.length === 2 &&
    vEdit.status === 200 && afterV.variants[0].stock === 7 && afterV.variants[0].price === 649 &&
    vLow.status === 400 && afterVLow.variants[0].price === 649 &&
    ksAfter.stock === 20 && !("listingType" in ksAfter) &&
    // Stage 5A: a public item is { itemId, name, qty, description? } only — no stock, price, product link or tax.
    afterV.setContents.every((c: Record<string, unknown>) => Object.keys(c).every((k) => ["itemId", "name", "qty", "description"].includes(k))),
    `single=${kurtiSingle.status} combo=${c15.status} vEdit=${vEdit.status} vLow=${vLow.status} singleStock=${ksAfter.stock}`);

  // ---- 16 (D). Items can never carry productId / price / stock / sku ----
  const forbidden: Record<string, unknown> = { productId: KS, price: 250, stock: 10, sku: "KUR-1" };
  const createRes: Record<string, string> = {};
  const updateRes: Record<string, string> = {};
  const n16 = (await db.collection("products").where("vendorId", "==", S3).get()).size;
  const before16 = await contentsOf(A13);
  flagOn();
  for (const [k, v] of Object.entries(forbidden)) {
    const r = await create(S3, { ...(formCreateBody({ ...FORM_BASE, slug: `s2d-${k}` }, "set", ROWS) as any).body,
      setContents: [{ name: "Kurti", qty: 1, [k]: v }, { name: "Pant", qty: 1 }] });
    createRes[k] = `${r.status}/${r.body.code}`;
  }
  flagOff();
  for (const [k, v] of Object.entries(forbidden)) {
    const r = await update(S3, A13, { setContents: [{ name: "Kurti", qty: 1, [k]: v }, { name: "Pant", qty: 1 }] });
    updateRes[k] = `${r.status}/${r.body.code}`;
  }
  const n16b = (await db.collection("products").where("vendorId", "==", S3).get()).size;
  record("16 (D) a Combo item carrying productId, price, stock or sku is refused on create and on edit (400 INVALID_SET_CONTENTS); nothing created or written",
    Object.values(createRes).every((x) => x === "400/INVALID_SET_CONTENTS") &&
    Object.values(updateRes).every((x) => x === "400/INVALID_SET_CONTENTS") &&
    n16b === n16 && (await contentsOf(A13)) === before16,
    `create=${JSON.stringify(createRes)} update=${JSON.stringify(updateRes)} count=${n16}->${n16b}`);

  // ============ 10. Admin moderation of a set ============
  const sellerTry = await moderate(SETID, { action: "approve" }, S, `${S}@example.com`);
  const strangerTry = await moderate(SETID, { action: "approve" }, "random_user", "random@example.com");
  const beforeMod = await getP(SETID);
  const display = form.setDisplayOf(beforeMod);
  const appr = await moderate(SETID, { action: "approve" });
  const afterAppr = await getP(SETID);
  const rej = await moderate("legacy_set", { action: "reject", reason: "Photos do not show every item in the set." });
  const afterRej = await getP("legacy_set");
  record("10 admin moderation: the seller and a stranger cannot moderate (403); the admin card shows exactly the stored items (name × qty, description) and flags the contents change; approve / reject work unchanged and leave the contents untouched",
    [403, 401].includes(sellerTry.status) && [403, 401].includes(strangerTry.status) && beforeMod.approvalStatus === "pending" &&
    display.isSet && display.contentsChanged && !display.invalid && display.pieceCount === 4 &&
    JSON.stringify(display.entries.map((e) => `${e.name}×${e.qty}`)) === JSON.stringify(beforeMod.setContents.map((e: any) => `${e.name}×${e.qty}`)) &&
    appr.status === 200 && afterAppr.approvalStatus === "approved" && JSON.stringify(afterAppr.setContents) === JSON.stringify(beforeMod.setContents) &&
    rej.status === 200 && afterRej.approvalStatus === "rejected" && form.setDisplayOf(afterRej).invalid === true,
    `seller=${sellerTry.status} stranger=${strangerTry.status} approve=${appr.status} reject=${rej.status} badge=${form.setBadgeLabel(display)}`);

  // ============ 11. Approved set is NOT purchasable or visible (switches OFF) ============
  const approvedSet = await getP(SETID);
  const stockBefore = approvedSet.stock;
  const buyWeb = await webPlaceOrder(req("http://x/api/place-order", {
    customerName: "B", phone: "9898989898", address: "1 Road", paymentMethod: "PAY_ON_DELIVERY_UPI",
    idempotencyKey: `p3key${Date.now()}`, items: [{ id: SETID, qty: 1 }],
  }, "buyer_p3"));
  await db.collection("cart").add({ userId: "buyer_p3m", savedForLater: false, productId: SETID, quantity: 1, name: "x", price: 1 });
  const buyMob = await mobilePlaceOrder(req("http://x/api/mobile/place-order", {
    customerName: "B", phone: "9898989898", address: "1 Road", deliverySlot: "", idempotencyKey: `p3keym${Date.now()}`,
  }, "buyer_p3m"));
  const orders = (await db.collection("orders").get()).size;
  record("11 with both switches OFF, the admin-approved set is hidden (isProductVisible false) and refused 409 on web COD and mobile COD; no order is written and its stock is unchanged",
    approvedSet.approvalStatus === "approved" && !isProductVisible(approvedSet) &&
    buyWeb.status === 409 && buyMob.status === 409 && orders === 0 && (await getP(SETID)).stock === stockBefore,
    `web=${buyWeb.status} mob=${buyMob.status} orders=${orders}`);

  // ============ 12. Both switches end OFF ============
  record("12 both switches are OFF at the end of the suite",
    process.env[SET_PRODUCTS_FLAG_ENV] === undefined && process.env[SET_PURCHASE_GATE_ENV] === undefined);
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
