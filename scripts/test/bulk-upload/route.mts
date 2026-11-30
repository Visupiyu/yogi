/*
 * LOCAL-ONLY emulator regression harness — Bulk Product Upload route
 * (app/api/seller/bulk-create-products).
 *
 * Proves: the same gates as single-product creation (signed in, Approved
 * seller with ONE vendor record, GST listing eligibility); request limits;
 * "check" writes nothing; "import" creates each valid row independently with
 * exactly the server-owned fields a form-created product gets (pending review,
 * hidden, server identity, fresh product number, derived discount) while
 * invalid rows — incl. a forged ₹100 price or another seller's photo — are
 * refused; and duplicates are impossible: re-submitting, two concurrent
 * submissions, the same SKU twice in one file, or a SKU already used by a
 * form-created product never produce a second product. SKUs are per seller.
 * Blank SKUs: different rows become different products with generated SKUs;
 * retries, races, re-uploads of a row that created a product (also after that
 * product was edited), and rows currently matching an existing product or
 * another row never create a second one; check mode agrees and creates
 * nothing. A skipped row reports the product that matches it now, and its own
 * edited product only when no other one matches. A row with a Category path
 * and the same row with its Category Code are one product, in either order.
 * Variants and specifications are stored as a form-created product's are, with
 * ids made by the server; forged ones are refused, and retries and races keep
 * the one product with its first variant ids. The stored variants work with
 * the shared order-stock and Bulk Edit code.
 *
 * Firestore EMULATOR only (FIRESTORE_EMULATOR_HOST injected by
 * `firebase emulators:exec`). Auth is faked by intercepting the Identity
 * Toolkit fetch; a throwaway service-account key is generated.
 *
 * Run:
 *   npx firebase emulators:exec --only firestore --project demo-yomico-test \
 *     "npx tsx --tsconfig scripts/test/mobile-variant/tsconfig.harness.json scripts/test/bulk-upload/route.mts"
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

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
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
const { POST: bulkRoute } = await import("../../../app/api/seller/bulk-create-products/route.ts");
const { POST: createProduct } = await import("../../../app/api/seller/create-product/route.ts");
const { POST: bulkEdit } = await import("../../../app/api/seller/bulk-edit-products/route.ts");
const { hasStockBearingVariants, planVariantDecrements, sumVariantStock } = await import("../../../lib/products/inventory.ts");
const { BULK_COLUMNS, draftFromRow, draftsFromSheets, productFingerprint, withImages, MAX_BULK_ROWS } = await import("../../../lib/products/bulkUpload.ts");
const { selectFirebaseConfig } = await import("../../../lib/firebaseConfig.ts");
const { autoSkuProductDocId, bulkProductDocId } = await import("../../../lib/products/bulkUploadServer.ts");

const db = getAdminDb();
const BUCKET = selectFirebaseConfig().storageBucket;

type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const COLLECTIONS = ["products", "vendors", "counters", "rateLimits"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const A = "seller_bulk_a", B = "seller_bulk_b", P = "seller_bulk_pending", G = "seller_bulk_gst_pending", D = "seller_bulk_dup";
// Blank-SKU scenarios (own sellers, so the scenarios above stay independent).
const E = "seller_bulk_blank_e", F = "seller_bulk_blank_f", H = "seller_bulk_blank_h", I = "seller_bulk_blank_i";
// Which existing product a skipped row reports.
const J = "seller_bulk_lookup_j", K = "seller_bulk_lookup_k";
// Category path rows and older Category Code rows.
const L = "seller_bulk_path_l";
// Variants and specifications; retries and races of a product with variants.
const M = "seller_bulk_variants_m", N = "seller_bulk_variants_n";

async function call(fn: (r: Request) => Promise<Response>, url: string, body: unknown, uid: string | null) {
  const res = await fn(new Request(url, {
    method: "POST",
    headers: { ...(uid ? { authorization: `Bearer test:${uid}:${uid}@example.com:true` } : {}), "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}
const bulk = (uid: string | null, body: unknown) => call(bulkRoute, "http://x/api/seller/bulk-create-products", body, uid);

const photo = (uid: string, name: string) =>
  `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(`products/${uid}/${name}`)}?alt=media&token=t`;
/** A row exactly as the seller page builds it. */
function pageRow(rowNumber: number, uid: string, over: Record<string, unknown> = {}, photos = 1) {
  const draft = draftFromRow({ rowNumber, cells: {
    sku: `SKU-${rowNumber}`, title: `Bulk Product ${rowNumber}`, description: "Made for the bulk test.", brand: "Lumo",
    categoryCode: "MEN_TSHIRT_ROUND_NECK", mrp: 999, sellingPrice: 799, stock: 10, gstRate: 12, imageFiles: "a.jpg", ...over,
  } as never });
  if (draft.errors.length) throw new Error(`test row ${rowNumber} invalid: ${draft.errors.join("; ")}`);
  const urls = Array.from({ length: photos }, (_, i) => photo(uid, `r${rowNumber}-${i}.jpg`));
  return { rowNumber, product: withImages(draft.product, urls) };
}
/** The same row as the new template gives it: a Category path, no code. */
function pathRow(rowNumber: number, uid: string, categoryPath: string, over: Record<string, unknown> = {}) {
  const draft = draftFromRow({ rowNumber, cells: {
    sku: "", title: `Bulk Product ${rowNumber}`, description: "Made for the bulk test.", brand: "Lumo",
    categoryPath, mrp: 999, sellingPrice: 799, stock: 10, gstRate: 12, imageFiles: "a.jpg", ...over,
  } as never });
  if (draft.errors.length) throw new Error(`test row ${rowNumber} invalid: ${draft.errors.join("; ")}`);
  return { rowNumber, product: withImages(draft.product, [photo(uid, `r${rowNumber}-0.jpg`)]) };
}
const noPhotos = (r: { rowNumber: number; product: Record<string, unknown> }) => {
  const { images: _i, thumbnail: _t, ...rest } = r.product;
  return { rowNumber: r.rowNumber, product: rest };
};
async function productsOf(uid: string) {
  return (await db.collection("products").where("vendorId", "==", uid).get()).docs.map((d) => ({ id: d.id, ...d.data() } as any));
}

async function seed() {
  const gst = { taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" }, taxVerificationStatus: "VERIFIED" };
  const vendor = (uid: string, extra: Record<string, unknown>) =>
    db.collection("vendors").add({ uid, email: `${uid}@example.com`, businessName: `Shop ${uid}`, status: "Approved", kycStatus: "Approved", ...gst, ...extra });
  await vendor(A, {});
  await vendor(B, {});
  await vendor(P, { status: "Pending", kycStatus: "Pending" });
  await vendor(G, { taxVerificationStatus: "PENDING" });
  await vendor(D, {});
  await vendor(D, {});
  for (const uid of [E, F, H, I, J, K, L, M, N]) await vendor(uid, {});
}

try {
  await clearAll();
  await seed();

  // ============ 1. Gates ============
  const unauth = await bulk(null, { mode: "check", rows: [pageRow(2, A)] });
  const pending = await bulk(P, { mode: "import", rows: [pageRow(2, P)] });
  const gstBlocked = await bulk(G, { mode: "import", rows: [pageRow(2, G)] });
  const dupVendor = await bulk(D, { mode: "import", rows: [pageRow(2, D)] });
  record("1 gates: signed out 401; Pending seller 403; GST not verified 403 GST_LISTING_BLOCKED; two vendor records 403 — and nothing written",
    unauth.status === 401 && pending.status === 403 && gstBlocked.status === 403 && gstBlocked.body.code === "GST_LISTING_BLOCKED" &&
    dupVendor.status === 403 && (await db.collection("products").get()).size === 0,
    `${unauth.status}/${pending.status}/${gstBlocked.status}:${gstBlocked.body.code}/${dupVendor.status}`);

  // ============ 2. Request shape ============
  const shapes = [
    await bulk(A, "not json"),
    await bulk(A, { mode: "publish", rows: [pageRow(2, A)] }),
    await bulk(A, { mode: "import", rows: [] }),
    await bulk(A, { mode: "import", rows: Array.from({ length: MAX_BULK_ROWS + 1 }, (_, i) => pageRow(i + 2, A)) }),
    await bulk(A, { mode: "import", rows: [pageRow(2, A), { ...pageRow(3, A), rowNumber: 2 }] }),
  ];
  record(`2 bad requests -> 400 (invalid JSON, unknown mode, no rows, more than ${MAX_BULK_ROWS} rows, repeated row number); nothing written`,
    shapes.every((s) => s.status === 400) && (await db.collection("products").get()).size === 0, shapes.map((s) => s.status).join(","));

  // ============ 3. Check mode ============
  const good = [pageRow(2, A), pageRow(3, A, {}, 3), pageRow(4, A, { sellingPrice: 499, mrp: 499 })];
  const forged499 = { ...pageRow(5, A), product: { ...pageRow(5, A).product, sellingPrice: 100 } };
  const foreignPhoto = { ...pageRow(6, A), product: withImages(pageRow(6, A).product, [photo(B, "theirs.jpg")]) };
  const forgedField = { ...pageRow(7, A), product: { ...pageRow(7, A).product, approved: true, vendorId: B } };
  const checkRes = await bulk(A, { mode: "check", rows: [...good, forged499, forgedField].map(noPhotos) });
  const statusOf = (res: any) => res.body.results?.map((r: any) => `${r.rowNumber}:${r.status}`).join(",");
  record("3 check mode: valid rows 'ready', a forged ₹100 price and server-owned fields 'error' — and NOTHING is written",
    checkRes.status === 200 && statusOf(checkRes) === "2:ready,3:ready,4:ready,5:error,7:error" &&
    (await db.collection("products").get()).size === 0 && (await db.collection("counters").get()).size === 0, statusOf(checkRes));

  // ============ 4. Import: partial success ============
  const imp = await bulk(A, { mode: "import", rows: [...good, forged499, foreignPhoto, forgedField] });
  const created = await productsOf(A);
  const errOf = (n: number) => (imp.body.results || []).find((r: any) => r.rowNumber === n)?.errors?.join(" ") || "";
  record("4 import: the 3 valid rows are created, the 3 bad rows refused with reasons (₹499 floor, not your photo, fields that can't be set); one bad row never blocks the others",
    imp.status === 200 && statusOf(imp) === "2:created,3:created,4:created,5:error,6:error,7:error" && created.length === 3 &&
    /at least ₹499/.test(errOf(5)) && /ones you uploaded/.test(errOf(6)) && /can't be set: approved, vendorId/.test(errOf(7)) &&
    imp.body.summary?.created === 3 && imp.body.summary?.error === 3, `${statusOf(imp)} | ${errOf(5)} | ${errOf(6)} | ${errOf(7)}`);

  const p2 = created.find((p) => p.sku === "SKU-2");
  const p3 = created.find((p) => p.sku === "SKU-3");
  const numbers = created.map((p) => p.productNumber);
  record("5 a bulk product starts exactly like a form-created one: pending review and hidden, server identity and vendorName, counters 0, derived discount, fresh distinct product numbers",
    created.every((p) => p.approvalStatus === "pending" && p.approved === false && p.active === false && p.featured === false &&
      p.vendorId === A && p.vendorName === `Shop ${A}` && p.sales === 0 && p.rating === 0 && p.reviewCount === 0 &&
      p.views === 0 && p.wishlistCount === 0 && /^PCT\d{6}$/.test(p.productNumber) && p.createdAt) &&
    new Set(numbers).size === 3 && p2.discount === 20 && p3.images.length === 3 && p3.thumbnail === p3.images[0] &&
    p2.id === bulkProductDocId(A, "SKU-2") && imp.body.results[0].productNumber === p2.productNumber,
    JSON.stringify({ numbers, discount: p2?.discount, status: p2?.approvalStatus }));

  // The same fields through the single-product route, for the key-set comparison.
  const single = await call(createProduct, "http://x/api/seller/create-product", { product: { ...pageRow(40, A, { sku: "FORM-1" }).product } }, A);
  const formDoc = (await db.collection("products").doc(single.body.productId).get()).data() || {};
  // productsOf() adds the document id for convenience; it is not a stored field.
  const keys = (o: object) => Object.keys(o).filter((k) => k !== "id" || o === formDoc).sort().join(",");
  record("6 the stored key set of a bulk product equals that of a form-created product with the same fields (no server field missing or extra)",
    single.status === 200 && keys(formDoc) === keys(p2),
    `only form: ${Object.keys(formDoc).filter((k) => !(k in p2)).join(",")} | only bulk: ${Object.keys(p2).filter((k) => !(k in formDoc)).join(",")}`);

  // ============ 7. Duplicates ============
  const again = await bulk(A, { mode: "import", rows: good });
  record("7 re-submitting the same rows (double click / retry / same file again) -> all 'duplicate', no new product, no number burned",
    statusOf(again) === "2:duplicate,3:duplicate,4:duplicate" && (await productsOf(A)).length === 4, statusOf(again));

  const formSku = await bulk(A, { mode: "import", rows: [pageRow(41, A, { sku: "form-1" })] });
  record("8 a SKU already used by a form-created product (case-insensitive) -> 'duplicate'", statusOf(formSku) === "41:duplicate", statusOf(formSku));

  const checkDup = await bulk(A, { mode: "check", rows: [noPhotos(pageRow(2, A)), noPhotos(pageRow(9, A))] });
  record("9 check mode already reports an existing SKU as 'duplicate' (so its photos are never uploaded)", statusOf(checkDup) === "2:duplicate,9:ready", statusOf(checkDup));

  const twice = await bulk(A, { mode: "import", rows: [pageRow(10, A, { sku: "TWIN" }), pageRow(11, A, { sku: "twin" })] });
  record("10 the same SKU twice in one upload -> both rows refused, neither created",
    statusOf(twice) === "10:error,11:error" && !(await productsOf(A)).some((p) => p.sku.toUpperCase() === "TWIN"), statusOf(twice));

  const race = await Promise.all([1, 2, 3].map(() => bulk(A, { mode: "import", rows: [pageRow(12, A, { sku: "RACE-1" })] })));
  const raceDocs = (await productsOf(A)).filter((p) => p.sku === "RACE-1");
  const raceStatuses = race.map((r) => r.body.results?.[0]?.status).sort().join(",");
  record("11 three concurrent imports of the same new SKU -> exactly ONE product (one 'created', the others 'duplicate')",
    raceDocs.length === 1 && raceStatuses === "created,duplicate,duplicate", `${raceStatuses} docs=${raceDocs.length}`);

  const otherSeller = await bulk(B, { mode: "import", rows: [pageRow(2, B)] });
  const bDoc = (await productsOf(B))[0];
  record("12 SKUs are per seller: seller B may use SKU-2 too — a separate product under B, A's untouched",
    statusOf(otherSeller) === "2:created" && bDoc?.vendorId === B && bDoc.id !== p2.id && (await productsOf(A)).length === 5,
    statusOf(otherSeller));

  // ============ 14+. Blank SKUs ============
  const blank = (n: number, uid: string, over: Record<string, unknown> = {}) => pageRow(n, uid, { sku: "", ...over });
  const seq = async () => Number((await db.collection("counters").doc("product").get()).get("seq") || 0);
  const rowOf = (res: any, n: number) => (res.body.results || []).find((r: any) => r.rowNumber === n) || {};
  const GENERATED = /^FAS-LUM-P(\d{6})$/;

  const before14 = [await seq(), (await productsOf(E)).length];
  const blankCheck = await bulk(E, { mode: "check", rows: [2, 3, 4].map((n) => noPhotos(blank(n, E))) });
  record("14 check mode with blank SKUs: all 'ready', SKU still blank; no product, no product number used",
    statusOf(blankCheck) === "2:ready,3:ready,4:ready" && blankCheck.body.results.every((r: any) => r.sku === "") &&
    (await seq()) === before14[0] && (await productsOf(E)).length === before14[1], statusOf(blankCheck));

  const firstRows = [blank(2, E), blank(3, E), blank(4, E), pageRow(5, E, { sku: "OWN-5" })];
  const firstImp = await bulk(E, { mode: "import", rows: firstRows });
  const eDocs = await productsOf(E);
  const autoDocs = eDocs.filter((p) => p.sku !== "OWN-5");
  record("15 blank rows do NOT collapse: 3 different blank rows + 1 with a SKU -> 4 products; each generated SKU is FAS-LUM-P + that product's own number, as reported",
    statusOf(firstImp) === "2:created,3:created,4:created,5:created" && eDocs.length === 4 && autoDocs.length === 3 &&
    new Set(eDocs.map((p) => p.sku)).size === 4 &&
    autoDocs.every((p) => GENERATED.exec(p.sku)?.[1] === p.productNumber.slice(3) && p.id === autoSkuProductDocId(E, productFingerprint(p)) &&
      firstImp.body.results.some((r: any) => r.productId === p.id && r.sku === p.sku && r.productNumber === p.productNumber)) &&
    rowOf(firstImp, 5).sku === "OWN-5" && rowOf(firstImp, 5).productId === bulkProductDocId(E, "OWN-5"),
    JSON.stringify(eDocs.map((p) => [p.sku, p.productNumber])));
  record("16 a generated-SKU product stores the same key set as a form-created one",
    autoDocs.length > 0 && keys(formDoc) === keys(autoDocs[0]), Object.keys(autoDocs[0] || {}).filter((k) => !(k in formDoc)).join(","));

  const secondImp = await bulk(E, { mode: "import", rows: [blank(2, E, { title: "Second File One" }), blank(3, E, { title: "Second File Two" })] });
  record("17 a later upload of other blank rows (same row numbers) creates them too",
    statusOf(secondImp) === "2:created,3:created" && (await productsOf(E)).length === 6, statusOf(secondImp));

  const seqBefore = await seq();
  const retry = await bulk(E, { mode: "import", rows: firstRows });
  const same = (n: number) => ["productId", "sku", "productNumber"].every((k) => rowOf(retry, n)[k] && rowOf(retry, n)[k] === rowOf(firstImp, n)[k]);
  record("18 retry -> all 'duplicate' with the existing product id, SKU and number (blank and own SKU); no product, no number used; blank rows explain the match",
    statusOf(retry) === "2:duplicate,3:duplicate,4:duplicate,5:duplicate" && [2, 3, 4, 5].every(same) &&
    /name, brand, model and category/.test(rowOf(retry, 2).message) && !/name, brand/.test(rowOf(retry, 5).message) &&
    (await productsOf(E)).length === 6 && (await seq()) === seqBefore, JSON.stringify(rowOf(retry, 2)));

  const changed = [
    blank(40, E, { title: "  bulk   PRODUCT 2 ", brand: "ＬＵＭＯ", sellingPrice: 599, mrp: 1500, stock: 1, description: "New words." }),
    blank(41, E, { title: "Bulk Product 3" }),
  ];
  const changedCheck = await bulk(E, { mode: "check", rows: changed.map(noPhotos) });
  const changedImp = await bulk(E, { mode: "import", rows: changed });
  record("19 moved rows, new price/stock/description/photos, and other case/spacing/Unicode form are still the same products (check and import)",
    [changedCheck, changedImp].every((r) => statusOf(r) === "40:duplicate,41:duplicate") &&
    rowOf(changedImp, 40).productId === rowOf(firstImp, 2).productId && (await productsOf(E)).length === 6 && (await seq()) === seqBefore,
    statusOf(changedImp));

  await db.collection("products").doc(rowOf(firstImp, 3).productId).update({ title: "Renamed By Seller", sku: "FAS-LUM-777777" });
  await db.collection("products").doc(rowOf(firstImp, 5).productId).update({ sku: "FAS-LUM-888888" });
  const editedRows = [blank(3, E), pageRow(5, E, { sku: "OWN-5" })];
  const editedCheck = await bulk(E, { mode: "check", rows: editedRows.map(noPhotos) });
  const editedImp = await bulk(E, { mode: "import", rows: editedRows });
  record("20 after the product's title or SKU was edited, the original rows are still 'duplicate' — in check mode too — with the CURRENT SKU",
    [editedCheck, editedImp].every((r) => statusOf(r) === "3:duplicate,5:duplicate" && rowOf(r, 3).sku === "FAS-LUM-777777" && rowOf(r, 5).sku === "FAS-LUM-888888") &&
    (await productsOf(E)).length === 6, `${statusOf(editedCheck)} / ${statusOf(editedImp)}`);

  // ---- seller F: existing form product, matching rows, other seller ----
  const form = await call(createProduct, "http://x/api/seller/create-product", { product: pageRow(60, F, { sku: "FORM-60" }).product }, F);
  const formRows = [blank(60, F), pageRow(61, F, { sku: "OWN-61", title: "Bulk Product 60" })];
  const formCheck = await bulk(F, { mode: "check", rows: formRows.map(noPhotos) });
  const formImp = await bulk(F, { mode: "import", rows: formRows });
  record("21 a blank row matching a form-created product is skipped with that product's id, SKU and number — not reported as 'matches another row'; a matching row with its own new SKU is a different product",
    form.status === 200 && statusOf(formCheck) === "60:duplicate,61:ready" && statusOf(formImp) === "60:duplicate,61:created" &&
    [formCheck, formImp].every((r) => rowOf(r, 60).productId === form.body.productId && rowOf(r, 60).sku === "FORM-60" && rowOf(r, 60).productNumber === form.body.productNumber),
    `${statusOf(formCheck)} / ${statusOf(formImp)}`);

  const fCount = (await productsOf(F)).length;
  const twins = [blank(70, F, { title: "Twin" }), blank(71, F, { title: " TWIN " }), blank(72, F, { title: "Single" })];
  const twinCheck = await bulk(F, { mode: "check", rows: twins.map(noPhotos) });
  const twinImp = await bulk(F, { mode: "import", rows: twins });
  const mixed = await bulk(F, { mode: "import", rows: [pageRow(73, F, { sku: "PAIR-1", title: "Pair A" }), blank(74, F, { title: "Pair A" }), blank(75, F, { title: "Pair B" }), pageRow(76, F, { sku: "PAIR-2", title: "Pair B" })] });
  const badTwin = { ...pageRow(78, F, { title: "Pair C" }), product: { ...pageRow(78, F, { title: "Pair C" }).product, sellingPrice: 100 } };
  const invalidOther = await bulk(F, { mode: "import", rows: [blank(77, F, { title: "Pair C" }), badTwin] });
  record("22 matching rows in one upload: blank/blank both refused, blank/SKU only the blank one (either order, also when the other row is invalid); other rows still created",
    statusOf(twinCheck) === "70:error,71:error,72:ready" && statusOf(twinImp) === "70:error,71:error,72:created" &&
    /as row 71/.test(rowOf(twinImp, 70).errors?.join()) && statusOf(mixed) === "73:created,74:error,75:error,76:created" &&
    statusOf(invalidOther) === "77:error,78:error" && /as row 78/.test(rowOf(invalidOther, 77).errors?.join()) &&
    (await productsOf(F)).length === fCount + 3, `${statusOf(twinImp)} / ${statusOf(mixed)} / ${statusOf(invalidOther)}`);

  const otherF = await bulk(F, { mode: "import", rows: [blank(2, F)] });
  const fDoc = (await productsOf(F)).find((p) => p.id === rowOf(otherF, 2).productId);
  record("23 another seller can list the same product without a SKU: their own product and SKU",
    statusOf(otherF) === "2:created" && fDoc?.vendorId === F && rowOf(otherF, 2).productId !== rowOf(firstImp, 2).productId &&
    rowOf(otherF, 2).sku !== rowOf(firstImp, 2).sku, statusOf(otherF));

  // ---- seller H: race ----
  const seqRace = await seq();
  const blankRace = await Promise.all([1, 2, 3].map(() => bulk(H, { mode: "import", rows: [blank(2, H)] })));
  const hDocs = await productsOf(H);
  const blankRaceStatuses = blankRace.map((r) => r.body.results?.[0]?.status).sort().join(",");
  record("24 three concurrent imports of one blank row -> ONE product, one number used; every response names it (id, SKU, number)",
    hDocs.length === 1 && blankRaceStatuses === "created,duplicate,duplicate" && (await seq()) === seqRace + 1 &&
    blankRace.every((r) => { const x = r.body.results[0]; return x.productId === hDocs[0].id && x.sku === hDocs[0].sku && x.productNumber === hDocs[0].productNumber; }),
    `${blankRaceStatuses} docs=${hDocs.length}`);

  // ---- seller I: generated-SKU collisions, partial success ----
  const nextSku = async (ahead: number) => `FAS-LUM-P${String((await seq()) + ahead).padStart(6, "0")}`;
  // The existing product itself uses one number, so the next blank row gets +2.
  const takenSku = await nextSku(2);
  await call(createProduct, "http://x/api/seller/create-product", { product: pageRow(80, I, { sku: takenSku.toLowerCase() }).product }, I);
  const collide = await bulk(I, { mode: "import", rows: [blank(81, I)] });
  const laterSku = await nextSku(1);
  const collideInFile = await bulk(I, { mode: "import", rows: [blank(82, I), pageRow(83, I, { sku: laterSku })] });
  record("25 a generated SKU never equals one the seller uses: an existing one (any case) or one typed LATER in the same file -> suffix, and the typed SKU is kept",
    statusOf(collide) === "81:created" && rowOf(collide, 81).sku === `${takenSku}-2` &&
    statusOf(collideInFile) === "82:created,83:created" && rowOf(collideInFile, 82).sku === `${laterSku}-2` && rowOf(collideInFile, 83).sku === laterSku,
    JSON.stringify([takenSku, rowOf(collide, 81).sku, laterSku, rowOf(collideInFile, 82).sku]));

  const badPrice = { ...blank(91, I), product: { ...blank(91, I).product, sellingPrice: 100 } };
  const badSku = { ...blank(92, I), product: { ...blank(92, I).product, sku: "BAD SKU!" } };
  const partial = await bulk(I, { mode: "import", rows: [blank(90, I, { brand: "श्री" }), badPrice, badSku, blank(93, I, { brand: "H&M" })] });
  record("26 partial success with blank SKUs: invalid rows refused, the others created; brands without A-Z0-9 characters use GEN",
    statusOf(partial) === "90:created,91:error,92:error,93:created" && /^FAS-GEN-P\d{6}$/.test(rowOf(partial, 90).sku) && /^FAS-HM-P\d{6}$/.test(rowOf(partial, 93).sku),
    `${statusOf(partial)} ${rowOf(partial, 90).sku} ${rowOf(partial, 93).sku}`);

  // ---- which existing product a skipped row reports ----
  // P1 is the product the row created (its deterministic id). P2 is another
  // product; its id sorts before "bp_", so it is read first and P1 can only be
  // preferred by the rule, not by query order.
  async function lookupScenario(uid: string, row: ReturnType<typeof pageRow>, edited: Record<string, unknown>, unrelated: Record<string, unknown>) {
    const first = await bulk(uid, { mode: "import", rows: [row] });
    const p1 = db.collection("products").doc(rowOf(first, row.rowNumber).productId);
    const original = (await p1.get()).data()!;
    const p2 = db.collection("products").doc(`a_other_${uid}`);
    await p2.set({ ...original, productNumber: `PCT9${uid.length}0001`, sku: row.product.sku || "OTHER-SKU" });
    const start = [await seq(), (await productsOf(uid)).length];
    // Check and import must both skip the row and report exactly this product.
    const reports = async (want: typeof p1) => {
      const data = (await want.get()).data()!;
      const res = [await bulk(uid, { mode: "check", rows: [noPhotos(row)] }), await bulk(uid, { mode: "import", rows: [row] })];
      return res.every((r) => {
        const x = rowOf(r, row.rowNumber);
        return x.status === "duplicate" && x.productId === want.id && x.sku === data.sku && x.productNumber === data.productNumber &&
          Object.keys(x).sort().join() === "message,productId,productNumber,rowNumber,sku,status";
      });
    };
    const bothMatch = await reports(p1);
    await p1.update(edited);
    const onlyOtherMatches = await reports(p2);
    await p2.update(unrelated);
    const noneMatches = await reports(p1);
    const unchanged = (await seq()) === start[0] && (await productsOf(uid)).length === start[1];
    return { ok: statusOf(first) === `${row.rowNumber}:created` && bothMatch && onlyOtherMatches && noneMatches && unchanged,
      detail: JSON.stringify({ bothMatch, onlyOtherMatches, noneMatches, unchanged }) };
  }
  const bySku = await lookupScenario(J, pageRow(2, J, { sku: "LOOK-1" }), { sku: "EDITED-1" }, { sku: "UNRELATED-1" });
  record("27 own SKU, existing product reported: the row's own product while its SKU still matches; else the product that has the SKU now; else its own edited product — check and import, nothing created, no number used",
    bySku.ok, bySku.detail);
  const byDetails = await lookupScenario(K, blank(2, K), { title: "Edited Title" }, { title: "Unrelated Title" });
  record("28 blank SKU, existing product reported: the row's own product while its four details still match; else the product that matches now; else its own edited product — check and import, nothing created, no number used",
    byDetails.ok, byDetails.detail);

  // ---- seller L: Category path and Category Code rows ----
  const western = "Fashion > Women > Clothing > Western Wear > Jackets";
  const winter = "Fashion > Women > Clothing > Winter Wear > Jackets";
  const roundNeck = "Fashion > Men > Clothing > Top Wear > T-Shirts > Round Neck";
  // Row 2: path first, then code. Row 3: code first, then path. Row 4: own SKU. Row 5: Jackets, one path then the other.
  const pathFirst = [pathRow(2, L, roundNeck), blank(3, L), pathRow(4, L, roundNeck, { sku: "PATH-4" }), pathRow(5, L, winter)];
  const codeNext = [blank(2, L), pathRow(3, L, roundNeck), pageRow(4, L, { sku: "PATH-4" }), pathRow(5, L, western)];
  const pathImp = await bulk(L, { mode: "import", rows: pathFirst });
  const lDocs = await productsOf(L);
  const lDoc = (n: number) => lDocs.find((p) => p.id === rowOf(pathImp, n).productId);
  const cats = (n: number) => [lDoc(n)?.categoryId, lDoc(n)?.subCategoryId, lDoc(n)?.leafCategoryId].join();
  record("29 Category path rows are created with the right stored category, the same document ids and generated SKUs as code rows, and no new stored field",
    statusOf(pathImp) === "2:created,3:created,4:created,5:created" &&
    [2, 3, 4].every((n) => cats(n) === "FASHION,FASHION_MEN,MEN_TSHIRT_ROUND_NECK") && cats(5) === "FASHION,FASHION_WOMEN,WOMEN_JACKETS" &&
    lDoc(2).id === autoSkuProductDocId(L, productFingerprint(blank(2, L).product)) && lDoc(4).id === bulkProductDocId(L, "PATH-4") &&
    [2, 3, 5].every((n) => GENERATED.test(lDoc(n).sku)) && lDocs.every((p) => keys(p) === keys(formDoc)), cats(5));

  const lSeq = await seq();
  const pathAgain = [await bulk(L, { mode: "check", rows: codeNext.map(noPhotos) }), await bulk(L, { mode: "import", rows: codeNext })];
  record("30 the same products uploaded again with code and path swapped (and the other Jackets path) -> all 'duplicate' of the originals, in check and import; nothing created, no number used",
    pathAgain.every((r) => statusOf(r) === "2:duplicate,3:duplicate,4:duplicate,5:duplicate" &&
      [2, 3, 4, 5].every((n) => ["productId", "sku", "productNumber"].every((k) => rowOf(r, n)[k] && rowOf(r, n)[k] === rowOf(pathImp, n)[k]))) &&
    (await productsOf(L)).length === 4 && (await seq()) === lSeq, pathAgain.map(statusOf).join(" / "));

  // ---- sellers M and N: variants and specifications ----
  const sizes = [["S", 10], ["M", 15], ["L", 8], ["XL", 5], ["XXL", 3], ["3XL", 2]] as const;
  const kurtis = "Fashion > Women > Clothing > Ethnic Wear > Kurtis";
  /** A product with the brief's six sizes, read from its two sheets as the page does. */
  const variantProduct = (n: number, uid: string, over: Record<string, unknown> = {}) => {
    const cells: Record<string, unknown> = { productRef: "P1", sku: "", title: `Variant Product ${n}`, description: "Made for the bulk test.", brand: "Lumo",
      categoryPath: kurtis, specifications: "Material: Cotton; Fit: Regular", mrp: 999, sellingPrice: 799, gstRate: 12, imageFiles: "a.jpg", ...over };
    const file = draftsFromSheets([BULK_COLUMNS.map((c) => c.header), BULK_COLUMNS.map((c) => cells[c.key] ?? "")],
      [["Product Ref", "Colour", "Size", "Stock", "Price"], ...sizes.map(([size, stock]) => ["P1", "Black", size, stock, ""])]);
    if (!file.ok || file.drafts[0].errors.length) throw new Error(`test file invalid: ${file.ok ? file.drafts[0].errors.join("; ") : file.error}`);
    return { rowNumber: n, product: withImages(file.drafts[0].product, [photo(uid, `r${n}-0.jpg`)]) };
  };
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  const mRows = [variantProduct(2, M), variantProduct(3, M, { sku: "VAR-3" }), pageRow(4, M, { sku: "PLAIN-4" })];
  const mCheck = await bulk(M, { mode: "check", rows: mRows.map(noPhotos) });
  const mBefore = (await productsOf(M)).length;
  const mImp = await bulk(M, { mode: "import", rows: mRows });
  const mDocs = await productsOf(M);
  const mDoc = (n: number) => mDocs.find((p) => p.id === rowOf(mImp, n).productId);
  const allIds = [2, 3].flatMap((n) => (mDoc(n)?.variants || []).map((v: any) => v.id));
  record("31 variants and specifications: check writes nothing; import stores the six listed sizes with new server ids, stock 43 and field ids; a simple product beside them keeps variants [], specifications {} and its own stock",
    statusOf(mCheck) === "2:ready,3:ready,4:ready" && mBefore === 0 && statusOf(mImp) === "2:created,3:created,4:created" &&
    [2, 3].every((n) => mDoc(n).stock === 43 && JSON.stringify(mDoc(n).specifications) === '{"material":"Cotton","fitType":"Regular"}' &&
      mDoc(n).variants.map((v: any) => `${v.attributes.Color}/${v.attributes.Size}/${v.stock}/${v.price}`).join() === sizes.map(([s, q]) => `Black/${s}/${q}/0`).join() &&
      mDoc(n).approvalStatus === "pending" && mDoc(n).active === false && mDoc(n).vendorId === M) &&
    allIds.length === 12 && new Set(allIds).size === 12 && allIds.every((id) => UUID.test(id)) &&
    JSON.stringify([mDoc(4).variants, mDoc(4).specifications, mDoc(4).stock]) === "[[],{},10]", `${statusOf(mCheck)} / ${statusOf(mImp)}`);

  const formVariants = sizes.map(([Size, stock]) => ({ id: crypto.randomUUID(), attributes: { Color: "Black", Size }, stock, price: 0 }));
  const formRes = await call(createProduct, "http://x/api/seller/create-product", { product: { ...mRows[0].product, sku: "FORM-VAR", title: "Form variants", variants: formVariants } }, M);
  const formVar = (await db.collection("products").doc(formRes.body.productId).get()).data() as any;
  const variantShape = (p: any) => JSON.stringify(p.variants.map((v: any) => [Object.keys(v).sort(), v.attributes, v.stock, v.price]));
  record("32 the stored product has the same keys, variants (apart from ids), specifications and stock as one created with the form's route",
    formRes.status === 200 && Object.keys(formVar).sort().join() === keys(mDoc(2)) && variantShape(formVar) === variantShape(mDoc(2)) &&
    JSON.stringify(formVar.specifications) === JSON.stringify(mDoc(2).specifications) && formVar.stock === mDoc(2).stock, String(formRes.status));

  const plan = planVariantDecrements(mDoc(2).variants, new Map([[mDoc(2).variants[0].id, 4]]));
  const tooMany = planVariantDecrements(mDoc(2).variants, new Map([[mDoc(2).variants[5].id, 3]]));
  const exported = await call(bulkEdit, "http://x/api/seller/bulk-edit-products", { mode: "export" }, M);
  const exportedRow = (exported.body.rows || []).find((r: any) => r.productId === mDoc(2).id);
  const stockEdit = await call(bulkEdit, "http://x/api/seller/bulk-edit-products",
    { mode: "check", rows: [{ rowNumber: 2, productId: mDoc(2).id, version: exportedRow?.version, values: { stock: 5 } }] }, M);
  record("33 shared order-stock code can use the stored variants: stock comes off the chosen size (the total becomes 39), and 3 of a size with 2 left is refused; Bulk Edit won't change this product's stock",
    hasStockBearingVariants(mDoc(2).variants) && plan.allSatisfied && plan.newVariants[0].stock === 6 && sumVariantStock(plan.newVariants) === 39 && !tooMany.allSatisfied &&
    /This product has variants/.test(JSON.stringify(stockEdit.body)), JSON.stringify(stockEdit.body).slice(0, 200));

  // ---- forged requests, in check and import mode ----
  const base31 = variantProduct(20, M).product as any;
  const forge = (n: number, over: Record<string, unknown>) => ({ rowNumber: n, product: { ...base31, title: `Forged ${n}`, slug: `forged-${n}`, ...over } });
  const first = base31.variants[0];
  const forgedRows = [
    forge(20, { variants: base31.variants.map((v: any, i: number) => ({ ...v, id: `mine-${i}` })) }),
    forge(21, { stock: 9999 }),
    forge(22, { variants: [{ ...first, price: 1 }], stock: first.stock }),
    forge(23, { variants: [{ ...first, stock: -5 }], stock: -5 }),
    forge(24, { variants: [first, first], stock: first.stock * 2 }),
    forge(25, { variants: [{ ...first, attributes: { RAM: "8 GB" } }], stock: first.stock }),
    forge(26, { specifications: { material: "Gold" } }),
    forge(27, { specifications: { vendorId: "x" } }),
    forge(28, { vendorId: A }),
    forge(29, {}),
  ];
  const docsBefore = (await productsOf(M)).length;
  const forgedCheck = await bulk(M, { mode: "check", rows: forgedRows.map(noPhotos) });
  const forgedImp = await bulk(M, { mode: "import", rows: forgedRows });
  const want = [20, 21, 22, 23, 24, 25, 26, 27, 28].map((n) => `${n}:error`).join(",");
  record("34 forged variants and specifications (ids, stock, price, negative, repeated, other options, unknown choice or field) and another seller's id are refused in check and import; only the valid row is created",
    statusOf(forgedCheck) === `${want},29:ready` && statusOf(forgedImp) === `${want},29:created` && (await productsOf(M)).length === docsBefore + 1,
    `${statusOf(forgedCheck)} / ${statusOf(forgedImp)}`);

  // ---- retries, changed variants, races ----
  const idsBefore = JSON.stringify(mDoc(2).variants);
  const mSeq = await seq();
  const mCount = (await productsOf(M)).length;
  const changedVariants = mRows.slice(0, 2).map((r) => ({ ...r, product: { ...r.product, variants: [{ ...first, stock: 99 }], stock: 99, specifications: {} } }));
  const retries = [await bulk(M, { mode: "import", rows: mRows }), await bulk(M, { mode: "import", rows: changedVariants })];
  record("35 uploading again, even with other variants, stock or specifications -> 'duplicate'; the product, its variant ids and stock stay as they were, and no number is used",
    statusOf(retries[0]) === "2:duplicate,3:duplicate,4:duplicate" && statusOf(retries[1]) === "2:duplicate,3:duplicate" && (await seq()) === mSeq &&
    (await productsOf(M)).length === mCount && JSON.stringify((await productsOf(M)).find((p) => p.id === mDoc(2).id).variants) === idsBefore, retries.map(statusOf).join(" / "));

  const nRace = await Promise.all([1, 2, 3].map(() => bulk(N, { mode: "import", rows: [variantProduct(2, N)] })));
  const nDocs = await productsOf(N);
  record("36 three concurrent imports of one product with variants -> ONE product with exactly six variants",
    nRace.map((r) => r.body.results?.[0]?.status).sort().join() === "created,duplicate,duplicate" && nDocs.length === 1 &&
    nDocs[0].variants.length === 6 && new Set(nDocs[0].variants.map((v: any) => v.id)).size === 6 && nDocs[0].stock === 43, `docs=${nDocs.length}`);

  // ============ 13. Rate limit ============
  await db.collection("rateLimits").doc(`bulk-create-products_${A}`).set({ windowStart: Date.now(), count: 20 });
  const limited = await bulk(A, { mode: "check", rows: [noPhotos(pageRow(50, A))] });
  record("13 rate limit: 20 uploads per seller per 10 minutes -> 429", limited.status === 429, String(limited.status));
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
