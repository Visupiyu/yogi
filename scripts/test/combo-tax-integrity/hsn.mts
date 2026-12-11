/*
 * LOCAL-ONLY emulator harness — PR #23: Combo-level HSN validation through the
 * REAL routes (create-product, update-product, admin moderation,
 * confirm-order).
 *
 * The Combo's own HSN uses the existing item-level rule
 * (lib/products/comboTax.ts COMBO_ITEM_HSN_PATTERN: exactly 4, 6 or 8 ASCII
 * digits after trimming ASCII spaces at the ends). The full format matrix is
 * unit-tested in combo-invoice-tax/helper.test.mts (checks 34-42); this
 * harness proves each route applies it:
 *
 *   C  create: 4 / 6 / 8 digits accepted (stored trimmed); absent, empty,
 *      alphabetic, too short / long, embedded space, special characters
 *      refused 400 COMBO_HSN_INVALID with nothing created
 *   E  edit: an explicit invalid change (incl. clearing) refused 400 with
 *      nothing written; an unchanged (or re-trimmed) valid HSN and an omitted
 *      one kept with no re-review; a valid change re-reviewed; an undeclared
 *      ("") Combo can still be edited and can declare one (re-review); a
 *      malformed stored HSN (private or legacy) is refused 409 and never
 *      repaired by an edit
 *   M  admin approve / unblock: refused 409 with nothing written unless the
 *      authoritative Combo HSN is valid; a valid one is approved
 *   I  confirm-order: a missing or invalid private / legacy Combo HSN refuses
 *      409 COMBO_TAX_UNRESOLVED with nothing written; a valid one confirms;
 *      an already confirmed (historical) order is never re-snapshotted
 *   S  single products unchanged (no HSN required or format-checked)
 *
 * Demo project only (demo-yomico-test), loopback emulator only. The Combo
 * CREATION switch is set only in this process for the create cases; the
 * purchase switch stays OFF (confirm-order does not read it).
 *
 * Run:  npm test -- combo-tax-integrity-hsn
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
const { POST: createRoute } = await import("../../../app/api/seller/create-product/route.ts");
const { POST: updateRoute } = await import("../../../app/api/seller/update-product/route.ts");
const { POST: moderateRoute } = await import("../../../app/api/admin/products/[id]/moderation/route.ts");
const { POST: confirmRoute } = await import("../../../app/api/confirm-order/route.ts");
const { SET_PRODUCTS_FLAG_ENV } = await import("../../../lib/products/setProductsFlag.ts");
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
// Everything these routes could write. rateLimits is excluded on purpose:
// each route's rate limit is its own transaction, counted for every request.
const WATCHED = ["products", TAX, "orders", "sellerOrders", "counters", OTAX, OCI, "notifications", "audit_logs",
  "productModerationPrivate", "deliveryJobs", "orderEmails", "vendors"];
const COLLECTIONS = [...WATCHED, "rateLimits", "vendors_public", "users", "adminLogs"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }
async function dump(): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const name of WATCHED) {
    const snap = await db.collection(name).get();
    out[name] = snap.docs.map((d) => [d.id, d.updateTime.toMillis(), d.data()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  }
  return J(out);
}

const S = "hsn_seller";
const ADMIN_UID = "hsn_admin";
const ID1 = "i_00000000000000a1";
const ID2 = "i_00000000000000a2";
const T0 = Timestamp.fromMillis(1_700_000_000_000);

const sellerReq = (url: string, body: unknown, uid = S) => new Request(url, {
  method: "POST",
  headers: { authorization: `Bearer test:${uid}:${uid}@example.com:true`, "content-type": "application/json" },
  body: JSON.stringify(body),
});
const adminReq = (url: string, body: unknown) => new Request(url, {
  method: "POST",
  headers: { authorization: `Bearer test:${ADMIN_UID}:${ADMIN_EMAIL}:true`, "content-type": "application/json" },
  body: JSON.stringify(body),
});
const out = async (res: Response) => ({ status: res.status, body: (await res.json().catch(() => ({}))) as Loose });
const create = async (product: Record<string, unknown>) => out(await createRoute(sellerReq("http://x/api/seller/create-product", { product })));
const update = async (productId: string, product: Record<string, unknown>) =>
  out(await updateRoute(sellerReq("http://x/api/seller/update-product", { productId, product })));
const moderate = async (id: string, action: string) =>
  out(await moderateRoute(adminReq(`http://x/api/admin/products/${id}/moderation`, { action }), { params: Promise.resolve({ id }) }));
const confirm = async (orderId: string) => out(await confirmRoute(adminReq("http://x/api/confirm-order", { orderId })));

const getP = async (id: string) => (await db.collection("products").doc(id).get()).data() as Loose;
const getTax = async (id: string) => { const s = await db.collection(TAX).doc(id).get(); return s.exists ? (s.data() as Loose) : null; };
const getOrder = async (id: string) => (await db.collection("orders").doc(id).get()).data() as Loose;
const strip = (l: Loose) => ({ gstRate: l?.gstRate, hsn: l?.hsn, grossValue: l?.grossValue, taxableValue: l?.taxableValue, gstAmount: l?.gstAmount });

// What ProductForm sends to create a Combo (item declarations included).
const ITEMS_INPUT = [{ name: "Kurti", qty: 1, hsn: "6204", gstRate: 5 }, { name: "Pant", qty: 1, hsn: "6203", gstRate: 5 }];
let slug = 0;
const comboCreateBody = (extra: Record<string, unknown>) => ({
  title: "Kurti Pant Combo", description: "Cotton set", brand: "Lumo", categoryId: "FASHION", sellingPrice: 1299, mrp: 1999,
  stock: 6, gstRate: 5, thumbnail: "https://x/k.jpg", images: ["https://x/k.jpg"], slug: `hsn-combo-${++slug}`, variants: [],
  specifications: {}, warranty: "", returnDays: 7, listingType: "set", setContents: ITEMS_INPUT, ...extra,
});

// Seeded (as stored) Combos and their private records.
const STORED_ITEMS = [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }];
const combo = (extra: Record<string, unknown> = {}) => ({
  vendorId: S, vendorName: "HSN Shop", title: "Kurti Pant Combo", description: "Cotton set", categoryId: "FASHION",
  subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS", listingType: "set", setContents: STORED_ITEMS,
  approvalStatus: "approved", approved: true, active: true, featured: false, mrp: 1999, sellingPrice: 1299, stock: 7,
  returnDays: 7, variants: [], sales: 0, createdAt: T0, ...extra,
});
const taxDoc = (hsn: string, rate = 5): Loose => ({
  vendorId: S, combo: { hsn, gstRate: rate },
  items: {
    [ID1]: { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
    [ID2]: { hsn: "6203", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
  },
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T0 },
  updatedAt: T0,
});
async function seed(id: string, product: Record<string, unknown>, tax?: unknown) {
  await db.collection("products").doc(id).set(product);
  if (tax !== undefined) await db.collection(TAX).doc(id).set(tax as Loose);
}
let orderNo = 0;
async function seedOrder(id: string, productId: string, price: number, qty: number, isCombo: boolean, extra: Record<string, unknown> = {}) {
  const item = { id: productId, name: productId, price, qty, vendorId: S,
    ...(isCombo ? { listingType: "set", setContents: [{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }] } : {}) };
  await db.collection("orders").doc(id).set({
    userId: "hsn_buyer", userEmail: "", customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road",
    orderNumber: `ORD-HSN-${++orderNo}`, status: "Pending", paymentMethod: "COD", paymentStatus: "Pending",
    items: [item], subtotal: price * qty, total: price * qty, finalTotal: price * qty, createdAt: Timestamp.now(), ...extra,
  });
}
const reReviewed = (p: Loose) => (p?.reReviewFields || []).includes(ct.RE_REVIEW_COMBO_TAX);

try {
  await clearAll();
  await db.collection("vendors").doc(S).set({ uid: S, email: `${S}@example.com`, businessName: "HSN Shop", status: "Approved",
    kycStatus: "Approved", taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" }, taxVerificationStatus: "VERIFIED" });

  // ================= C. create =================
  process.env[SET_PRODUCTS_FLAG_ENV] = "true";
  const valid: [string, string][] = [["6204", "6204"], ["620342", "620342"], ["62034200", "62034200"], [" 6204 ", "6204"]];
  const validOut: string[] = [];
  for (const [input, stored] of valid) {
    const r = await create(comboCreateBody({ hsn: input }));
    const t = r.status === 200 ? await getTax(r.body.productId) : null;
    if (!(r.status === 200 && t?.combo?.hsn === stored && !("hsn" in ((await getP(r.body.productId)) || {})))) validOut.push(`${J(input)}: ${r.status} ${J(t?.combo)}`);
  }
  record(`C1 create: a 4, 6 or 8 digit Combo HSN is accepted and stored privately, trimmed (${valid.length} cases); never on the public product`,
    validOut.length === 0, validOut.join(" | "));

  const invalid: [string, Record<string, unknown>, string][] = [
    ["absent", {}, ct.COMBO_HSN_REQUIRED_MESSAGE], ["empty", { hsn: "" }, ct.COMBO_HSN_REQUIRED_MESSAGE],
    ["blank", { hsn: "   " }, ct.COMBO_HSN_REQUIRED_MESSAGE], ["alphabetic", { hsn: "abcd" }, ct.COMBO_HSN_INVALID_MESSAGE],
    ["mixed", { hsn: "62a4" }, ct.COMBO_HSN_INVALID_MESSAGE], ["too short", { hsn: "620" }, ct.COMBO_HSN_INVALID_MESSAGE],
    ["5 digits", { hsn: "62041" }, ct.COMBO_HSN_INVALID_MESSAGE], ["too long", { hsn: "123456789" }, ct.COMBO_HSN_INVALID_MESSAGE],
    ["embedded space", { hsn: "62 04" }, ct.COMBO_HSN_INVALID_MESSAGE], ["special chars", { hsn: "6204-1" }, ct.COMBO_HSN_INVALID_MESSAGE],
    ["number", { hsn: 6204 }, ct.COMBO_HSN_TYPE_MESSAGE],
  ];
  const before = await dump();
  const invalidOut: string[] = [];
  for (const [label, extra, msg] of invalid) {
    const r = await create(comboCreateBody(extra));
    if (!(r.status === 400 && r.body.code === "COMBO_HSN_INVALID" && r.body.error === msg)) invalidOut.push(`${label}: ${r.status} ${J(r.body)}`);
  }
  record(`C2 create: absent / empty / blank / alphabetic / wrong-length / embedded-space / special-character / non-string Combo HSN refused 400 COMBO_HSN_INVALID with the right message (${invalid.length} cases); nothing created`,
    invalidOut.length === 0 && (await dump()) === before, invalidOut.join(" | "));
  delete process.env[SET_PRODUCTS_FLAG_ENV];

  // ================= E. seller edit =================
  await seed("e_valid", combo(), taxDoc("6204"));
  const eBefore = await dump();
  const badEdits: [string, Record<string, unknown>][] = [
    ["alphabetic", { hsn: "abcd" }], ["clear", { hsn: "" }], ["blank", { hsn: "  " }], ["5 digits", { hsn: "62041" }],
    ["embedded space", { hsn: "62 04" }], ["special", { hsn: "6204#" }], ["with stock", { hsn: "abc", stock: 3 }],
  ];
  const badEditOut: string[] = [];
  for (const [label, p] of badEdits) {
    const r = await update("e_valid", p);
    if (!(r.status === 400 && r.body.code === "COMBO_HSN_INVALID")) badEditOut.push(`${label}: ${r.status} ${J(r.body)}`);
  }
  record(`E1 explicit invalid Combo HSN changes (incl. clearing a declared HSN) refused 400 COMBO_HSN_INVALID (${badEdits.length} cases); nothing written — not even the stock in the same request`,
    badEditOut.length === 0 && (await dump()) === eBefore, badEditOut.join(" | "));

  const same = await update("e_valid", { stock: 9, hsn: " 6204 ", gstRate: 5 });
  const omit = await update("e_valid", { stock: 10 });
  const pE = await getP("e_valid"), tE = await getTax("e_valid");
  record("E2 unchanged valid HSN (re-sent, also with end spaces) and an omitted HSN: saved, no re-review, stays approved; the private record is NOT rewritten (6204, updatedAt unchanged)",
    same.status === 200 && same.body.reReview === false && omit.status === 200 && omit.body.reReview === false && pE.stock === 10 &&
      pE.approvalStatus === "approved" && tE.combo.hsn === "6204" && tE.updatedAt.toMillis() === T0.toMillis(),
    `${same.status}/${omit.status} ${J(tE.combo)}`);

  const changed = await update("e_valid", { hsn: "62034200" });
  const pC = await getP("e_valid"), tC = await getTax("e_valid");
  record("E3 a valid HSN change (6204 -> 62034200) follows the existing tax re-review: 200, reReview comboTax, pending, review reset",
    changed.status === 200 && changed.body.reReview === true && reReviewed(pC) && pC.approvalStatus === "pending" &&
      tC.combo.hsn === "62034200" && tC.comboTaxReview?.status === "UNVERIFIED", `${changed.status} ${J(changed.body)}`);

  await seed("e_undeclared", combo(), taxDoc(""));
  const u1 = await update("e_undeclared", { stock: 4, hsn: "" });
  const pU1 = await getP("e_undeclared");
  const u2 = await update("e_undeclared", { hsn: "6204" });
  const pU2 = await getP("e_undeclared"), tU2 = await getTax("e_undeclared");
  record("E4 an older Combo with an UNDECLARED HSN (\"\") can still save an ordinary edit (unchanged \"\" accepted, no re-review) and can declare a valid HSN (re-reviewed)",
    u1.status === 200 && u1.body.reReview === false && pU1.stock === 4 &&
      u2.status === 200 && u2.body.reReview === true && reReviewed(pU2) && tU2.combo.hsn === "6204",
    `${u1.status}/${u2.status} ${J(u2.body)}`);

  await seed("e_bad_private", combo(), taxDoc("abcd"));
  await seed("e_bad_legacy", combo({ hsn: "62a4", gstRate: 5 }));
  const badStoredBefore = await dump();
  const bp1 = await update("e_bad_private", { stock: 2 });
  const bp2 = await update("e_bad_private", { hsn: "6204" });
  const bl1 = await update("e_bad_legacy", { stock: 2 });
  const bl2 = await update("e_bad_legacy", { hsn: "6204" });
  record("E5 a malformed STORED Combo HSN (private record or legacy public copy) is refused 409 COMBO_TAX_NEEDS_REVIEW for any edit, even one sending a valid HSN — never repaired by a seller edit; nothing written",
    [bp1, bp2, bl1, bl2].every((r) => r.status === 409 && r.body.code === "COMBO_TAX_NEEDS_REVIEW") && (await dump()) === badStoredBefore,
    J([bp1, bp2, bl1, bl2].map((r) => r.status)));

  // ================= M. admin approve / unblock =================
  const PENDING = { approvalStatus: "pending", approved: false, active: false };
  const BLOCKED = { approvalStatus: "approved", approved: true, active: false };
  await seed("m_undeclared", combo(PENDING), taxDoc(""));
  await seed("m_bad_private", combo({ ...PENDING, hsn: "6204", gstRate: 5 }), taxDoc("abcd"));
  await seed("m_bad_legacy", combo({ ...PENDING, hsn: "620", gstRate: 5 }));
  await seed("m_no_hsn", combo({ ...PENDING, gstRate: 5 }));
  await seed("m_blocked_bad", combo(BLOCKED), taxDoc(""));
  const mBefore = await dump();
  const mOut: string[] = [];
  for (const [id, action] of [["m_undeclared", "approve"], ["m_bad_private", "approve"], ["m_bad_legacy", "approve"], ["m_no_hsn", "approve"], ["m_blocked_bad", "unblock"]]) {
    const r = await moderate(id, action);
    if (!(r.status === 409 && r.body.code === "APPROVAL_REQUIREMENTS_NOT_MET" && (r.body.errors || []).includes(ct.COMBO_HSN_APPROVAL_MESSAGE))) {
      mOut.push(`${id}/${action}: ${r.status} ${J(r.body)}`);
    }
  }
  record("M1 admin approve / unblock REFUSED 409 when the authoritative Combo HSN is undeclared, malformed (private — even beside a valid legacy copy), malformed legacy, or absent; nothing written (product, audit log, notifications, moderation record)",
    mOut.length === 0 && (await dump()) === mBefore, mOut.join(" | "));

  await seed("m_ok_private", combo(PENDING), taxDoc("620342"));
  await seed("m_ok_legacy", combo({ ...PENDING, hsn: " 6204 ", gstRate: 5 }));
  await seed("m_ok_blocked", combo(BLOCKED), taxDoc("6204"));
  const ok1 = await moderate("m_ok_private", "approve");
  const ok2 = await moderate("m_ok_legacy", "approve");
  const ok3 = await moderate("m_ok_blocked", "unblock");
  const okP = await Promise.all(["m_ok_private", "m_ok_legacy", "m_ok_blocked"].map(getP));
  record("M2 a Combo with a valid HSN (private 6 digits, legacy 4 digits with end spaces) is approved, and a blocked one unblocked: 200, live",
    [ok1, ok2, ok3].every((r) => r.status === 200) && okP.every((p) => p.approvalStatus === "approved" && p.active === true),
    J([ok1.status, ok2.status, ok3.status]));

  // ================= I. invoice confirmation =================
  const iCases: [string, Record<string, unknown>, unknown][] = [
    ["private undeclared", {}, taxDoc("")],
    ["private malformed", {}, taxDoc("abcd")],
    ["private malformed beside a valid legacy copy", { hsn: "6204", gstRate: 5 }, taxDoc("62 04")],
    ["legacy malformed", { hsn: "62041", gstRate: 5 }, undefined],
    ["legacy absent", { gstRate: 5 }, undefined],
  ];
  const iOut: string[] = [];
  let k = 0;
  for (const [label, extra, tax] of iCases) {
    const pid = `i_bad_${++k}`, oid = `o_bad_${k}`;
    await seed(pid, combo(extra), tax);
    await seedOrder(oid, pid, 1299, 1, true);
    const b = await dump();
    const r = await confirm(oid);
    const o = await getOrder(oid);
    if (!(r.status === 409 && r.body.code === "COMBO_TAX_UNRESOLVED" && J(r.body.productIds) === J([pid]) && o.status === "Pending" &&
      !("taxSnapshot" in o) && (await dump()) === b && !/\d{4}/.test(r.body.error))) iOut.push(`${label}: ${r.status} ${J(r.body)}`);
  }
  record(`I1 a missing or invalid Combo HSN (private undeclared / malformed — no legacy fallback — legacy malformed / absent; ${iCases.length} cases) is never invoiced: 409 COMBO_TAX_UNRESOLVED, order Pending, no snapshot, nothing written`,
    iOut.length === 0, iOut.join(" | "));

  await seed("i_ok", combo(), taxDoc("62034200", 12));
  await seedOrder("o_ok", "i_ok", 1299, 2, true);
  const iOk = await confirm("o_ok");
  const oOk = await getOrder("o_ok");
  record("I2 a valid Combo still confirms through the strict resolver with its Combo-level rate and HSN (12 / 62034200)",
    iOk.status === 200 && J(strip(oOk.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(1299, 2, 12, "62034200"))),
    `${iOk.status} ${J(strip(oOk?.taxSnapshot?.items?.[0]))}`);

  // A historical order confirmed before this change, with an invoice line carrying no HSN.
  const histSnapshot = { items: [{ ...computeLineTaxSnapshot(1299, 1, 5, ""), productId: "i_hist" }] };
  await seed("i_hist", combo(), taxDoc(""));
  await seedOrder("o_hist", "i_hist", 1299, 1, true, { status: "Confirmed", taxSnapshot: histSnapshot, invoiceNumber: "INV-HIST-1" });
  const hBefore = await dump();
  const h = await confirm("o_hist");
  record("I3 an already CONFIRMED (historical) order is not re-snapshotted or rewritten, even though its Combo's HSN is now refused for new confirmations",
    h.status === 200 && (await dump()) === hBefore && J((await getOrder("o_hist")).taxSnapshot) === J(histSnapshot), `${h.status} ${J(h.body)}`);

  // ================= S. single products unchanged =================
  process.env[SET_PRODUCTS_FLAG_ENV] = "true";
  const single = await create({ title: "Brass Lamp", description: "A lamp", brand: "Lumo", categoryId: "HOME", sellingPrice: 799, mrp: 999,
    stock: 4, gstRate: 18, thumbnail: "https://x/l.jpg", images: ["https://x/l.jpg"], slug: "hsn-lamp", variants: [],
    specifications: {}, warranty: "", returnDays: 7 });
  delete process.env[SET_PRODUCTS_FLAG_ENV];
  const sid = single.body.productId as string;
  const sEdit = sid ? await update(sid, { hsn: "lamp-hsn" }) : { status: 0, body: {} };
  const sP = sid ? await getP(sid) : null;
  record("S1 single product unchanged: created with no HSN (200); an HSN edit is not format-checked (stored on the product as before); no private tax record",
    single.status === 200 && sEdit.status === 200 && sP?.hsn === "lamp-hsn" && (await getTax(sid)) === null,
    `${single.status}/${sEdit.status}`);
  await seed("s_live", { vendorId: S, vendorName: "HSN Shop", title: "Lamp", listingType: "single", approvalStatus: "pending", approved: false,
    active: false, mrp: 1599, sellingPrice: 1299, stock: 9, gstRate: 18, hsn: "", categoryId: "HOME" });
  const sAppr = await moderate("s_live", "approve");
  await seedOrder("o_single", "s_live", 1299, 1, false);
  const sConf = await confirm("o_single");
  const oS = await getOrder("o_single");
  record("S2 single product approval needs no HSN (200), and its invoice line uses its own fields exactly as before (18% / empty HSN)",
    sAppr.status === 200 && sConf.status === 200 && J(strip(oS.taxSnapshot.items[0])) === J(strip(computeLineTaxSnapshot(1299, 1, 18, ""))),
    `${sAppr.status}/${sConf.status} ${J(strip(oS?.taxSnapshot?.items?.[0]))}`);
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

delete process.env[SET_PRODUCTS_FLAG_ENV];
try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
