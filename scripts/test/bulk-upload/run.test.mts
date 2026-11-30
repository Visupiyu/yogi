/*
 * Plain-Node test (no emulator) — Bulk Product Upload rules and template
 * (lib/products/bulkUpload.ts, lib/products/bulkTemplate.ts).
 *
 * Proves: the template round-trips (header-only Products sheet, so no example
 * product can be imported; every listed category code resolves); sheet rows
 * are read with the spreadsheet's own row numbers; every row rule — required
 * columns, the ₹499 / MRP pricing policy, GST slab, whole-unit stock, return
 * days, category, SKU, photos — is enforced; duplicate SKUs in one file are
 * flagged; a blank SKU is allowed (but not a missing SKU column), matched by
 * title + brand + model + leaf category, and given a generated SKU; and the
 * server's re-check accepts only the bulk product shape with
 * photos from this seller's own Storage folder, rebuilding the product itself.
 *
 * Run: npx tsx scripts/test/bulk-upload/run.test.mts
 */
import * as XLSX from "xlsx";
import {
  BULK_COLUMNS, BULK_PRODUCT_KEYS, CATEGORIES_SHEET, INSTRUCTIONS_SHEET, MAX_BULK_ROWS, TEMPLATE_SHEET,
  blankSkuMatches, categoryOptions, checkSubmittedBulkProduct, draftFromRow, duplicateMessage, importSummaryMessage,
  isOwnProductImageUrl, markDuplicateSkus, productFingerprint, resolveCategoryCode, rowsFromSheet, withImages, type RawBulkRow,
} from "../../../lib/products/bulkUpload.ts";
import { buildTemplateWorkbook, readProductsMatrix } from "../../../lib/products/bulkTemplate.ts";
import { autoSkuProductDocId, bulkProductDocId, generateBulkSku } from "../../../lib/products/bulkUploadServer.ts";
import { SELLER_PRODUCT_FIELDS } from "../../../lib/products/sellerProductFields.ts";

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  ok ? pass++ : fail++;
}

const HEADERS = BULK_COLUMNS.map((c) => c.header);
const base = {
  sku: "LAMP-001", title: "Brass Table Lamp", shortTitle: "", description: "A brass lamp.", brand: "Lumo", model: "",
  categoryCode: "MEN_TSHIRT_ROUND_NECK", mrp: 999, sellingPrice: 799, stock: 10, gstRate: 12, hsn: "", returnDays: "",
  warranty: "", weight: "", imageFiles: "lamp1.jpg, lamp2.jpg",
};
const row = (over: Record<string, unknown> = {}, rowNumber = 2): RawBulkRow => ({ rowNumber, cells: { ...base, ...over } as never });
const errorsOf = (over: Record<string, unknown>) => draftFromRow(row(over)).errors;
const has = (errs: string[], re: RegExp) => errs.some((e) => re.test(e));

// ---- template ----
{
  const wb = buildTemplateWorkbook();
  const buf = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const matrix = readProductsMatrix(buf);
  check("T1 template has Products, Instructions and Categories sheets",
    [TEMPLATE_SHEET, INSTRUCTIONS_SHEET, CATEGORIES_SHEET].every((s) => wb.SheetNames.includes(s)));
  check("T2 Products sheet is the header row ONLY (no example product to import by accident)",
    matrix.length === 1 && JSON.stringify(matrix[0]) === JSON.stringify(HEADERS));
  const parsed = rowsFromSheet(matrix);
  check("T3 an untouched template is refused with a clear 'no products' message", !parsed.ok && /No products found/.test((parsed as any).error));
  const cats = XLSX.utils.sheet_to_json<string[]>(wb.Sheets[CATEGORIES_SHEET], { header: 1 }).slice(1);
  check("T4 every Categories-sheet code resolves to a real path (and the list is the full catalog)",
    cats.length === categoryOptions().length && cats.length > 300 && cats.every((c) => !!resolveCategoryCode(String(c[0]))), String(cats.length));
  const instr = JSON.stringify(XLSX.utils.sheet_to_json(wb.Sheets[INSTRUCTIONS_SHEET], { header: 1 }));
  check("T5 Instructions state the ₹499 minimum and when importing the same rows again is safe",
    instr.includes("₹499") && /import the same unchanged rows again: while a product added from a row is still in your products/.test(instr));
  check("T7 Instructions explain the matching limits and never promise that a re-upload can't create duplicates",
    /matched a product added another way \(for example with Add Product/.test(instr) && /uploading the same row again can add a second product/.test(instr) &&
    /Changing the brand or category with Edit can also change the SKU/.test(instr) && /remove rows for products you already have/.test(instr) &&
    !/never creates? duplicates|never add(s|ed)? (it |them )?(again|twice)/i.test(instr));
  const instrRows = XLSX.utils.sheet_to_json<string[]>(wb.Sheets[INSTRUCTIONS_SHEET], { header: 1 });
  const skuRow = instrRows.find((r) => /^SKU/.test(String(r[0])));
  check("T6 the template keeps a 'SKU (optional)' column; Instructions mark it not required, explain blank cells and their matching, and never say each product needs a SKU",
    matrix[0].includes("SKU (optional)") && skuRow?.[1] === "No" && /leave its cells blank/.test(instr) && /FAS-LUM-P000123/.test(instr) &&
    /Product Name, Brand, Model and Category Code/.test(instr) && !/needs its own SKU/.test(instr), JSON.stringify(skuRow));
}

// ---- reading a filled sheet ----
{
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
    HEADERS,
    BULK_COLUMNS.map((c) => (base as any)[c.key]),
    [],
    BULK_COLUMNS.map((c) => ({ ...base, sku: "LAMP-002", mrp: "1,299", sellingPrice: "₹999", gstRate: "18%" } as any)[c.key]),
  ]), TEMPLATE_SHEET);
  const matrix = readProductsMatrix(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
  const parsed = rowsFromSheet(matrix);
  const drafts = parsed.ok ? parsed.rows.map(draftFromRow) : [];
  check("S1 rows keep the spreadsheet's own row numbers (a blank row is skipped, not renumbered)",
    parsed.ok && parsed.rows.map((r) => r.rowNumber).join() === "2,4", parsed.ok ? parsed.rows.map((r) => r.rowNumber).join() : (parsed as any).error);
  check("S2 text numbers like '1,299', '₹999', '18%' are read exactly; both rows valid",
    drafts.length === 2 && drafts.every((d) => d.errors.length === 0) && drafts[1].product.mrp === 1299 &&
    drafts[1].product.sellingPrice === 999 && drafts[1].product.gstRate === 18, JSON.stringify(drafts.map((d) => d.errors)));
  const csv = readProductsMatrix(new TextEncoder().encode(`${HEADERS.join(",")}\nCSV-1,Steel Bottle,,Bottle,Brand,,MEN_TSHIRT_ROUND_NECK,999,599,5,18,,,,,b.jpg\n`).buffer as ArrayBuffer);
  const csvParsed = rowsFromSheet(csv);
  check("S3 a .csv with the template headers is read too", csvParsed.ok && draftFromRow(csvParsed.rows[0]).errors.length === 0);
  const noPrice = rowsFromSheet([HEADERS.filter((h) => !h.startsWith("Selling Price")), ["x"]]);
  check("S4 a missing required column is refused by name", !noPrice.ok && /Selling Price/.test((noPrice as any).error));
  const tooMany = rowsFromSheet([HEADERS, ...Array.from({ length: MAX_BULK_ROWS + 1 }, (_, i) => [`S${i}`])]);
  check(`S5 more than ${MAX_BULK_ROWS} products in one file is refused`, !tooMany.ok && /at most 50/.test((tooMany as any).error));
  const lowerHeaders = rowsFromSheet([HEADERS.map((h) => h.toLowerCase().replace(" *", "")), BULK_COLUMNS.map((c) => (base as any)[c.key])]);
  const line = BULK_COLUMNS.map((c) => (base as any)[c.key]);
  const withSkuHeader = (h: string) => rowsFromSheet([HEADERS.map((x) => (x === "SKU (optional)" ? h : x)), line]);
  check("S7 old ('SKU *'), plain ('SKU') and new SKU headers are all read as the SKU",
    ["SKU *", "SKU", "SKU (optional)"].every((h) => { const r = withSkuHeader(h); return r.ok && r.rows[0].cells.sku === "LAMP-001"; }));
  const renamed = withSkuHeader("Seller SKU");
  const removed = rowsFromSheet([HEADERS.filter((h) => h !== "SKU (optional)"), line.slice(1)]);
  check("S8 a renamed or removed SKU column is refused (the seller's SKUs are never silently replaced)",
    [renamed, removed].every((r) => !r.ok && /missing required columns: SKU\./.test((r as any).error) && /Keep the SKU column/.test((r as any).error)),
    (renamed as any).error);
  check("S6 headers match case-insensitively and without the * marker", lowerHeaders.ok);
}

// ---- row rules ----
{
  const ok = draftFromRow(row());
  check("R1 a complete row is valid and becomes the form's simple-product shape",
    ok.errors.length === 0 && ok.product.categoryId === "FASHION" && ok.product.subCategoryId === "FASHION_MEN" &&
    ok.product.leafCategoryId === "MEN_TSHIRT_ROUND_NECK" && ok.product.slug === "brass-table-lamp" && ok.product.returnDays === 7 &&
    Array.isArray(ok.product.variants) && (ok.product.variants as unknown[]).length === 0 && ok.product.currency === "INR",
    JSON.stringify(ok.errors));
  check("R2 every product key is a seller product field (lib/products/sellerProductFields)",
    BULK_PRODUCT_KEYS.every((k) => (SELLER_PRODUCT_FIELDS as readonly string[]).includes(k)));
  check("R3 ₹499 minimum: 498 refused, exactly 499 accepted", has(errorsOf({ sellingPrice: 498 }), /at least ₹499/) && errorsOf({ sellingPrice: 499, mrp: 499 }).length === 0);
  check("R4 selling price above MRP refused; MRP missing refused", has(errorsOf({ sellingPrice: 1200 }), /more than the MRP/) && has(errorsOf({ mrp: "" }), /MRP is required/));
  check("R5 GST rate must be a slab (7 refused)", has(errorsOf({ gstRate: 7 }), /GST rate must be one of/));
  check("R6 stock must be a whole number of 0 or more (2.5 and -1 refused, 0 accepted)",
    has(errorsOf({ stock: 2.5 }), /Stock must be a whole number/) && has(errorsOf({ stock: -1 }), /Stock must be a whole number/) && errorsOf({ stock: 0 }).length === 0);
  check("R7 return days 1–30 (45 refused, blank = 7)", has(errorsOf({ returnDays: 45 }), /Return days must be/) && draftFromRow(row({ returnDays: "" })).product.returnDays === 7);
  check("R8 non-numeric price refused, never coerced", has(errorsOf({ sellingPrice: "eight hundred" }), /Selling Price must be a number/));
  check("R9 unknown category refused; a lower-case code is accepted",
    has(errorsOf({ categoryCode: "NOT_A_CATEGORY" }), /not a YOMICO category/) && errorsOf({ categoryCode: "men_tshirt_round_neck" }).length === 0);
  check("R10 required text: name, description, brand", ["title", "description", "brand"].every((k) => errorsOf({ [k]: "" }).length > 0));
  check("R11 SKU characters and HSN digits are checked", has(errorsOf({ sku: "LAMP 001!" }), /SKU may only use/) && has(errorsOf({ hsn: "61A9" }), /HSN Code must be/) && errorsOf({ hsn: 61091000 }).length === 0);
  check("R12 photos: none refused, 6 refused, repeated names counted once",
    has(errorsOf({ imageFiles: "" }), /Image Files is required/) && has(errorsOf({ imageFiles: "a,b,c,d,e,f" }), /At most 5 photos/) &&
    draftFromRow(row({ imageFiles: "a.jpg, A.JPG; b.jpg" })).imageNames.join() === "a.jpg,b.jpg");
  const dups = markDuplicateSkus([draftFromRow(row({}, 2)), draftFromRow(row({ sku: "lamp-001" }, 3)), draftFromRow(row({ sku: "OTHER" }, 4))]);
  check("R13 the same SKU twice in one file (case-insensitive) flags BOTH rows; others untouched",
    has(dups[0].errors, /also used in row 3/) && has(dups[1].errors, /also used in row 2/) && dups[2].errors.length === 0);
  check("R14 a blank, missing or whitespace-only SKU is valid and stays \"\" (the browser never makes one up)",
    ["", undefined, "   ", "\u00a0"].every((sku) => { const d = draftFromRow(row({ sku })); return d.errors.length === 0 && d.sku === "" && d.product.sku === ""; }));
  const blanks = markDuplicateSkus([draftFromRow(row({ sku: "" }, 2)), draftFromRow(row({ sku: "" }, 3))]);
  check("R15 blank SKUs are not 'the same SKU twice'", blanks.every((d) => d.errors.length === 0));
}

// ---- blank SKU: fingerprint, ids, generated SKU ----
{
  const p = { title: "Brass Table Lamp", brand: "Lumo", model: "M1", leafCategoryId: "MEN_TSHIRT_ROUND_NECK" };
  const fp = productFingerprint(p);
  check("F1 case, whitespace and Unicode form (NFKC) are ignored, in all four fields",
    productFingerprint({ title: "  BRASS \u00a0table\n lamp ", brand: "\uff2c\uff55\uff4d\uff4f", model: " m1 ", leafCategoryId: "men_tshirt_round_neck" }) === fp &&
    productFingerprint({ ...p, brand: "Caf\u00e9" }) === productFingerprint({ ...p, brand: "CAFE\u0301" }));
  check("F2 each of title, brand, model and leaf category tells products apart",
    new Set([fp, ...Object.keys(p).map((k) => productFingerprint({ ...p, [k]: "OTHER" }))]).size === 5);
  check("F3 price, stock, description, photos, SKU and row number are not part of it",
    productFingerprint({ ...p, mrp: 1, sellingPrice: 2, stock: 3, description: "x", images: ["a"], thumbnail: "a", sku: "S", rowNumber: 9 }) === fp);
  check("F4 text can't shift between fields and still match",
    productFingerprint({ ...p, title: "A B", brand: "C" }) !== productFingerprint({ ...p, title: "A", brand: "B C" }) &&
    productFingerprint({ ...p, title: 'A","B', brand: "C" }) !== productFingerprint({ ...p, title: "A", brand: 'B","C' }));
  check("F5 nothing to match on without a title, brand or category; a missing model equals a blank one",
    ["title", "brand", "leafCategoryId"].every((k) => productFingerprint({ ...p, [k]: undefined }) === "") &&
    productFingerprint({ ...p, model: undefined }) === productFingerprint({ ...p, model: " " }));
  check("F6 PINNED auto-v1 fingerprint and document id, and the unchanged SKU document id (changing any lets old files create duplicates)",
    fp === "[\"brass table lamp\",\"lumo\",\"m1\",\"men_tshirt_round_neck\"]" && autoSkuProductDocId("u1", fp) === "bp_10b6277de7e5b997e51c85d466ddc0fa" &&
    bulkProductDocId("u1", " lamp-001 ") === "bp_9047fd5179be9a26b97348274e96d5d8", `${fp} ${autoSkuProductDocId("u1", fp)}`);
  const throws = (fn: () => unknown) => { try { fn(); return false; } catch { return true; } };
  check("F7 a blank SKU or fingerprint can never become a (shared) document id; ids are per seller",
    throws(() => bulkProductDocId("u1", " ")) && throws(() => autoSkuProductDocId("u1", "")) &&
    autoSkuProductDocId("u1", fp) !== autoSkuProductDocId("u2", fp));

  const m = (list: [number, string, Record<string, unknown>][]) =>
    JSON.stringify([...blankSkuMatches(list.map(([rowNumber, sku, product]) => ({ rowNumber, sku, product })))]);
  const other = { ...p, title: "Other" };
  check("F8 same product in one file: blank/blank flags both; blank/SKU flags only the blank row, in either order; SKU/SKU and different products flag nothing",
    m([[2, "", p], [3, " ", p]]) === "[[2,[3]],[3,[2]]]" && m([[2, "", p], [3, "X", p]]) === "[[2,[3]]]" &&
    m([[2, "X", p], [3, "", p]]) === "[[3,[2]]]" && m([[2, "X", p], [3, "Y", p]]) === "[]" && m([[2, "", p], [3, "", other]]) === "[]");

  const none = new Set<string>();
  const gen = (categoryId: unknown, brand: unknown) => generateBulkSku({ categoryId, brand }, "PCT000123", none);
  check("G1 generated SKU: FAS-LUM-P000123", gen("FASHION", "Lumo") === "FAS-LUM-P000123", gen("FASHION", "Lumo"));
  const odd = ["H&M", "A B", "X", "\u00c9lan", "\u0936\u094d\u0930\u0940", "", undefined].map((b) => gen("FASHION", b));
  check("G2 prefixes are cleaned to A-Z0-9 (GEN when nothing is left) and always pass the SKU rule",
    odd.join() === ["HM", "AB", "X", "ELA", "GEN", "GEN", "GEN"].map((b) => `FAS-${b}-P000123`).join() &&
    gen("\u0936", "!!") === "GEN-GEN-P000123" && odd.every((sku) => errorsOf({ sku }).length === 0), odd.join());
  check("G3 a SKU already taken (any case) gets the next free suffix; a number past six digits is kept whole",
    generateBulkSku({ categoryId: "FASHION", brand: "Lumo" }, "PCT000123", new Set(["FAS-LUM-P000123", "FAS-LUM-P000123-2"])) === "FAS-LUM-P000123-3" &&
    generateBulkSku({ categoryId: "FASHION", brand: "Lumo" }, "PCT1234567", none) === "FAS-LUM-P1234567");

  const counts = (created: number, duplicate: number, error: number) => importSummaryMessage({ ready: 0, created, duplicate, error });
  check("M1 seller messages: a retry says the products are already there; a blank-SKU skip explains the match",
    counts(0, 3, 0) === "No new products were added. 3 products were already in your products and skipped." &&
    counts(1, 1, 2) === "1 product added and sent to YOMICO for review. 1 product was already in your products and skipped. 2 could not be added — see the list below." &&
    /name, brand, model and category/.test(duplicateMessage(true)) && !/name, brand/.test(duplicateMessage(false)), counts(1, 1, 2));
}

// ---- photo URLs ----
{
  const BUCKET = "yogi-mart.firebasestorage.app";
  const url = (path: string, bucket = BUCKET, origin = "https://firebasestorage.googleapis.com") =>
    `${origin}/v0/b/${bucket}/o/${encodeURIComponent(path)}?alt=media&token=t`;
  const pol = { bucket: BUCKET };
  check("U1 own photo (products/{uid}/file) accepted", isOwnProductImageUrl(url("products/u1/a.jpg"), "u1", pol));
  check("U2 another seller's folder, another bucket, a nested or traversal path, http, other host, credentials — all refused",
    [url("products/u2/a.jpg"), url("products/u1/a.jpg", "evil-bucket"), url("products/u1/x/a.jpg"), url("products/u1/../u2/a.jpg"),
      url("products/u1/a.jpg", BUCKET, "http://firebasestorage.googleapis.com"), url("products/u1/a.jpg", BUCKET, "https://evil.example"),
      url("products/u1/a.jpg", BUCKET, "https://x:y@firebasestorage.googleapis.com"), url("vendor-store/u1/a.jpg"), "not a url", 42,
    ].every((u) => !isOwnProductImageUrl(u, "u1", pol)));
  const emu = url("products/u1/a.jpg", BUCKET, "http://127.0.0.1:9199");
  check("U3 emulator URLs only when the emulator switch is on", !isOwnProductImageUrl(emu, "u1", pol) && isOwnProductImageUrl(emu, "u1", { ...pol, allowEmulator: true }));

  // ---- the server's re-check ----
  const opts = { uid: "u1", requireImages: true, images: pol };
  const good = withImages(draftFromRow(row()).product, [url("products/u1/a.jpg"), url("products/u1/b.jpg")]);
  const okRes = checkSubmittedBulkProduct(good, opts);
  check("V1 a page-built product passes and is rebuilt by the server", okRes.ok && (okRes as any).product.thumbnail === good.images?.[0 as never]);
  const errs = (p: unknown, o = opts) => { const r = checkSubmittedBulkProduct(p, o); return r.ok ? [] : r.errors; };
  check("V2 server-owned or non-bulk fields refused (vendorId, approved, costPrice, price)",
    has(errs({ ...good, vendorId: "u2" }), /can't be set: vendorId/) && has(errs({ ...good, approved: true }), /can't be set: approved/) &&
    has(errs({ ...good, costPrice: 1 }), /does not set: costPrice/) && has(errs({ ...good, price: 799 }), /does not set: price/));
  check("V3 the ₹499 floor is enforced on the server too (a forged 100 refused)", has(errs({ ...good, sellingPrice: 100 }), /at least ₹499/));
  check("V4 numbers must be numbers and text must be text (no coercion of '799' or an object SKU)",
    has(errs({ ...good, sellingPrice: "799" }), /Selling Price must be a number/) && has(errs({ ...good, sku: { $gt: "" } }), /sku must be text/));
  check("V5 tampered derived fields refused (category path, slug, variants, specifications, minStock)",
    has(errs({ ...good, categoryId: "ELECTRONICS" }), /categoryId does not match/) && has(errs({ ...good, slug: "x" }), /slug does not match/) &&
    has(errs({ ...good, variants: [{ id: "v", price: 0, stock: 1 }] }), /variants does not match/) &&
    has(errs({ ...good, specifications: { a: "b" } }), /specifications does not match/) && has(errs({ ...good, minStock: 0 }), /minStock does not match/));
  check("V6 photos: required on import, must be own, distinct, main photo first, at most 5",
    has(errs({ ...good, images: undefined, thumbnail: undefined }), /At least one photo/) &&
    has(errs({ ...good, images: [url("products/u2/a.jpg")], thumbnail: url("products/u2/a.jpg") }), /ones you uploaded/) &&
    has(errs({ ...good, images: [good.thumbnail, good.thumbnail] }), /listed twice/) &&
    has(errs({ ...good, thumbnail: (good.images as string[])[1] }), /main photo must be the first/) &&
    has(errs({ ...good, images: Array.from({ length: 6 }, (_, i) => url(`products/u1/${i}.jpg`)) }), /At most 5 photos/));
  const { images: _i, thumbnail: _t, ...noPhotos } = good as any;
  check("V7 check mode needs no photos yet", errs(noPhotos, { ...opts, requireImages: false }).length === 0);
  const spaced = checkSubmittedBulkProduct({ ...good, title: "  Brass   Table Lamp ", sku: " LAMP-001 " }, opts);
  check("V8 the stored values are the server's normalised ones, not the browser's", spaced.ok && (spaced as any).product.title === "Brass Table Lamp" && (spaced as any).product.sku === "LAMP-001");
  const { sku: _sku, ...noSku } = good as any;
  check("V10 the server accepts a blank or absent SKU (stored value decided by the route), still refuses a malformed one",
    [{ ...good, sku: "" }, noSku].every((x) => { const r = checkSubmittedBulkProduct(x, opts); return r.ok && r.product.sku === ""; }) &&
    has(errs({ ...good, sku: "BAD SKU!" }), /SKU may only use/) && has(errs({ ...good, sku: null }), /sku must be text/));
  check("V9 not an object -> refused", has(errs(null), /missing/) && has(errs([good]), /missing/));
}

console.log(`\n${pass}/${pass + fail} bulk-upload checks passed`);
process.exit(fail === 0 ? 0 : 1);
