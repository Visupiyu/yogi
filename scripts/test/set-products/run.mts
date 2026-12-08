/*
 * LOCAL-ONLY emulator regression harness — Set / Combo products, P1
 * (data model + server validation).
 * ---------------------------------------------------------------------------
 *   app/api/seller/create-product, app/api/seller/update-product,
 *   lib/products/setContents.ts, lib/products/setProductsFlag.ts
 *
 * Proves: the Set feature switch is OFF by default and then refuses every set
 * creation; with it ON a valid set is accepted and stored normalised; every
 * malformed listing type / set contents is refused (nothing created); a
 * single product is created exactly as before (no listingType / setContents
 * stored) and may not carry setContents; the ₹499 minimum and MRP rules and
 * the seller-approval checks apply to a set unchanged; listingType can never
 * change on edit; contents edits on an approved set send it back to review,
 * while an unchanged re-send does not.
 *
 * Firestore EMULATOR only (FIRESTORE_EMULATOR_HOST injected by
 * `firebase emulators:exec`). Never touches production, never reads a real
 * service account (a throwaway RSA key is generated). Auth is faked by
 * intercepting the Identity Toolkit fetch.
 *
 * Run:  npm test -- set-products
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
// The switch must start OFF, whatever the shell running the tests has set.
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;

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
const { POST: createProduct } = await import("../../../app/api/seller/create-product/route.ts");
const { POST: updateProduct } = await import("../../../app/api/seller/update-product/route.ts");
const { setProductsEnabled, SET_PRODUCTS_FLAG_ENV } = await import("../../../lib/products/setProductsFlag.ts");
const { validateSetContents, listingTypeOf } = await import("../../../lib/products/setContents.ts");
const { stableStringify } = await import("../../../lib/products/sellerProductFields.ts");

const db = getAdminDb();

type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const COLLECTIONS = ["products", "vendors", "vendors_public", "counters", "rateLimits", "notifications", "audit_logs"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const A = "set_seller_a";
const A2 = "set_seller_a2"; // second Approved seller for the bulk refusal tests (create is rate-limited per seller)
const A3 = "set_seller_a3"; // third Approved seller for the Stage 2 cases (rate limit is per seller)
const PD = "set_seller_pending";
const BL = "set_seller_blocked";

function req(url: string, body: unknown, uid: string) {
  return new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer test:${uid}:${uid}@example.com:true`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function call(fn: (r: Request) => Promise<Response>, url: string, body: unknown, uid: string) {
  const res = await fn(req(url, body, uid));
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}
const create = (uid: string, product: unknown) => call(createProduct, "http://x/api/seller/create-product", { product }, uid);
const update = (uid: string, productId: string, product: unknown) =>
  call(updateProduct, "http://x/api/seller/update-product", { productId, product }, uid);
async function getP(id: string) { return (await db.collection("products").doc(id).get()).data() as any; }
async function productCount(uid: string) { return (await db.collection("products").where("vendorId", "==", uid).get()).size; }
const flagOn = () => { process.env[SET_PRODUCTS_FLAG_ENV] = "true"; };
const flagOff = () => { delete process.env[SET_PRODUCTS_FLAG_ENV]; };

const SINGLE = {
  title: "Brass Lamp", description: "A lamp", brand: "Lumo", categoryId: "HOME", sellingPrice: 499, mrp: 799,
  stock: 20, gstRate: 12, thumbnail: "https://x/t.jpg", images: ["https://x/t.jpg"], slug: "brass-lamp", variants: [],
  specifications: { Material: "Cotton" }, warranty: "", returnDays: 7,
};
// Stage 5A: a new or changed item list declares each item's HSN code and GST
// rate (kept private — productTaxPrivate); T() adds the declaration the
// seller form sends, pub() drops the server-minted itemId for comparisons.
const ITEM_TAX = { hsn: "6204", gstRate: 5 };
const T = (list: any[]) => list.map((c) => ({ ...c, ...ITEM_TAX }));
const pub = (list: any) => (Array.isArray(list) ? list.map(({ itemId: _id, ...rest }: any) => rest) : list);
const CONTENTS = T([
  { name: "  Kurti ", qty: 1, description: " Cotton, straight cut " },
  { name: "Pant", qty: 1, description: "   " },
  { name: "Dupatta", qty: 1 },
]);
// A new Combo declares its own HSN (4, 6 or 8 digits — comboHsnInputError).
const SET = { ...SINGLE, hsn: "6204", title: "3-piece Kurti Set", slug: "kurti-set", sellingPrice: 1299, mrp: 1999, stock: 8, listingType: "set", setContents: CONTENTS };

async function seed() {
  const vendor = (uid: string, status: string) =>
    db.collection("vendors").add({ uid, businessName: `Biz ${uid}`, status, kycStatus: status, taxProfile: { gstStatus: "UNREGISTERED" } });
  await vendor(A, "Approved");
  await vendor(A2, "Approved");
  await vendor(A3, "Approved");
  await vendor(PD, "Pending");
  await vendor(BL, "Blocked");
}

try {
  await clearAll();
  await seed();

  // ============ 1. Feature switch: OFF by default ============
  const offDefault = setProductsEnabled();
  const off = await create(A, SET);
  const loose: Record<string, number> = {};
  for (const v of ["TRUE", "1", "yes", "true ", ""]) {
    process.env[SET_PRODUCTS_FLAG_ENV] = v;
    loose[JSON.stringify(v)] = (await create(A, SET)).status;
  }
  flagOff();
  record("1  feature switch is OFF by default and refuses set creation (403 SET_PRODUCTS_DISABLED); any value other than exactly \"true\" stays OFF; nothing created",
    offDefault === false && off.status === 403 && off.body.code === "SET_PRODUCTS_DISABLED" &&
    Object.values(loose).every((s) => s === 403) && (await productCount(A)) === 0,
    `default=${offDefault} create=${off.status}/${off.body.code} loose=${JSON.stringify(loose)}`);

  // ============ 2. Single product unchanged (switch OFF) ============
  const s1 = await create(A, SINGLE);
  const s2 = await create(A, { ...SINGLE, slug: "brass-lamp-2", listingType: "single" });
  const sp1 = await getP(s1.body.productId);
  const sp2 = await getP(s2.body.productId);
  record("2  single products are created exactly as before with the switch OFF: no listingType / setContents stored (absent = single), even when \"single\" is sent; pending + hidden",
    s1.status === 200 && s2.status === 200 &&
    !("listingType" in sp1) && !("setContents" in sp1) && !("listingType" in sp2) && !("setContents" in sp2) &&
    sp1.approvalStatus === "pending" && sp1.active === false && listingTypeOf(sp1) === "single",
    `${s1.status}/${s2.status} keys1=${Object.keys(sp1 || {}).filter((k) => /listing|set/i.test(k))}`);

  // ============ 3. Single product carrying setContents ============
  const sc1 = await create(A, { ...SINGLE, setContents: CONTENTS });
  const sc2 = await create(A, { ...SINGLE, listingType: "single", setContents: [] });
  const sc3 = await create(A, { ...SINGLE, setContents: null });
  record("3  a single product carrying setContents (any value, incl. [] or null) is refused (400 SET_CONTENTS_NOT_ALLOWED)",
    [sc1, sc2, sc3].every((r) => r.status === 400 && r.body.code === "SET_CONTENTS_NOT_ALLOWED") && (await productCount(A)) === 2,
    `${sc1.status}/${sc2.status}/${sc3.status}`);

  // ============ 4. Valid set (switch ON) ============
  flagOn();
  const v = await create(A, SET);
  const VP = v.body.productId as string;
  const vp = await getP(VP);
  record("4  switch ON: a valid set is accepted; stored listingType \"set\" and NORMALISED contents (trimmed, blank description dropped); stock = complete sets; pending + hidden; vendorId from token",
    v.status === 200 && vp.listingType === "set" &&
    JSON.stringify(pub(vp.setContents)) === JSON.stringify([
      { name: "Kurti", qty: 1, description: "Cotton, straight cut" }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 },
    ]) && vp.stock === 8 && vp.approvalStatus === "pending" && vp.active === false && vp.vendorId === A,
    `${v.status} contents=${JSON.stringify(vp?.setContents)}`);

  const mp = await create(A, { ...SET, slug: "tumblers", title: "Steel Tumbler x6", setContents: T([{ name: "Steel Tumbler", qty: 6 }]) });
  const vr = await create(A, {
    ...SET, slug: "kurti-set-sized", variants: [
      { id: "v_m", attributes: { Size: "M" }, stock: 4, price: 0 },
      { id: "v_l", attributes: { Size: "L" }, stock: 3, price: 1399 },
    ],
  });
  record("5  a one-entry multipack (qty 6) and a set with whole-set size variants are accepted",
    mp.status === 200 && vr.status === 200 && (await getP(vr.body.productId)).variants.length === 2,
    `${mp.status}/${vr.status} ${JSON.stringify(vr.body.error || "")}`);

  // ============ 6. Invalid contents ============
  const elevens = Array.from({ length: 11 }, (_, i) => ({ name: `Item ${i}`, qty: 1 }));
  const bad: Record<string, unknown> = {
    notArray: { name: "Kurti", qty: 2 }, string: "Kurti, Pant", empty: [], tooMany: elevens,
    onePiece: [{ name: "Kurti", qty: 1 }], qty0: [{ name: "A", qty: 0 }, { name: "B", qty: 1 }],
    qtyFraction: [{ name: "A", qty: 1.5 }, { name: "B", qty: 1 }], qtyString: [{ name: "A", qty: "2" }],
    qty51: [{ name: "A", qty: 51 }], qtyNegative: [{ name: "A", qty: -2 }, { name: "B", qty: 3 }],
    qtyNaNish: [{ name: "A", qty: null }, { name: "B", qty: 2 }], nameEmpty: [{ name: "  ", qty: 2 }],
    nameNumber: [{ name: 5, qty: 2 }], nameMissing: [{ qty: 2 }], nameLong: [{ name: "x".repeat(81), qty: 2 }],
    nameControl: [{ name: "Kur\u0007ti", qty: 2 }],
    descLong: [{ name: "A", qty: 2, description: "d".repeat(201) }], descNumber: [{ name: "A", qty: 2, description: 7 }],
    descNull: [{ name: "A", qty: 2, description: null }], extraKey: [{ name: "A", qty: 2, price: 100 }],
    stockKey: [{ name: "A", qty: 2, stock: 9 }], entryNull: [null, { name: "B", qty: 2 }],
    entryArray: [["A", 2]], entryString: ["Kurti"],
  };
  const before6 = await productCount(A2);
  const badStatus: Record<string, string> = {};
  for (const [k, contents] of Object.entries(bad)) {
    const r = await create(A2, { ...SET, slug: `bad-${k}`, setContents: contents });
    badStatus[k] = `${r.status}/${r.body.code}`;
  }
  record("6  every malformed set contents is refused (400 INVALID_SET_CONTENTS) — not array, empty, >10 entries, <2 total pieces, qty 0/fraction/string/>50/negative/null, bad/long/control-char name, bad/long description, unknown entry keys (price, stock), non-object entries; nothing created",
    Object.values(badStatus).every((s) => s === "400/INVALID_SET_CONTENTS") && (await productCount(A2)) === before6,
    JSON.stringify(badStatus));

  // ============ 7. Invalid listing type / missing contents / unknown fields ============
  const lt: Record<string, string> = {};
  for (const t of ["bundle", "SET", "", null, 1, true, ["set"]]) {
    const r = await create(A2, { ...SET, slug: "lt", listingType: t });
    lt[JSON.stringify(t)] = `${r.status}/${r.body.code}`;
  }
  const missing = await create(A2, { ...SET, slug: "missing", setContents: undefined });
  const unknown = await create(A2, { ...SET, slug: "unknown", setPieceCount: 3 });
  const unknown2 = await create(A2, { ...SET, slug: "unknown2", components: CONTENTS });
  record("7  invalid listingType values refused (400 INVALID_LISTING_TYPE); a set with no contents refused (400 SET_CONTENTS_REQUIRED); unknown top-level fields refused (400, existing allow-list); nothing created",
    Object.values(lt).every((s) => s === "400/INVALID_LISTING_TYPE") &&
    missing.status === 400 && missing.body.code === "SET_CONTENTS_REQUIRED" &&
    unknown.status === 400 && unknown2.status === 400 && (await productCount(A2)) === before6,
    `lt=${JSON.stringify(lt)} missing=${missing.status}/${missing.body.code} unknown=${unknown.status}/${unknown2.status}`);

  // ============ 8. Price policy unchanged on sets ============
  const p498 = await create(A, { ...SET, slug: "p498", sellingPrice: 498 });
  const noMrp = await create(A, { ...SET, slug: "nomrp", mrp: undefined });
  const overMrp = await create(A, { ...SET, slug: "overmrp", sellingPrice: 2500 });
  const varLow = await create(A, { ...SET, slug: "varlow", variants: [{ id: "v1", attributes: { Size: "S" }, stock: 1, price: 450 }] });
  const ok499 = await create(A, { ...SET, slug: "ok499", sellingPrice: 499 });
  record("8  ₹499 minimum and MRP rules apply to a set's one combined price unchanged: 498 / missing MRP / above MRP / variant below 499 refused (400); exactly 499 accepted",
    p498.status === 400 && noMrp.status === 400 && overMrp.status === 400 && varLow.status === 400 && ok499.status === 200,
    `${p498.status}/${noMrp.status}/${overMrp.status}/${varLow.status}/${ok499.status}`);

  // ============ 9. Seller authorization unchanged ============
  const pdSet = await create(PD, SET);
  const blSet = await create(BL, SET);
  const noVendor = await create("set_no_vendor", SET);
  record("9  seller approval applies to sets unchanged: Pending, Blocked and no-vendor sellers refused (403), nothing created",
    pdSet.status === 403 && blSet.status === 403 && noVendor.status === 403 &&
    (await productCount(PD)) === 0 && (await productCount(BL)) === 0,
    `${pdSet.status}/${blSet.status}/${noVendor.status}`);

  // ============ 10. listingType is fixed after creation ============
  const SP = s1.body.productId as string;
  const toSingle = await update(A, VP, { listingType: "single" });
  const toSet = await update(A, SP, { listingType: "set", setContents: CONTENTS });
  const toBad = await update(A, VP, { listingType: "bundle" });
  const sameSet = await update(A, VP, { listingType: "set", stock: 9 });
  const sameSingle = await update(A, SP, { listingType: "single", stock: 21 });
  const vpA = await getP(VP);
  const spA = await getP(SP);
  record("10 listingType can't change on edit (set→single and single→set 403 LISTING_TYPE_LOCKED, invalid 400); re-sending the SAME type is allowed and never written (a legacy single stays without listingType)",
    toSingle.status === 403 && toSingle.body.code === "LISTING_TYPE_LOCKED" &&
    toSet.status === 403 && toSet.body.code === "LISTING_TYPE_LOCKED" && toBad.status === 400 &&
    sameSet.status === 200 && vpA.listingType === "set" && vpA.stock === 9 &&
    sameSingle.status === 200 && !("listingType" in spA) && !("setContents" in spA) && spA.stock === 21,
    `toSingle=${toSingle.status}/${toSingle.body.code} toSet=${toSet.status} bad=${toBad.status} same=${sameSet.status}/${sameSingle.status}`);

  // ============ 11. Contents on a single / invalid contents on a set ============
  const singleContents = await update(A, SP, { setContents: CONTENTS });
  const badEdit = await update(A, VP, { setContents: [{ name: "Kurti", qty: 1 }], stock: 3 });
  const vpB = await getP(VP);
  record("11 update: setContents on a single product refused (400 SET_CONTENTS_NOT_ALLOWED); invalid contents on a set refused (400) and nothing written — not even the valid stock beside it",
    singleContents.status === 400 && singleContents.body.code === "SET_CONTENTS_NOT_ALLOWED" && !("setContents" in (await getP(SP))) &&
    badEdit.status === 400 && badEdit.body.code === "INVALID_SET_CONTENTS" && vpB.stock === 9 && vpB.setContents.length === 3,
    `${singleContents.status}/${badEdit.status}`);

  // ============ 12. Pending set: contents edit saved, stays pending ============
  const pendingEdit = await update(A, VP, { setContents: T([{ name: "Kurti", qty: 1 }, { name: "Palazzo", qty: 1 }]) });
  const vpC = await getP(VP);
  record("12 a pending set's contents can be edited (saved normalised, stays pending, no re-review stamp)",
    pendingEdit.status === 200 && vpC.approvalStatus === "pending" && vpC.setContents[1].name === "Palazzo" && !vpC.reReviewFields,
    `${pendingEdit.status}`);

  // ============ 13. Approved set: contents edit → re-review ============
  await db.collection("products").doc(VP).update({ approvalStatus: "approved", approved: true, active: true });
  const reordered = (await getP(VP)).setContents.map((c: any) => ({ gstRate: ITEM_TAX.gstRate, qty: c.qty, hsn: ` ${ITEM_TAX.hsn} `, itemId: c.itemId, name: c.name }));
  const resend = await update(A, VP, { setContents: reordered, stock: 7 });
  const vpD = await getP(VP);
  const resendOk = resend.status === 200 && resend.body.reReview === false && vpD.approvalStatus === "approved" && vpD.active === true && vpD.stock === 7;
  const stockOnly = await update(A, VP, { stock: 6, sellingPrice: 1199 });
  const vpE = await getP(VP);
  const stockOk = stockOnly.status === 200 && stockOnly.body.reReview === false && vpE.approvalStatus === "approved";
  const kept13 = (await getP(VP)).setContents.map((c: any) => ({ itemId: c.itemId, name: c.name, qty: c.qty, ...ITEM_TAX }));
  const contentEdit = await update(A, VP, { setContents: [...kept13, { name: "Dupatta", qty: 1, ...ITEM_TAX }] });
  const vpF = await getP(VP);
  record("13 approved set: an UNCHANGED contents re-send (other key order, item ids kept, HSN padded with spaces) and a stock/price edit do not trigger review; adding an item sends it back to pending + hidden with reReviewFields [setContents, itemTax] (Stage 5A: the new item's declaration)",
    resendOk && stockOk && contentEdit.status === 200 && contentEdit.body.reReview === true &&
    vpF.approvalStatus === "pending" && vpF.active === false && vpF.approved === false &&
    JSON.stringify(vpF.reReviewFields) === JSON.stringify(["setContents", "itemTax"]) && vpF.setContents.length === 3,
    `resend=${resend.status}/${resend.body.reReview} stock=${stockOnly.status}/${stockOnly.body.reReview} edit=${contentEdit.status}/${contentEdit.body.reReview} fields=${JSON.stringify(vpF?.reReviewFields)}`);

  // ============ 14. Price policy on set edits ============
  const editLow = await update(A, VP, { sellingPrice: 400 });
  record("14 the ₹499 minimum still applies to edits of a set (400, price unchanged)",
    editLow.status === 400 && (await getP(VP)).sellingPrice === 1199, `${editLow.status}`);

  // ============ 15. Switch OFF: existing sets keep working, creation refused ============
  flagOff();
  const offEdit = await update(A, VP, { stock: 5 });
  const offCreate = await create(A, { ...SET, slug: "after-off" });
  record("15 switching OFF again refuses new sets (403) but does not lock an existing set's seller out of ordinary edits (200)",
    offEdit.status === 200 && (await getP(VP)).stock === 5 && offCreate.status === 403 && offCreate.body.code === "SET_PRODUCTS_DISABLED",
    `edit=${offEdit.status} create=${offCreate.status}`);

  // ============ 16. Pure validator ============
  const pure = validateSetContents([{ name: "A", qty: 2 }]);
  record("16 validator: { name, qty } with qty 2 is a valid one-entry set", pure.ok === true, JSON.stringify(pure));

  // ============ 17. Unicode safety (follow-up fix 1) ============
  // Each invisible / control / bidi character, alone (an "invisible-only"
  // name) and inside otherwise normal text, in a name and in a description.
  const INVISIBLE: Record<string, string> = {
    C0_NUL: "\u0000", C0_TAB: "\t", C0_LF: "\n", DEL: "\u007f", C1_START: "\u0080", C1_NEL: "\u0085", C1_END: "\u009f",
    CGJ: "\u034f", MVS: "\u180e", ZWSP: "\u200b", ZWNJ: "\u200c", ZWJ: "\u200d", LRM: "\u200e", RLM: "\u200f",
    LRE: "\u202a", RLE: "\u202b", PDF: "\u202c", LRO: "\u202d", RLO: "\u202e",
    WJ: "\u2060", INVISIBLE_TIMES: "\u2062", INVISIBLE_PLUS: "\u2064",
    LRI: "\u2066", RLI: "\u2067", FSI: "\u2068", PDI: "\u2069", BOM: "\ufeff",
  };
  const uni: Record<string, string> = {};
  for (const [label, ch] of Object.entries(INVISIBLE)) {
    const only = validateSetContents([{ name: ch + ch, qty: 2 }]);
    const inside = validateSetContents([{ name: `Kur${ch}ti`, qty: 2 }]);
    const desc = validateSetContents([{ name: "Kurti", qty: 2, description: `Cotton${ch}blend` }]);
    if (only.ok || inside.ok || desc.ok) uni[label] = `only=${only.ok} inside=${inside.ok} desc=${desc.ok}`;
  }
  const spaces = ["\u00a0\u00a0", "\u2003", "\u3000", " \u00a0 "].map((s) => validateSetContents([{ name: s, qty: 2 }]).ok);
  const routeZw = await create(A2, { ...SET, slug: "zw", setContents: [{ name: "\u200b\u200b", qty: 2 }] });
  const routeRlo = await create(A2, { ...SET, slug: "rlo", setContents: [{ name: "Kurti \u202e1x", qty: 2 }] });
  const routeIso = await create(A2, { ...SET, slug: "iso", setContents: [{ name: "Kurti", qty: 2, description: "\u2066x\u2069" }] });
  const zwEdit = await update(A, VP, { setContents: [{ name: "Kurti", qty: 1 }, { name: "\u200d", qty: 1 }] });
  record("17 Unicode safety: C0/DEL/C1 controls, CGJ, MVS, zero-width (U+200B–U+200F, U+2060–U+2064, U+FEFF) and bidi overrides/isolates (U+202A–U+202E, U+2066–U+2069) are refused alone, inside a name and inside a description; names of only Unicode spaces are refused; the routes refuse them on create and edit (400) and nothing is written",
    Object.keys(uni).length === 0 && spaces.every((ok) => ok === false) &&
    [routeZw, routeRlo, routeIso].every((r) => r.status === 400 && r.body.code === "INVALID_SET_CONTENTS") &&
    zwEdit.status === 400 && (await getP(VP)).setContents.every((c: any) => c.name !== "\u200d"),
    `leaks=${JSON.stringify(uni)} spaces=${JSON.stringify(spaces)} routes=${routeZw.status}/${routeRlo.status}/${routeIso.status} edit=${zwEdit.status}`);

  // ============ 18. < and > are legitimate text (follow-up fix 3) ============
  const ANGLE = [
    { name: "Kids set (<2 yrs)", qty: 1, description: "Waist > 28 in & length < 40 in" },
    { name: "<Dupatta>", qty: 1, description: "\"Silk\" <b>not markup</b>" },
  ];
  flagOn();
  const angle = await create(A2, { ...SET, slug: "angle", setContents: T(ANGLE) });
  const angleP = angle.status === 200 ? await getP(angle.body.productId) : null;
  const angleEdit = angle.status === 200
    ? await update(A2, angle.body.productId, { setContents: T([...ANGLE, { name: "Pant (size > M)", qty: 1 }]) })
    : { status: 0, body: {} as any };
  flagOff();
  record("18 text containing < > & \" is accepted on create and edit and stored VERBATIM (no stripping, no entity-encoding — escaping is each output surface's job)",
    angle.status === 200 && JSON.stringify(pub(angleP?.setContents)) === JSON.stringify(ANGLE) &&
    angleEdit.status === 200 && (await getP(angle.body.productId)).setContents[2].name === "Pant (size > M)",
    `create=${angle.status} edit=${angleEdit.status} stored=${JSON.stringify(angleP?.setContents)}`);

  // ============ 19. Unchanged contents are not re-validated (follow-up fix 2) ============
  // A set whose STORED contents would fail today's validation (written before
  // a rule existed, or by an admin): an ordinary edit that re-sends those
  // contents unchanged must still work; any CHANGE must be fully validated.
  const LEGACY_CONTENTS = [
    { name: "Kurti\u200b", qty: 0 },                       // invisible char + qty 0
    { name: "x".repeat(90), qty: 1, description: 5 },      // too long + non-string description
  ];
  await db.collection("products").doc("legacy_set").set({
    ...SINGLE, slug: "legacy-set", vendorId: A, vendorName: `Biz ${A}`, listingType: "set", setContents: LEGACY_CONTENTS,
    approvalStatus: "approved", approved: true, active: true, featured: false, sales: 0,
  });
  const reordered19 = LEGACY_CONTENTS.map((c: any) => Object.fromEntries(Object.entries(c).reverse()));
  const keep = await update(A, "legacy_set", { setContents: reordered19, stock: 15, sellingPrice: 599 });
  const l1 = await getP("legacy_set");
  const keepOk = keep.status === 200 && keep.body.reReview === false && l1.stock === 15 && l1.sellingPrice === 599 &&
    l1.approvalStatus === "approved" && l1.active === true && stableStringify(l1.setContents) === stableStringify(LEGACY_CONTENTS) &&
    l1.setContents.length === 2 && l1.setContents[0].qty === 0;
  const stillBad = await update(A, "legacy_set", { setContents: [{ name: "Kurti\u200b", qty: 0 }, { name: "Pant", qty: 1 }], stock: 14 });
  const l2 = await getP("legacy_set");
  const stillBadOk = stillBad.status === 400 && stillBad.body.code === "INVALID_SET_CONTENTS" && l2.stock === 15;
  const fixed = await update(A, "legacy_set", { setContents: T([{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }]) });
  const l3 = await getP("legacy_set");
  const fixedOk = fixed.status === 200 && fixed.body.reReview === true && l3.approvalStatus === "pending" &&
    JSON.stringify(pub(l3.setContents)) === JSON.stringify([{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }]);
  // A single product can never gain contents through the "unchanged" path.
  const singleGain = await update(A, SP, { setContents: [{ name: "Kurti", qty: 2 }] });
  const singleEmpty = await update(A, SP, { setContents: [] });
  record("19 unchanged stored contents (even ones that fail today's rules, re-sent in another key order) do not block a stock/price edit — 200, no re-review, contents untouched; a CHANGED list is fully validated (invalid → 400, nothing written; valid → saved + re-review); a single product still can't gain contents (400)",
    keepOk && stillBadOk && fixedOk &&
    singleGain.status === 400 && singleEmpty.status === 400 && !("setContents" in (await getP(SP))),
    `keep=${keep.status}/${keep.body.reReview} stillBad=${stillBad.status} fixed=${fixed.status}/${fixed.body.reReview} single=${singleGain.status}/${singleEmpty.status}`);

  // ============ 20. Unicode categories, fillers, marks, multilingual ============
  // Every character is built from its code point (String.fromCodePoint), so
  // this source contains no literal invisible characters and no escapes.
  const cp = (...c: number[]) => String.fromCodePoint(...c);
  const NEW_INVISIBLE: Record<string, number> = {
    ALM_061C: 0x061c, SOFT_HYPHEN_00AD: 0x00ad, MVS_180E: 0x180e,
    ANNOTATION_FFF9: 0xfff9, ANNOTATION_FFFA: 0xfffa, ANNOTATION_FFFB: 0xfffb,
    TAG_E0001: 0xe0001, TAG_E0041: 0xe0041, TAG_E007F: 0xe007f,
    LINE_SEP_2028: 0x2028, PARA_SEP_2029: 0x2029,
    HANGUL_FILLER_3164: 0x3164, HALFWIDTH_FILLER_FFA0: 0xffa0, CHOSEONG_FILLER_115F: 0x115f, JUNGSEONG_FILLER_1160: 0x1160,
    BRAILLE_BLANK_2800: 0x2800, KHMER_17B4: 0x17b4, KHMER_17B5: 0x17b5, MONGOLIAN_FVS_180B: 0x180b, MONGOLIAN_FVS_180F: 0x180f,
    VS1_FE00: 0xfe00, VS16_FE0F: 0xfe0f, VS17_E0100: 0xe0100, VS256_E01EF: 0xe01ef,
    PRIVATE_USE_E000: 0xe000, PRIVATE_USE_F0000: 0xf0000, UNASSIGNED_0378: 0x0378,
    LONE_SURROGATE_D800: 0xd800, C1_NEL_0085: 0x0085, VT_000B: 0x000b, CGJ_034F: 0x034f,
  };
  const leaks20: Record<string, string> = {};
  for (const [label, code] of Object.entries(NEW_INVISIBLE)) {
    const c = code === 0xd800 ? String.fromCharCode(0xd800) : cp(code);
    const cases = {
      only: [{ name: c + c, qty: 2 }],
      inside: [{ name: `Kur${c}ti`, qty: 2 }],
      atStart: [{ name: `${c}Kurti`, qty: 2 }],
      atEnd: [{ name: `Kurti${c}`, qty: 2 }],
      desc: [{ name: "Kurti", qty: 2, description: `Cotton${c}blend` }],
      descEdge: [{ name: "Kurti", qty: 2, description: `${c}Cotton` }],
    };
    const passed = Object.entries(cases).filter(([, v]) => validateSetContents(v).ok).map(([k]) => k);
    if (passed.length) leaks20[label] = passed.join(",");
  }
  const MARKS_ONLY: Record<string, string> = {
    acute_x2: cp(0x0301, 0x0301),
    gujarati_vowel_sign_i: cp(0x0abf),
    gujarati_virama_x2: cp(0x0acd, 0x0acd),
    devanagari_anusvara: cp(0x0902),
    marks_and_spaces: ` ${cp(0x0301)} ${cp(0x0abf)} `,
  };
  const marksPassed = Object.entries(MARKS_ONLY).filter(([, n]) => validateSetContents([{ name: n, qty: 2 }]).ok).map(([k]) => k);
  const marksDescPassed = Object.entries(MARKS_ONLY)
    .filter(([, d]) => validateSetContents([{ name: "Kurti", qty: 2, description: d }]).ok).map(([k]) => k);

  const LEGIT: string[] = [
    "કુર્તી સેટ",                       // Gujarati (letters with combining vowel signs + virama)
    "કુર્તી + પાયજામો + દુપટ્ટો",
    "कुर्ता पायजामा",                   // Hindi
    "புடவை",                            // Tamil
    "শাড়ি",                             // Bengali
    "عباية",                             // Arabic (RTL letters, no bidi controls)
    "浴衣",                              // Japanese
    "한복",                              // Korean (real Hangul syllables, not fillers)
    "Café crème",                        // precomposed accents
    `Cafe${cp(0x0301)} au lait`,         // decomposed: e + combining acute
    "Saree & Blouse (<2 yrs)",
    "T-shirt (L) / 2-in-1",
    "₹ coin pouch",
    `${cp(0x1f457)} dress`,              // emoji without a variation selector
    "Kurti  with  double  spaces",
  ];
  const legitFailed = LEGIT.filter((n) => !validateSetContents([{ name: n, qty: 2, description: `${n} — ${n}` }]).ok);

  // Routes: create refuses (nothing created); a CHANGED-contents edit refuses
  // (nothing written, not even the stock sent alongside); legitimate
  // multilingual contents are accepted on create and stored as sent.
  const countBefore20 = await productCount(A2);
  const badCreates = [
    [{ name: `Kurti${cp(0x061c)}`, qty: 2 }],
    [{ name: `Kurti${cp(0x2028)}Pant`, qty: 2 }],
    [{ name: cp(0x3164, 0x3164), qty: 2 }],
    [{ name: cp(0x0301, 0x0301), qty: 2 }],
    [{ name: "Kurti", qty: 2, description: `${cp(0x2029)}Cotton` }],
  ];
  flagOn();
  const badCreateStatus: string[] = [];
  for (const [i, contents] of badCreates.entries()) {
    const r = await create(A2, { ...SET, slug: `u20-${i}`, setContents: contents });
    badCreateStatus.push(`${r.status}/${r.body.code}`);
  }
  const countAfterBad = await productCount(A2);
  const GUJ = [
    { name: "કુર્તી", qty: 1, description: "સુતરાઉ" },
    { name: "પાયજામો", qty: 1 },
    { name: "દુપટ્ટો", qty: 1 },
  ];
  const guj = await create(A2, { ...SET, slug: "u20-guj", title: "કુર્તી સેટ", setContents: T(GUJ) });
  flagOff();
  const gujP = guj.status === 200 ? await getP(guj.body.productId) : null;
  const vpBefore20 = await getP(VP);
  const badEdit20 = await update(A, VP, {
    stock: (vpBefore20.stock || 0) + 3,
    setContents: [{ name: "Kurti", qty: 1 }, { name: `Pa${cp(0xfe0f)}nt`, qty: 1 }],
  });
  const vpAfter20 = await getP(VP);
  record("20 Unicode categories (Cc, Cf incl. U+061C/U+00AD/U+FFF9–B/tags, Zl, Zp, Co, Cn, lone surrogates), blank fillers (U+3164, U+FFA0, U+115F, U+1160, U+2800), U+17B4/5, Mongolian FVS and variation selectors are refused alone, embedded, at either end and in descriptions; combining-mark-only names/descriptions refused; legitimate Gujarati / Hindi / Tamil / Bengali / Arabic / Japanese / Korean / accented / symbol text passes; routes refuse on create (nothing created) and on a changed-content edit (nothing written), and store Gujarati contents verbatim",
    Object.keys(leaks20).length === 0 && marksPassed.length === 0 && marksDescPassed.length === 0 && legitFailed.length === 0 &&
    badCreateStatus.every((s) => s === "400/INVALID_SET_CONTENTS") && countAfterBad === countBefore20 &&
    guj.status === 200 && JSON.stringify(pub(gujP?.setContents)) === JSON.stringify(GUJ) &&
    badEdit20.status === 400 && badEdit20.body.code === "INVALID_SET_CONTENTS" &&
    vpAfter20.stock === vpBefore20.stock && stableStringify(vpAfter20.setContents) === stableStringify(vpBefore20.setContents),
    `leaks=${JSON.stringify(leaks20)} marks=${JSON.stringify(marksPassed)}/${JSON.stringify(marksDescPassed)} legitFailed=${JSON.stringify(legitFailed)} creates=${badCreateStatus.join(",")} count=${countBefore20}->${countAfterBad} guj=${guj.status} edit=${badEdit20.status}`);

  // ============ 21. Stage 2 — the ₹499 rule on a Combo's OWN price ============
  // Items inside a Combo carry no price (worth less than ₹499 each is fine);
  // the complete Combo price and every variant price must be ₹499 or more.
  const KPD = T([{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }]);
  const COMBO = { ...SINGLE, hsn: "6204", categoryId: "FASHION", title: "Kurti Pant Dupatta Combo", slug: "kpd-combo", sellingPrice: 599, mrp: 999, stock: 5, listingType: "set", setContents: KPD };
  flagOn();
  const c599 = await create(A3, COMBO);
  const c599P = c599.status === 200 ? await getP(c599.body.productId) : null;
  const n21a = await productCount(A3);
  const c450 = await create(A3, { ...COMBO, slug: "kpd-450", sellingPrice: 450 });
  const v450c = await create(A3, { ...COMBO, slug: "kpd-v450", variants: [
    { id: "v_s", attributes: { Size: "S" }, stock: 2, price: 599 },
    { id: "v_m", attributes: { Size: "M" }, stock: 2, price: 450 },
  ] });
  const n21b = await productCount(A3);
  flagOff();
  const CID = c599.body.productId as string;
  const u450 = await update(A3, CID, { sellingPrice: 450 });
  const afterU450 = await getP(CID);
  const uv450 = await update(A3, CID, { variants: [{ id: "v_m", attributes: { Size: "M" }, stock: 2, price: 450 }] });
  const afterUv450 = await getP(CID);
  const uv649 = await update(A3, CID, { variants: [{ id: "v_m", attributes: { Size: "M" }, stock: 2, price: 649 }] });
  const afterUv649 = await getP(CID);
  record("21 ₹499 on the Combo's own price: a ₹599 Kurti/Pant/Dupatta Combo (items carry no price) is accepted; ₹450 is refused on create, on update and as a variant price (create and update); nothing written; a ₹649 variant is accepted",
    c599.status === 200 && c599P?.sellingPrice === 599 && c599P?.listingType === "set" &&
    c599P.setContents.every((c: Record<string, unknown>) => !("price" in c)) &&
    c450.status === 400 && v450c.status === 400 && n21b === n21a &&
    u450.status === 400 && afterU450.sellingPrice === 599 &&
    uv450.status === 400 && !(afterUv450.variants || []).length &&
    uv649.status === 200 && afterUv649.variants?.[0]?.price === 649,
    `create599=${c599.status} create450=${c450.status} variant450=${v450c.status} count=${n21a}->${n21b} update450=${u450.status} updVar450=${uv450.status} updVar649=${uv649.status}`);

  // ============ 22. Stage 2 — temporary Grocery Combo restriction ============
  flagOn();
  const g1 = await create(A3, { ...COMBO, slug: "g1", categoryId: "GROCERY" });
  const g2 = await create(A3, { ...COMBO, slug: "g2", categoryId: " grocery " });
  const n22 = await productCount(A3);
  const gSingle = await create(A3, { ...SINGLE, slug: "g-single", categoryId: "GROCERY", title: "Basmati Rice 5kg" });
  const gSingleP = gSingle.status === 200 ? await getP(gSingle.body.productId) : null;
  flagOff();
  const gSingleOff = await create(A3, { ...SINGLE, slug: "g-single-off", categoryId: "GROCERY", title: "Toor Dal 2kg" });
  // A PENDING Combo may not be moved into Grocery; other pending edits still work.
  const before22 = await getP(CID);
  const toGrocery = await update(A3, CID, { categoryId: "GROCERY", stock: 9 });
  const after22 = await getP(CID);
  const stockOnly22 = await update(A3, CID, { stock: 9 });
  const after22b = await getP(CID);
  // A pending Grocery SINGLE product edits normally (incl. category within Grocery rules).
  const gEdit = gSingle.status === 200 ? await update(A3, gSingle.body.productId, { stock: 33 }) : { status: 0, body: {} };
  const homeToGrocery = await create(A3, { ...SINGLE, slug: "home-single" });
  const hg = homeToGrocery.status === 200 ? await update(A3, homeToGrocery.body.productId, { categoryId: "GROCERY" }) : { status: 0, body: {} };
  record("22 Grocery Combos are refused SERVER-SIDE (400 COMBO_CATEGORY_NOT_AVAILABLE, any case/spaces, nothing created); a pending Combo can't be moved into Grocery (nothing written, not even the stock sent with it) while its other edits still save; Grocery SINGLE products create and edit normally with the switch ON or OFF",
    [g1, g2].every((r) => r.status === 400 && r.body.code === "COMBO_CATEGORY_NOT_AVAILABLE") && n22 === n21b &&
    gSingle.status === 200 && gSingleP && !("listingType" in gSingleP) && gSingleP.categoryId === "GROCERY" &&
    gSingleOff.status === 200 &&
    before22.approvalStatus === "pending" &&
    toGrocery.status === 400 && toGrocery.body.code === "COMBO_CATEGORY_NOT_AVAILABLE" &&
    after22.categoryId === "FASHION" && after22.stock === before22.stock &&
    stockOnly22.status === 200 && after22b.stock === 9 &&
    gEdit.status === 200 && hg.status === 200,
    `g1=${g1.status}/${g1.body.code} g2=${g2.status} single=${gSingle.status}/${gSingleOff.status} toGrocery=${toGrocery.status}/${toGrocery.body.code} stockOnly22=${stockOnly22.status} gEdit=${gEdit.status} homeToGrocery=${hg.status}`);
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
