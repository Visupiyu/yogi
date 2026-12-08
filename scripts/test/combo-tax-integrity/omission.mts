/*
 * LOCAL-ONLY emulator harness — PR #23 review finding F1: a seller edit of a
 * Combo whose private tax record the page could NOT read (permission-denied)
 * must not clear or replace the Combo's tax declaration.
 *
 * The edit form holds no declaration in that case (never the legacy public
 * copy), so it does not SEND the Combo's hsn / gstRate / gstPercent
 * (lib/products/sellerProductEdit sellerEditPayload, comboTaxWithheld), and
 * app/api/seller/update-product treats an omitted field as "unchanged" —
 * never as an empty declaration — while still applying every ownership and
 * integrity check to the STORED record. Payloads here are built with the same
 * client functions the edit page and ProductForm use
 * (comboEditorViewForRead -> sellerEditPayload) and sent through the real
 * route.
 *
 * Proves A (stock-only) / B (description-only) edits of an older Combo with an
 * unavailable read keep its HSN and GST rate, write no changed declaration and
 * trigger no tax re-review; C a readable valid record behaves as before; D a
 * readable malformed record still fails safely; E omission bypasses no
 * integrity / ownership check; F explicit tax changes keep the existing
 * validation and re-review; G single products are unchanged.
 *
 * Legacy policy (kept, by decision): an older Combo with NO private record
 * has its legacy public hsn / gstRate moved, values unchanged, into a new
 * private record on any successful save (no re-review) — exactly as before.
 *
 * Demo project only (demo-yomico-test), loopback emulator only; both Combo
 * feature switches stay OFF.
 *
 * Run:  npm test -- combo-tax-integrity-omission
 */
import crypto from "node:crypto";
import { readFileSync } from "node:fs";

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
delete process.env.RESEND_API_KEY;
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
const { POST: updateRoute } = await import("../../../app/api/seller/update-product/route.ts");
const ct = await import("../../../lib/products/comboTax.ts");
const { sellerEditPayload, formValidationView } = await import("../../../lib/products/sellerProductEdit.ts");
const { validateSellerProductMoney } = await import("../../../lib/products/sellerProductValidation.ts");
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
const COLLECTIONS = ["products", "vendors", "vendors_public", "counters", "rateLimits", "notifications", TAX, "productPrivate"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const A = "omit_seller_a", B = "omit_seller_b";
const LEGACY_FIELDS = ["hsn", "gstRate", "gstPercent"];
const ITEMS = [{ itemId: "i_00000000000000e1", name: "Kurti", qty: 1 }, { itemId: "i_00000000000000e2", name: "Pant", qty: 1 }];
const T0 = Timestamp.fromMillis(1_700_000_000_000);

async function update(uid: string, productId: string, product: Record<string, unknown>) {
  const res = await updateRoute(new Request("http://x/api/seller/update-product", {
    method: "POST",
    headers: { authorization: `Bearer test:${uid}:${uid}@example.com:true`, "content-type": "application/json" },
    body: JSON.stringify({ productId, product }),
  }));
  return { status: res.status, body: await res.json().catch(() => ({})) as Loose };
}
let n = 0;
const combo = (extra: Record<string, unknown> = {}) => ({
  vendorId: A, vendorName: "Shop A", productNumber: `POM${String(++n).padStart(6, "0")}`, sku: `OM-${n}`, title: `Combo ${n}`,
  description: "Cotton kurti with pant", approvalStatus: "approved", approved: true, active: true, featured: false,
  mrp: 999, sellingPrice: 799, stock: 10, returnDays: 7, weight: 0.5, discount: 20, variants: [], sales: 0, createdAt: T0,
  categoryId: "FASHION", subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS",
  listingType: "set", setContents: ITEMS, ...extra,
});
const single = (extra: Record<string, unknown> = {}) => ({
  vendorId: A, vendorName: "Shop A", productNumber: `POM${String(++n).padStart(6, "0")}`, sku: `OM-${n}`, title: `Lamp ${n}`,
  description: "Brass lamp", approvalStatus: "approved", approved: true, active: true, featured: false,
  mrp: 1599, sellingPrice: 1299, stock: 9, returnDays: 7, weight: 1, discount: 19, variants: [], sales: 0, createdAt: T0,
  categoryId: "FASHION", subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS", gstRate: 18, hsn: "9405", ...extra,
});
const LEGACY = { hsn: "6204", gstRate: 5, gstPercent: 5 };
const validTax = (vendorId = A, rate = 5): Loose => ({
  vendorId, combo: { hsn: "6204", gstRate: rate },
  items: Object.fromEntries(ITEMS.map((i) => [i.itemId, { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 }])),
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T0 },
  updatedAt: T0,
});

async function seed(id: string, product: Record<string, unknown>, tax?: unknown) {
  await db.collection("products").doc(id).set(product);
  if (tax !== undefined) await db.collection(TAX).doc(id).set(tax as Loose);
}
const getP = async (id: string) => (await db.collection("products").doc(id).get()).data() as Loose;
const getTax = async (id: string) => { const s = await db.collection(TAX).doc(id).get(); return s.exists ? s.data() as Loose : "ABSENT"; };
const state = async (id: string) => J([await getP(id), await getTax(id)]);
const noteCount = async () => (await db.collection("notifications").get()).size;

/** What the edit page + ProductForm send: the editor view for this read, the seller's change, then sellerEditPayload. */
async function formSave(id: string, read: Loose, change: Record<string, unknown>, opts: { withheld: boolean; uid?: string }) {
  const stored = await getP(id);
  const view = ct.comboEditorViewForRead({ ...stored, id }, read) as Record<string, unknown>;
  const payload = sellerEditPayload(view, { ...view, ...change }, { comboTaxWithheld: opts.withheld });
  const r = await update(opts.uid ?? A, id, payload);
  return { ...r, payload };
}
const UNAVAILABLE = { kind: "unavailable" } as const;
const hasTaxField = (p: Record<string, unknown>) => LEGACY_FIELDS.some((f) => f in p);
const taxReReview = (p: Loose) => (p?.reReviewFields || []).some((f: string) => f === ct.RE_REVIEW_COMBO_TAX || f === ct.RE_REVIEW_ITEM_TAX);

try {
  await clearAll();
  for (const uid of [A, B]) {
    await db.collection("vendors").doc(uid).set({ uid, email: `${uid}@example.com`, businessName: `Shop ${uid}`, status: "Approved", kycStatus: "Approved",
      taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" }, taxVerificationStatus: "VERIFIED" });
  }

  // ================= A. stock-only edit, older Combo, unavailable read =================
  await seed("a_legacy", combo(LEGACY));
  const a = await formSave("a_legacy", UNAVAILABLE, { stock: 11 }, { withheld: true });
  const aP = await getP("a_legacy"), aT = await getTax("a_legacy");
  record("A1 the form payload for an unavailable read carries NO hsn / gstRate / gstPercent (omitted, not empty)",
    !hasTaxField(a.payload) && a.payload.stock === 11, J(Object.keys(a.payload).filter((k) => LEGACY_FIELDS.includes(k))));
  record("A2 stock-only save -> 200; stock saved; product stays approved; NO re-review at all (no reReviewFields)",
    a.status === 200 && a.body.reReview === false && aP.stock === 11 && aP.approvalStatus === "approved" && !("reReviewFields" in aP),
    `${a.status} ${J(a.body)} approval=${aP.approvalStatus}`);
  record("A3 the declaration is NOT cleared or changed: HSN 6204 and GST rate 5 kept (moved, values unchanged, by the existing legacy policy — no review reset, no empty HSN)",
    aT !== "ABSENT" && aT.combo.hsn === "6204" && aT.combo.gstRate === 5 && aT.vendorId === A && !("comboTaxReview" in aT) &&
      ct.resolveComboInvoiceTax(aP, true, aT).ok === true,
    J(aT === "ABSENT" ? aT : aT.combo));

  // Control: what the form sent BEFORE this fix (tax fields of the withheld view sent as-is; seller had to pick a rate).
  await seed("a_control", combo(LEGACY));
  const ctlBefore = await state("a_control");
  const ctl = await formSave("a_control", UNAVAILABLE, { stock: 11, gstRate: 5 }, { withheld: false });
  record("A4 (control: the F1 regression) sending the withheld form's fields as before would clear the declared HSN — the server now refuses that itself (400 COMBO_HSN_INVALID, Combo HSN validation) and writes nothing; the form omits them anyway",
    ctl.payload.hsn === "" && ctl.status === 400 && ctl.body.code === "COMBO_HSN_INVALID" && (await state("a_control")) === ctlBefore,
    `${ctl.status} ${J(ctl.body)}`);

  // ================= B. description-only edit =================
  await seed("b_legacy", combo(LEGACY));
  const b = await formSave("b_legacy", UNAVAILABLE, { description: "Cotton kurti with matching pant (updated)" }, { withheld: true });
  const bP = await getP("b_legacy"), bT = await getTax("b_legacy");
  record("B1 description-only save, unavailable read -> 200; description saved; HSN 6204 / rate 5 kept; NO tax re-review (only the existing content re-review, if any)",
    b.status === 200 && !hasTaxField(b.payload) && bP.description === "Cotton kurti with matching pant (updated)" &&
      bT !== "ABSENT" && bT.combo.hsn === "6204" && bT.combo.gstRate === 5 && !taxReReview(bP) && !("comboTaxReview" in bT),
    `${b.status} reReviewFields=${J(bP?.reReviewFields)} tax=${J(bT === "ABSENT" ? bT : bT.combo)}`);

  // ================= C. readable valid record =================
  await seed("c_valid", combo(), validTax());
  const cBefore = await getTax("c_valid");
  const c = await formSave("c_valid", { kind: "found", data: cBefore }, { stock: 12 }, { withheld: false });
  const cT = await getTax("c_valid"), cP = await getP("c_valid");
  record("C1 readable valid record: the form sends the record's own values (6204 / 5); stock save -> 200, no re-review, private record NOT rewritten (updatedAt unchanged)",
    c.payload.hsn === "6204" && c.payload.gstRate === 5 && c.status === 200 && c.body.reReview === false && cP.stock === 12 &&
      cT.updatedAt.toMillis() === T0.toMillis() && J(cT.combo) === J(cBefore.combo),
    `${c.status} ${J(c.body)} payload=${J({ hsn: c.payload.hsn, gstRate: c.payload.gstRate })}`);

  // ================= D. readable malformed record =================
  const malformed = (() => { const d = validTax(); delete d.combo.gstRate; return d; })();
  await seed("d_malformed", combo(LEGACY), malformed);
  const dBefore = await state("d_malformed"), dNotes = await noteCount();
  const d = await formSave("d_malformed", { kind: "found", data: malformed }, { stock: 13 }, { withheld: false });
  const dOmit = await formSave("d_malformed", { kind: "found", data: malformed }, { stock: 13 }, { withheld: true });
  record("D1 readable malformed record: the save (fields sent OR omitted) is refused 409 COMBO_TAX_NEEDS_REVIEW; nothing written, nothing repaired, legacy fields kept",
    d.status === 409 && d.body.code === "COMBO_TAX_NEEDS_REVIEW" && dOmit.status === 409 && dOmit.body.code === "COMBO_TAX_NEEDS_REVIEW" &&
      (await state("d_malformed")) === dBefore && (await noteCount()) === dNotes,
    `${d.status}/${dOmit.status}`);

  // ================= E. omission bypasses no check =================
  const noVendor = (() => { const d = validTax(); delete d.vendorId; return d; })();
  const E: [string, string, Record<string, unknown>, unknown, number, string?][] = [
    ["another seller's private record", "e_vendor", LEGACY, validTax(B), 409, "COMBO_TAX_NEEDS_REVIEW"],
    ["a private record with no vendorId", "e_novendor", LEGACY, noVendor, 409, "COMBO_TAX_NEEDS_REVIEW"],
    ["a legacy public rate conflicting with the private record", "e_conflict", { gstRate: 12, gstPercent: 12 }, validTax(), 409, "COMBO_TAX_NEEDS_REVIEW"],
    ["no private record and no legacy GST rate", "e_norate", {}, undefined, 400],
  ];
  const eOut: string[] = [];
  for (const [label, id, extra, tax, want, code] of E) {
    await seed(id, combo(extra), tax);
    const before = await state(id);
    const r = await formSave(id, UNAVAILABLE, { stock: 14 }, { withheld: true });
    if (!(r.status === want && (!code || r.body.code === code) && (await state(id)) === before && !hasTaxField(r.payload))) {
      eOut.push(`${label}: ${r.status} ${J(r.body)}`);
    }
  }
  record(`E1 with the tax fields omitted, every integrity check still runs on the STORED record (${E.length} cases): foreign / vendor-less / conflicting record -> 409, no usable rate -> 400; nothing written`,
    eOut.length === 0, eOut.join(" | "));
  await seed("e_owner", combo(LEGACY));
  const eBefore = await state("e_owner");
  const eB = await formSave("e_owner", UNAVAILABLE, { stock: 15 }, { withheld: true, uid: B });
  record("E2 another seller sending the omitted-tax payload for this Combo -> 403; nothing written",
    eB.status === 403 && (await state("e_owner")) === eBefore, `${eB.status}`);
  const eNull = await update(A, "e_owner", { stock: 15, gstRate: null });
  const eNum = await update(A, "e_owner", { stock: 15, hsn: 6204 });
  record("E3 an explicit null GST rate or a non-string HSN is NOT treated as omission: refused 400; nothing written",
    eNull.status === 400 && eNum.status === 400 && (await state("e_owner")) === eBefore, `${eNull.status}/${eNum.status}`);

  // ================= F. explicit tax change =================
  await seed("f_valid", combo(), validTax());
  const fRead = { kind: "found", data: await getTax("f_valid") };
  const fBad = await formSave("f_valid", fRead, { gstRate: 7 }, { withheld: false });
  const fBadState = await getTax("f_valid");
  record("F1 an explicit unsupported GST rate (7) is still refused 400; the record is unchanged",
    fBad.status === 400 && fBadState.combo.gstRate === 5, `${fBad.status}`);
  const f = await formSave("f_valid", fRead, { gstRate: 12 }, { withheld: false });
  const fP = await getP("f_valid"), fT = await getTax("f_valid");
  record("F2 an explicit valid GST change (5 -> 12) still follows the re-review rule: 200, reReview, reReviewFields has comboTax, product pending, record rate 12, review reset",
    f.status === 200 && f.body.reReview === true && (fP.reReviewFields || []).includes(ct.RE_REVIEW_COMBO_TAX) && fP.approvalStatus === "pending" &&
      fT.combo.gstRate === 12 && fT.comboTaxReview?.status === "UNVERIFIED" && fT.updatedAt.toMillis() !== T0.toMillis(),
    `${f.status} ${J(f.body)} ${J(fP.reReviewFields)} ${fP.approvalStatus}`);

  // ================= G. single products =================
  await seed("g_single", single());
  const gStored = await getP("g_single");
  const gPayload = sellerEditPayload({ ...gStored, id: "g_single" }, { ...gStored, stock: 8 }, { comboTaxWithheld: true });
  const g = await update(A, "g_single", gPayload);
  const gP = await getP("g_single");
  record("G1 single product: the withheld option never drops its GST fields (payload keeps gstRate 18 / hsn 9405); stock save -> 200, public gstRate / hsn unchanged, no private tax record",
    gPayload.gstRate === 18 && gPayload.hsn === "9405" && g.status === 200 && gP.stock === 8 && gP.gstRate === 18 && gP.hsn === "9405" &&
      (await getTax("g_single")) === "ABSENT", `${g.status} ${J(g.body)}`);
  const gView = formValidationView({ ...gStored }, { ...gStored }, { comboTaxWithheld: true });
  const comboFixture = combo(LEGACY);
  const cView = formValidationView({ ...comboFixture }, comboFixture, { comboTaxWithheld: true });
  record("G2 formValidationView: unchanged for a single product and for a non-withheld Combo; for a withheld Combo the client pre-check sees a supported placeholder rate and no gstPercent (never sent)",
    J(gView) === J(gStored) &&
      J(formValidationView({ ...comboFixture }, comboFixture, {})) === J(comboFixture) &&
      validateSellerProductMoney(cView).ok === true && !("gstPercent" in cView),
    J({ g: gView.gstRate, c: cView.gstRate }));

  // ================= wiring: the real page and form use the omission =================
  const root = new URL("../../../", import.meta.url);
  const formSrc = readFileSync(new URL("app/seller/components/ProductForm.tsx", root), "utf8");
  const editSrc = readFileSync(new URL("app/seller/products/edit/[id]/page.tsx", root), "utf8");
  const payloadCalls = formSrc.match(/sellerEditPayload\(/g)?.length ?? 0;
  const withheldCalls = formSrc.match(/\{ comboTaxWithheld \}/g)?.length ?? 0;
  record("W1 wiring: the edit page passes comboTaxWithheld (unavailable reads of a Combo only); ProductForm passes it to EVERY sellerEditPayload call, skips its GST pre-check and validates through formValidationView",
    /comboTaxWithheld=\{taxWithheld\}/.test(editSrc) && /setTaxWithheld\(data\.listingType === "set" && taxRead\.kind === "unavailable"\)/.test(editSrc) &&
      payloadCalls === 2 && withheldCalls === 3 && /!taxFieldsWithheld && !GST_RATE_OPTIONS\.includes/.test(formSrc) && /formValidationView\(/.test(formSrc) &&
      /disabled=\{taxFieldsWithheld\}/.test(formSrc),
    `payloadCalls=${payloadCalls} withheldArgs=${withheldCalls}`);
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
