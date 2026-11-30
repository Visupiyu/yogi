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
 * title + brand + model + leaf category, and given a generated SKU; a readable
 * Category path matches exactly one catalog category (both paths of
 * WOMEN_JACKETS included) and gives the same product as its code, while files
 * with the older Category Code column still work; the Specifications cell and
 * the Variants sheet become exactly what the product form stores, and anything
 * malformed, repeated, unmatched or not allowed by the category is refused,
 * never dropped or guessed; and the server's re-check accepts only the bulk product shape with
 * photos from this seller's own Storage folder, rebuilding the product itself.
 *
 * Run: npx tsx scripts/test/bulk-upload/run.test.mts
 */
import * as XLSX from "xlsx";
import {
  BULK_COLUMNS, BULK_PRODUCT_KEYS, CATEGORIES_SHEET, INSTRUCTIONS_SHEET, MAX_BULK_ROWS, TEMPLATE_SHEET,
  blankSkuMatches, categoryOptions, checkSubmittedBulkProduct, draftFromRow, duplicateMessage, importSummaryMessage,
  SPECIFICATIONS_SHEET, draftsFromSheets, numberCell,
  categoryFieldsFor, categoryPaths, isOwnProductImageUrl, markDuplicateSkus, productFingerprint, resolveCategoryCode,
  resolveCategoryPath, rowsFromSheet, withImages, type RawBulkRow,
} from "../../../lib/products/bulkUpload.ts";
import { catalogTree } from "../../../lib/catalog/catalogTree.ts";
import { buildTemplateWorkbook, readProductsMatrix, readVariantsMatrix } from "../../../lib/products/bulkTemplate.ts";
import { MAX_VARIANTS_PER_PRODUCT, VARIANTS_SHEET, VARIANT_COLUMNS, optionLabel, variantFieldsFor } from "../../../lib/products/bulkVariants.ts";
import { CATEGORY_VARIANTS } from "../../../lib/catalog/categoryVariants.ts";
import { categoryFields } from "../../../lib/catalog/categoryFields.ts";
import { specificationFieldsFor, specificationLabel } from "../../../lib/catalog/specificationLabels.ts";
import { UNIVERSAL_SPEC_FIELDS } from "../../../lib/catalog/universalSpecFields.ts";
import { isOptionInStock, resolveVariant, variantDimensions } from "../../../lib/products/variantSelection.ts";
import { autoSkuProductDocId, bulkProductDocId, generateBulkSku, withVariantIds } from "../../../lib/products/bulkUploadServer.ts";
import { SELLER_PRODUCT_FIELDS } from "../../../lib/products/sellerProductFields.ts";

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  ok ? pass++ : fail++;
}

const HEADERS = BULK_COLUMNS.map((c) => c.header);
const ROUND_NECK = "Fashion > Men > Clothing > Top Wear > T-Shirts > Round Neck";
const base = {
  sku: "LAMP-001", title: "Brass Table Lamp", shortTitle: "", description: "A brass lamp.", brand: "Lumo", model: "",
  categoryPath: ROUND_NECK, mrp: 999, sellingPrice: 799, stock: 10, gstRate: 12, hsn: "", returnDays: "",
  warranty: "", weight: "", imageFiles: "lamp1.jpg, lamp2.jpg",
};
const row = (over: Record<string, unknown> = {}, rowNumber = 2): RawBulkRow => ({ rowNumber, cells: { ...base, ...over } as never });
/** A row of a file made from an older template (Category Code column). */
const codeRow = (categoryCode: unknown, over: Record<string, unknown> = {}): RawBulkRow => {
  const cells: Record<string, unknown> = { ...base, categoryCode, ...over };
  delete cells.categoryPath;
  return { rowNumber: 2, cells: cells as never };
};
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
  // Read back from the written file, as a seller's copy would be.
  const saved = XLSX.read(buf, { type: "array" });
  const [catHeader, ...cats] = XLSX.utils.sheet_to_json<string[]>(saved.Sheets[CATEGORIES_SHEET], { header: 1 });
  const codesListed = new Set(cats.map((c) => resolveCategoryPath(String(c[0]))));
  check("T4 every Categories-sheet path resolves, and together they cover the full catalog",
    cats.length > 300 && !codesListed.has(null) && codesListed.size === categoryOptions().length &&
    categoryOptions().every((o) => codesListed.has(o.code)), `${cats.length} paths, ${codesListed.size} categories`);
  check("T8 the Categories sheet is a filterable guide: path, main category, sub-category, most specific — matching the path — then its variant options",
    catHeader.join("|") === "Category path|Main category|Sub-category|Most specific|Variant options" &&
    saved.Sheets[CATEGORIES_SHEET]["!autofilter"]?.ref === `A1:E${cats.length + 1}` &&
    cats.find((c) => c[0] === ROUND_NECK)?.[4] === "Colour, Size" && cats.find((c) => c[0] === "Books")?.[4] === "None" &&
    cats.every((c) => { const [main, sub = ""] = String(c[0]).split(" > "); return c[1] === main && (c[2] || "") === sub && ["Yes", "No"].includes(c[3]); }) &&
    cats.find((c) => c[0] === ROUND_NECK)?.[3] === "Yes" && cats.find((c) => c[0] === "Fashion")?.[3] === "No");
  const allText = JSON.stringify(saved.SheetNames.map((n) => XLSX.utils.sheet_to_json(saved.Sheets[n], { header: 1 })));
  check("T9 the template has one Category path column, whose example is a real path, and shows no category codes anywhere",
    HEADERS.filter((h) => /categor/i.test(h)).join() === "Category path *" &&
    resolveCategoryPath(String(BULK_COLUMNS.find((c) => c.key === "categoryPath")?.example)) === "MEN_TSHIRT_ROUND_NECK" &&
    !categoryOptions().some((o) => o.code.includes("_") && allText.includes(o.code)));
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
    /Product Name, Brand, Model and Category path/.test(instr) && !/needs its own SKU/.test(instr), JSON.stringify(skuRow));
  const pathStep = String(instrRows.find((r) => /^4\. Category path:/.test(String(r[0])))?.[0]);
  check("T10 Instructions explain how to pick a Category path, where to paste it, to use > (not an arrow) in CSV files, and that older files still work",
    /copy its whole Category path and paste it in the Category path column on the Products sheet\./.test(pathStep) && !/paste it here/.test(instr) &&
    /In a CSV file, always use > between the levels, not an arrow \(→\)/.test(pathStep) &&
    /marked \\"Yes\\" under Most specific/.test(instr) &&
    /with a Category Code column, still work/.test(instr));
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
  const csv = readProductsMatrix(new TextEncoder().encode(`${HEADERS.join(",")}\n,CSV-1,Steel Bottle,,Bottle,Brand,,${ROUND_NECK},Material: Steel; Use: Home,999,599,5,18,,,,,b.jpg\n`).buffer as ArrayBuffer);
  const csvParsed = rowsFromSheet(csv);
  check("S3 a .csv with the template headers is read too, with its specifications", csvParsed.ok && draftFromRow(csvParsed.rows[0]).errors.length === 0 &&
    JSON.stringify(draftFromRow(csvParsed.rows[0]).product.specifications) === '{"Material":"Steel","Use":"Home"}');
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
  const removed = rowsFromSheet([HEADERS.filter((h) => h !== "SKU (optional)"), line.filter((_, i) => HEADERS[i] !== "SKU (optional)")]);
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
    has(draftFromRow(codeRow("NOT_A_CATEGORY")).errors, /not a YOMICO category/) && draftFromRow(codeRow("men_tshirt_round_neck")).errors.length === 0);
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

// ---- Category path ----
{
  // The expected paths and stored fields, built here from the raw catalog
  // (by parentId) so they don't rely on the code under test.
  type Node = { id: string; name: string; parentId?: string; active?: boolean; children?: Node[] };
  const nodes: Node[] = [];
  const walk = (list: Node[]) => { for (const n of list) { nodes.push(n); walk(n.children || []); } };
  walk(catalogTree as unknown as Node[]);
  const chainOf = (node: Node): Node[] => {
    const parent = node.parentId ? nodes.find((n) => n.id === node.parentId) : undefined;
    return parent ? [...chainOf(parent), node] : [node];
  };
  const expected = nodes.filter((n) => n.active !== false).map((node) => {
    const chain = chainOf(node);
    return { code: node.id, path: chain.map((n) => n.name).join(" > "), depth: chain.length,
      fields: { categoryId: chain[0].id, subCategoryId: chain[1]?.id || "", leafCategoryId: node.id } };
  });
  const draftOf = (categoryPath: unknown) => draftFromRow(row({ categoryPath }));
  const stored = (p: Record<string, unknown>) => JSON.stringify([p.categoryId, p.subCategoryId, p.leafCategoryId]);

  const wrong = expected.filter((e) => resolveCategoryPath(e.path) !== e.code || draftOf(e.path).errors.length > 0 ||
    stored(draftOf(e.path).product) !== stored(e.fields));
  check("P1 every catalog path, at every depth (1 to 6 levels), matches its own category and stores the right three fields",
    expected.length > 300 && wrong.length === 0 && [1, 2, 3, 4, 5, 6].every((d) => expected.some((e) => e.depth === d)),
    `${expected.length} paths${wrong.length ? "; wrong: " + wrong.slice(0, 5).map((e) => e.path).join(" | ") : ""}`);
  check("P2 no two categories share a path, no name contains a separator, and the guide lists exactly the catalog's paths",
    expected.every((e) => expected.every((o) => o.code === e.code || o.path.toLowerCase() !== e.path.toLowerCase())) &&
    nodes.every((n) => !/[>→＞]/.test(n.name)) &&
    JSON.stringify(categoryPaths().map((p) => [p.path, p.code])) === JSON.stringify(expected.map((e) => [e.path, e.code])));
  const different = categoryOptions().filter((o) => {
    const byCode = draftFromRow(codeRow(o.code)).product;
    return expected.filter((e) => e.code === o.code).some((e) => {
      const byPath = draftOf(e.path).product;
      return JSON.stringify(byPath) !== JSON.stringify(byCode) ||
        autoSkuProductDocId("u1", productFingerprint(byPath)) !== autoSkuProductDocId("u1", productFingerprint(byCode));
    });
  });
  check("P3 for every category, a path and its code give the identical product, fingerprint and blank-SKU document id",
    different.length === 0, different.slice(0, 5).map((o) => o.code).join());

  const western = "Fashion > Women > Clothing > Western Wear > Jackets";
  const winter = "Fashion > Women > Clothing > Winter Wear > Jackets";
  const jackets = { categoryId: "FASHION", subCategoryId: "FASHION_WOMEN", leafCategoryId: "WOMEN_JACKETS" };
  check("P4 WOMEN_JACKETS: both paths are listed, marked most specific, and store the same fields as its code",
    expected.filter((e) => e.code === "WOMEN_JACKETS").map((e) => e.path).join("|") === `${western}|${winter}` &&
    categoryPaths().filter((p) => p.code === "WOMEN_JACKETS" && p.mostSpecific).length === 2 &&
    [draftOf(western), draftOf(winter), draftFromRow(codeRow("WOMEN_JACKETS"))].every((d) => d.errors.length === 0 && stored(d.product) === stored(jackets)));
  const pair = blankSkuMatches([western, winter].map((categoryPath, i) => draftFromRow(row({ sku: "", categoryPath }, i + 2))));
  check("P5 WOMEN_JACKETS: the same blank-SKU product under both paths is still the same product", JSON.stringify([...pair]) === "[[2,[3]],[3,[2]]]");

  check("P6 only case, spacing and Unicode form are ignored; > and → (with or without spaces) both separate levels",
    ["  fashion >women>  CLOTHING > ethnic   wear > Kurtis ", "Fashion → Women → Clothing → Ethnic Wear → Kurtis",
      "Ｆashion ＞ Women ＞ Clothing ＞ Ethnic\u00a0Wear ＞ Kurtis"].every((p) => resolveCategoryPath(p) === "WOMEN_KURTIS"));
  const invalid = ["Jeans", "Kurtis", "Women > Clothing > Ethnic Wear > Kurtis", "Fashion > Women > Kurtis", "Fashion > Women > Clothing > Ethnic Wear > Kurti",
    "Fashion > Women > Traditional Wear > Tops > Kurti", "Fashion > Women > Clothing > Ethnic Wear > Kurtis > Cotton", "Fashion > Men > Clothing > Ethnic Wear > Kurtis",
    "Women > Fashion > Clothing > Ethnic Wear > Kurtis", "Fashion > Women > > Clothing > Ethnic Wear > Kurtis", "Fashion > Women > Clothing > Ethnic Wear > Kurtis >",
    "> Fashion", ">", "Fashion / Women", "Fashion, Women", "WOMEN_KURTIS", "FASHION > FASHION_WOMEN", "CUSTOM:Handmade", "Fashion > CUSTOM:Handmade", "__proto__", "constructor", 42];
  const accepted = invalid.filter((p) => resolveCategoryPath(String(p)) !== null || !has(draftOf(p).errors, /^Category path ".*" is not a YOMICO category/) ||
    stored(draftOf(p).product) !== stored({ categoryId: "", subCategoryId: "", leafCategoryId: "" }));
  check("P7 partial, misspelled, reordered, extended, custom or made-up paths, names alone and codes are refused and store no category",
    accepted.length === 0, accepted.join(" | "));
  check("P8 a blank Category path is required, with no second 'not a category' error",
    ["", "   ", undefined].every((p) => draftOf(p).errors.join() === "Category path is required."));
  const hint = (p: string) => draftOf(p).errors.find((e) => /Category path/.test(e)) || "";
  check("P9 suggestions: the closest real paths, at most three, for a typed code its path; long input is cut",
    hint("Fashion > Women > Traditional Wear > Tops > Kurti").includes('Similar: "Fashion > Women > Clothing > Ethnic Wear > Kurtis"') &&
    hint("WOMEN_JACKETS").endsWith(`Similar: "${western}", "${winter}".`) && (hint("Jeans").match(/ > Jeans"/g) || []).length === 3 &&
    !/Similar/.test(hint("zzzz")) && hint("x".repeat(5000)).length < 300, hint("Jeans"));
}

// ---- files made from an older template ----
{
  // The older template's header row, written out: these files must keep working.
  const OLD_HEADERS = ["SKU *", "Product Name *", "Short Title", "Description *", "Brand *", "Model", "Category Code *", "MRP (₹) *", "Selling Price (₹) *",
    "Stock *", "GST Rate (%) *", "HSN Code", "Return Days", "Warranty", "Weight (kg)", "Image Files *"];
  const oldLine = (code: string) => ["LAMP-001", "Brass Table Lamp", "", "A brass lamp.", "Lumo", "", code, 999, 799, 10, 12, "", "", "", "", "lamp1.jpg, lamp2.jpg"];
  const read = (headers: string[], lines: unknown[][], bookType: "xlsx" | "csv" = "xlsx") => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([headers, ...lines]), TEMPLATE_SHEET);
    return rowsFromSheet(readProductsMatrix(XLSX.write(wb, { type: "array", bookType }) as ArrayBuffer));
  };
  const refusal = (f: ReturnType<typeof read>) => (f.ok ? "" : f.error);
  const current = JSON.stringify(draftFromRow(row()).product);
  const files = [read(OLD_HEADERS, [oldLine("MEN_TSHIRT_ROUND_NECK")]), read(OLD_HEADERS, [oldLine("men_tshirt_round_neck")], "csv"),
    read(OLD_HEADERS.map((h) => (h === "SKU *" ? "SKU (optional)" : h)), [oldLine("MEN_TSHIRT_ROUND_NECK")])];
  check("O1 older files (both earlier SKU headers, .xlsx and .csv) give exactly the product the new template gives",
    files.every((f) => f.ok && draftFromRow(f.rows[0]).errors.length === 0 && JSON.stringify(draftFromRow(f.rows[0]).product) === current));
  const broad = read(OLD_HEADERS, [oldLine("FASHION"), oldLine(""), oldLine(ROUND_NECK)]);
  const broadErrors = broad.ok ? broad.rows.map((r) => draftFromRow(r).errors) : [];
  check("O2 older files keep the Category Code rules: broad codes work, blank is required, a path is not a code",
    broadErrors.length === 3 && broadErrors[0].length === 0 && broadErrors[1].join() === "Category Code is required." && has(broadErrors[2], /^Category Code ".*" is not a YOMICO category/),
    JSON.stringify(broadErrors));
  const both = [read([...OLD_HEADERS, "Category path"], [[...oldLine("SOFAS"), ROUND_NECK]]), read([...HEADERS, "category code"], [])];
  check("O3 a file with both category columns is refused, whichever values they hold",
    both.every((f) => /both a Category path and a Category Code column/.test(refusal(f))));
  const neither = read(OLD_HEADERS.filter((h) => h !== "Category Code *"), []);
  check("O4 a file with neither is refused, asking for Category path", /missing required columns: Category path\./.test(refusal(neither)), refusal(neither));
}

// ---- specifications ----
const KURTIS = "Fashion > Women > Clothing > Ethnic Wear > Kurtis";
const MOBILES = categoryPaths().find((p) => p.path.startsWith("Mobiles > ") && p.mostSpecific)!.path;
const BOOKS = categoryPaths().find((p) => p.path.startsWith("Books > ") && p.mostSpecific)!.path;
const APPLIANCE = categoryPaths().find((p) => p.path.startsWith("Appliances > ") && p.mostSpecific)!.path;
const idsOf = (path: string) => categoryFieldsFor(resolveCategoryCode(resolveCategoryPath(path)!)!);
{
  const spec = (specifications: unknown, categoryPath = ROUND_NECK) => draftFromRow(row({ specifications, categoryPath }));
  const saved = (d: ReturnType<typeof spec>) => (d.errors.length ? d.errors.join(" | ") : JSON.stringify(d.product.specifications));
  const EXAMPLE = "Material: Cotton; Pattern: Printed; Fit: Regular; Sleeve Type: Full Sleeve";

  const kurti = spec(EXAMPLE, KURTIS);
  check("SP1 a category with predefined fields: names become its field ids (as the form stores them) and show as their labels on the product page",
    saved(kurti) === '{"material":"Cotton","pattern":"Printed","fitType":"Regular","sleeveType":"Full Sleeve"}' &&
    Object.keys(kurti.product.specifications as object).map((k) => specificationLabel(specificationFieldsFor(idsOf(KURTIS)), k)).join() === "Material,Pattern,Fit,Sleeve Type", saved(kurti));
  check("SP2 a category without them: the seller's own names are kept, and universal fields use their ids (by label or id)",
    saved(spec(EXAMPLE)) === '{"Material":"Cotton","Pattern":"Printed","Fit":"Regular","Sleeve Type":"Full Sleeve"}' &&
    saved(spec("capacity: 2 L; COLOUR / FINISH: Matte; materialType: Steel")) === '{"capacity":"2 L","colourFinish":"Matte","materialType":"Steel"}');
  check("SP3 blank cells, spaces, empty parts and a final ; are fine, and an absent column stores {}",
    ["", undefined, "  ", " ; ;\n"].every((s) => saved(spec(s)) === "{}") && saved(draftFromRow(row())) === "{}" &&
    saved(spec("  Material :  Pure   Cotton ;; Fit:Regular ; ")) === '{"Material":"Pure Cotton","Fit":"Regular"}' &&
    saved(spec("Material: Cotton\r\nFit： Regular； Use: Home")) === '{"Material":"Cotton","Fit":"Regular","Use":"Home"}');
  check("SP4 malformed text is refused: no colon, no name, no value, a bare number",
    has(spec("Cotton").errors, /"Cotton" is not a name and a value/) && has(spec("Material: Cotton; Printed").errors, /"Printed" is not/) &&
    has(spec(": Cotton").errors, /"Cotton" has no name/) && has(spec("Material: ; Fit: Slim").errors, /"Material" has no value/) && has(spec(42).errors, /"42" is not/));
  check("SP5 a missing ; is refused, never saved as one long value; a colon between digits (16:9) is fine",
    ["Material: Cotton, Fit: Regular", "Material: Cotton Fit: Regular", "Size: 10, Height:20", "Size: 10:Fit"].every((s) => has(spec(s).errors, /a ; may be missing/)) &&
    saved(spec("Ratio: 16:9")) === '{"Ratio":"16:9"}');
  check("SP6 a repeated name is refused whatever its case, spacing or form (label and id), even when the first value is wrong or both are the same",
    ["Use: A; use : B", "Use: A; Use: A", "Capacity: 1 L; capacity: 2 L", "Colour / Finish: Red; colourFinish: Blue"].every((s) => has(spec(s).errors, /more than once/)) &&
    has(spec("Material: Cotton; material: Silk", KURTIS).errors, /"Material" is listed more than once/) && has(spec("Fit: Nope; fitType: Regular", KURTIS).errors, /more than once/));
  check("SP7 predefined fields only, in those categories; a dropdown takes only its own choices (any case), and the error lists them",
    has(spec("Colour Story: Blue; Fabric: Silk", KURTIS).errors, /has no "Colour Story", "Fabric"\. It has: Material, Fit,/) &&
    has(spec("Fit: Skin Tight", KURTIS).errors, /"Skin Tight" is not a choice for "Fit"\. Use one of: Straight, A-Line/) &&
    saved(spec("MATERIAL: cotton; fittype: a-line; Country of Origin: India", KURTIS)).startsWith('{"material":"Cotton","fitType":"A-Line",'));
  check("SP8 unsafe or oversized names and values, names that repeat a product column, and more than 40 are refused",
    ["__proto__: x", "__name__: x", "#REF!: x", "=A1: x", "<b>: x"].every((s) => has(spec(s).errors, /must start with a letter or number/)) &&
    has(spec("N".repeat(61) + ": x").errors, /at most 60 characters/) && has(spec("Use: " + "x".repeat(301)).errors, /at most 300 characters/) &&
    has(spec("Brand: Other").errors, /leave out "Brand"/) &&
    has(spec(Array.from({ length: 41 }, (_, i) => `N${i}: x`).join(";")).errors, /at most 40/) && ({} as any).x === undefined);

  // The catalog data these rules rely on.
  const lists = [...Object.values(categoryFields as Record<string, unknown>).filter(Array.isArray), UNIVERSAL_SPEC_FIELDS] as any[][];
  const key = (s: string) => s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const clash = lists.flatMap((fields) => fields.flatMap((f, i) => fields.slice(i + 1).filter((o) => [o.label, o.id].some((n) => [f.label, f.id].map(key).includes(key(n)))).map((o) => `${f.id}/${o.id}`)));
  const usable = lists.every((fields) => fields.every((f) => f.label && !/[:;：；\n]/.test(f.label) && (f.options || []).every((o: string) => !/[:;：；\n]/.test(o))));
  check("SP9 catalog: no name fits two fields of a category, and no name or choice contains : or ;", clash.length === 0 && usable, clash.join());

  const broken = categoryPaths().flatMap((p) => {
    const fields = specificationFieldsFor(idsOf(p.path)) as any[];
    const cell = fields.map((f) => `${f.label}: ${f.type === "select" ? f.options[f.options.length - 1] : "Text"}`).join("; ");
    const d = spec(cell, p.path);
    return d.errors.length || Object.keys(d.product.specifications as object).join() !== fields.map((f) => f.id).join() ? [p.path] : [];
  });
  check("SP10 every category accepts all of its own fields by label, and stores exactly their ids", broken.length === 0, broken.slice(0, 3).join(" | "));

  const guide = XLSX.utils.sheet_to_json<string[]>(buildTemplateWorkbook().Sheets[SPECIFICATIONS_SHEET], { header: 1 }).slice(1);
  const expected = categoryPaths().flatMap((p) => (specificationFieldsFor(idsOf(p.path)) as any[]).map((f) => [p.path, f.label, f.type === "select" ? f.options.join(", ") : "Any text"]));
  check("SP11 the Specification Guide lists exactly the predefined names and dropdown choices of each category", guide.length > 500 && JSON.stringify(guide) === JSON.stringify(expected), String(guide.length));
  const dup = rowsFromSheet([[...HEADERS, "Specifications"], []]);
  const aliases = ["Specification", "Specs"].map((h) => rowsFromSheet([HEADERS.map((x) => (x === "Specifications" ? h : x)), BULK_COLUMNS.map((c) => ({ ...base, specifications: "Use: Home" } as any)[c.key])]));
  check("SP12 'Specification' and 'Specs' headings are read too; two Specifications or two Product Ref columns are refused",
    aliases.every((r) => r.ok && r.rows[0].cells.specifications === "Use: Home") && !dup.ok && /more than one Specifications column/.test(dup.error) &&
    /more than one Product Ref column/.test((rowsFromSheet([[...HEADERS, "product ref"], []]) as any).error));
}

// ---- variants ----
type Cells = Record<string, unknown>;
const V_HEADERS = VARIANT_COLUMNS.map((c) => c.header);
const plain = (h: string) => h.replace(" *", "");
const productLine = (over: Cells) => BULK_COLUMNS.map((c) => ({ ...base, ...over } as Cells)[c.key] ?? "");
const variantLine = (v: Cells) => V_HEADERS.map((h) => v[plain(h)] ?? "");
/** A whole file, written and read back as a seller's upload is. */
function file(products: Cells[], variants: Cells[] | unknown[][] | null, bookType: "xlsx" | "biff8" | "csv" = "xlsx", edit?: (ws: XLSX.WorkSheet) => void) {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([HEADERS, ...products.map(productLine)]), TEMPLATE_SHEET);
  if (variants) {
    const ws = XLSX.utils.aoa_to_sheet(Array.isArray(variants[0]) ? (variants as unknown[][]) : [V_HEADERS, ...(variants as Cells[]).map(variantLine)]);
    edit?.(ws);
    XLSX.utils.book_append_sheet(wb, ws, VARIANTS_SHEET);
  }
  const buf = XLSX.write(wb, { type: "array", bookType }) as ArrayBuffer;
  return draftsFromSheets(readProductsMatrix(buf), readVariantsMatrix(buf));
}
const refusedWith = (f: ReturnType<typeof file>) => (f.ok ? "" : f.error);
const P1 = { productRef: "P1", stock: "" };
/** The errors of a one-product file with these variants (a refusal counts too). */
const vErrors = (variants: Cells[], over: Cells = {}) => {
  const f = file([{ ...P1, ...over }], variants.map((v) => ({ "Product Ref": "P1", ...v })));
  return f.ok ? f.drafts[0].errors : [f.error];
};
const black = (Size: unknown, Stock: unknown = 1, more: Cells = {}) => ({ Colour: "Black", Size, Stock, ...more });
const SIZES: [string, number][] = [["S", 10], ["M", 15], ["L", 8], ["XL", 5], ["XXL", 3], ["3XL", 2]];
{
  const tmpl = XLSX.write(buildTemplateWorkbook(), { type: "array", bookType: "xlsx" }) as ArrayBuffer;
  const vm = readVariantsMatrix(tmpl);
  check("VA1 the template's Variants sheet is only its headings: Product Ref, one column per option any category uses, Stock, Price",
    vm.length === 1 && vm[0].join() === V_HEADERS.join() && V_HEADERS[0] === "Product Ref *" && V_HEADERS.slice(-2).join() === "Stock *,Price" &&
    JSON.stringify(V_HEADERS.slice(1, -2).sort()) === JSON.stringify([...new Set(Object.values(CATEGORY_VARIANTS).flat().map((f) => optionLabel(f.name)))].sort()), V_HEADERS.join());

  const six = SIZES.map(([s, n]) => ({ "Product Ref": "P1", ...black(s, n) }));
  const files = (["xlsx", "biff8"] as const).map((t) => file([P1], six, t));
  const draft = files[0].ok ? files[0].drafts[0] : null;
  const expected = SIZES.map(([Size, stock]) => ({ attributes: { Color: "Black", Size }, stock, price: 0 }));
  check("VA2 the brief's example (.xlsx and .xls): six sizes stored as the form stores them (Color, price 0 = product price), in order, stock = their total 43",
    files.every((f) => f.ok && f.drafts[0].errors.length === 0 && JSON.stringify(f.drafts[0].product.variants) === JSON.stringify(expected) && f.drafts[0].product.stock === 43),
    draft ? JSON.stringify(draft.errors) : refusedWith(files[0]));
  const withIds = withVariantIds(expected);
  check("VA3 with the server's ids, the customer can pick each variant; only listed ones exist, and one with no stock can't be bought",
    new Set(withIds.map((v) => v.id)).size === 6 && withIds.every((v) => Object.keys(v).join() === "id,attributes,stock,price") &&
    variantDimensions(withIds).join() === "Color,Size" && withIds.every((v) => resolveVariant(withIds, v.attributes)?.id === v.id) &&
    resolveVariant(withIds, { Color: "Black", Size: "XS" }) === null && !isOptionInStock([{ ...withIds[0], stock: 0 }], "Size", "S") && withVariantIds([]).length === 0);

  const instr = XLSX.utils.sheet_to_json<string[]>(buildTemplateWorkbook().Sheets[INSTRUCTIONS_SHEET], { header: 1, defval: "" });
  const exampleStart = instr.findIndex((r) => r[0] === "Product Ref *");
  const phoneStart = instr.findIndex((r, i) => i > exampleStart && r[0] === "Product Ref *");
  const trim = (rows: string[][]) => [V_HEADERS, ...rows.map((r) => r.slice(0, V_HEADERS.length))];
  const shirt = file([P1], trim(instr.slice(exampleStart + 1, exampleStart + 7)));
  const phone = file([{ productRef: "P2", stock: "", categoryPath: MOBILES, mrp: 24999, sellingPrice: 19999 }], trim(instr.slice(phoneStart + 1, phoneStart + 3)));
  check("VA4 both worked examples on the Instructions sheet import cleanly, with the total and prices they state",
    shirt.ok && shirt.drafts[0].errors.length === 0 && shirt.drafts[0].product.stock === 43 &&
    phone.ok && phone.drafts[0].errors.length === 0 && (phone.drafts[0].product.variants as any[]).map((v) => v.price).join() === "0,21999",
    JSON.stringify([shirt, phone].map((f) => (f.ok ? f.drafts[0].errors : f.error))));
  const steps = instr.map((r) => r[0]).join("\n");
  check("VA5 the Instructions explain Product Ref, only listing what you have, stock totals, variant prices, dates and CSV",
    [/Product Ref links the two sheets/, /List only the ones you have/, /YOMICO adds up the variants/, /leave it blank to use the product's Selling Price/,
      /change a size such as 6-7 into a date/, /A \.csv file holds only the Products sheet/, /Material: Cotton; Pattern: Printed/,
      /On every row, fill in all the options shown for your category/, /You don't need a row for every possible combination/].every((re) => re.test(steps)) &&
    !/fill in the same options/.test(steps));

  // ---- linking ----
  const mixed = file([{ productRef: " p1 ", stock: "" }, { sku: "PLAIN-1", title: "Plain" }, { productRef: 2, stock: "", sku: "SKU-2", title: "Two" }],
    [{ "Product Ref": "P1", ...black("S", 4) }, { "Product Ref": "2", ...black("M", 5) }, { "Product Ref": "P1", ...black("M", 6) }]);
  check("VA6 rows join by Product Ref (any case or spacing, numbers too, in any order); a product without one stays a simple product",
    mixed.ok && mixed.drafts.every((d) => d.errors.length === 0) && mixed.drafts.map((d) => `${(d.product.variants as any[]).length}:${d.product.stock}`).join() === "2:10,0:10,1:5" &&
    !mixed.drafts.some((d) => "productRef" in d.product), mixed.ok ? JSON.stringify(mixed.drafts.map((d) => d.errors)) : refusedWith(mixed));
  check("VA7 the whole file is refused for a variant row with a missing or unknown Product Ref (naming its row), so no product is added incomplete",
    /Product Ref "P9" \(row 3\)/.test(refusedWith(file([P1], [{ "Product Ref": "P1", ...black("S") }, { "Product Ref": "P9", ...black("M") }]))) &&
    /Product Ref is missing, or is a date, in row 3/.test(refusedWith(file([P1], [{ "Product Ref": "P1", ...black("S") }, black("M")]))) &&
    /no product on the Products sheet/.test(refusedWith(file([{}], [{ "Product Ref": "P1", ...black("S") }]))));
  const twice = file([P1, { ...P1, sku: "B", title: "Bowl" }, { sku: "C", title: "Cup" }], [{ "Product Ref": "P1", ...black("S") }]);
  check("VA8 one Product Ref on two products refuses both, not the others",
    twice.ok && has(twice.drafts[0].errors, /also used in row 3/) && has(twice.drafts[1].errors, /also used in row 2/) && twice.drafts[2].errors.length === 0);
  const csv = file([{ productRef: "P1" }], null, "csv");
  check("VA9 a Product Ref without variant rows is refused, never added as a simple product (no Variants sheet, an empty one, or a .csv)",
    [file([{ productRef: "P1" }], null), file([{ productRef: "P1" }], []), csv].every((f) => f.ok && f.drafts[0].errors.length === 1 && /has no rows on the Variants sheet.*\.csv/.test(f.drafts[0].errors[0])));

  // ---- the sheet's own columns ----
  const columns = (headers: string[], line: unknown[]) => refusedWith(file([P1], [headers, line]));
  check("VA10 unclear columns refuse the file: renamed Price, no heading, repeated (Color and Colour), or missing Stock; empty extra columns are fine",
    /"Selling Price" is not a column/.test(columns(["Product Ref", "Colour", "Size", "Stock", "Selling Price"], ["P1", "Black", "S", 1, 600])) &&
    /has no heading/.test(columns(["Product Ref", "Colour", "Size", "Stock"], ["P1", "Black", "S", 1, "note"])) &&
    /there twice/.test(columns(["Product Ref", "Color", "Colour", "Size", "Stock"], ["P1", "Black", "Blue", "S", 1])) &&
    /missing required columns: Stock/.test(columns(["Product Ref", "Colour", "Size"], ["P1", "Black", "S"])) &&
    columns(["Product Ref", "Colour", "Size", "Stock", "Notes"], ["P1", "Black", "S", 1]) === "");
  const fewer = file([P1], [["stock", "Size", "product ref", "COLOR"], [3, "S", "P1", "Black"]]);
  check("VA11 unused option columns may be removed, and columns may be in any order or say Color",
    fewer.ok && fewer.drafts[0].errors.length === 0 && JSON.stringify(fewer.drafts[0].product.variants) === '[{"attributes":{"Color":"Black","Size":"S"},"stock":3,"price":0}]');

  // ---- options ----
  check("VA12 Colour + Size categories need both, one colour per product and no Price (the Edit form would remove the rest)",
    has(vErrors([{ Colour: "Black", Stock: 1 }]), /Variants row 2: Size is required/) && has(vErrors([{ Size: "S", Stock: 1 }]), /Colour is required/) &&
    has(vErrors([black("S"), { Colour: "Blue", Size: "S", Stock: 1 }]), /Only one colour per product.*Black, Blue/) &&
    has(vErrors([black("S", 1, { Price: 799 })]), /leave Price blank/) && has(vErrors([black("S", 1, { Price: 0 })]), /leave Price blank/));
  check("VA13 options another category uses are refused, and a category with none takes no variants",
    has(vErrors([black("S", 1, { RAM: "8 GB" })]), /doesn't use RAM\. Its options are: Colour, Size/) &&
    has(vErrors([black("S")], { categoryPath: BOOKS }), /no variant options/));
  const phones = (variants: Cells[]) => vErrors(variants, { categoryPath: MOBILES, mrp: 24999, sellingPrice: 19999 });
  const galaxy = (RAM: string, Storage: string, more: Cells = {}) => ({ RAM, Storage, Colour: "Blue", Stock: 1, ...more });
  const partial = phones([{ Storage: "128 GB", Stock: 5 }, { Storage: "256 GB", Stock: 7 }]);
  check("VA14 other categories: every variant needs every option, but only the combinations the seller has; RAM-style options take listed values only",
    phones([galaxy("8 GB", "128 GB"), galaxy("12 GB", "256 GB")]).length === 0 &&
    partial.length === 2 && partial.every((e, i) => e === `Variants row ${i + 2}: RAM, Colour are required. In this category every variant needs: RAM, Storage, Colour.`) &&
    phones([galaxy("8 GB", "128 GB"), galaxy("", "256 GB")]).join() === "Variants row 3: RAM is required. In this category every variant needs: RAM, Storage, Colour." &&
    has(phones([galaxy("9 GB", "128 GB")]), /"9 GB" is not a choice for RAM\. Use one of: 4 GB/) && has(phones([{ Stock: 1 }]), /RAM, Storage, Colour are required/), partial.join(" | "));
  const spelled = file([P1], [["Product Ref", "Colour", "Size", "Stock"], ["P1", "sky  blue", "xl", 1], ["P1", "Sky Blue", 42, 2], ["P1", "SKY BLUE", "Free Size", 3]]);
  const appliance = file([{ ...P1, categoryPath: APPLIANCE }], [{ "Product Ref": "P1", Colour: "Black", Capacity: "2l", Stock: 1 }, { "Product Ref": "P1", Colour: "Black", Capacity: "1.5 L", Stock: 1 }]);
  check("VA15 listed values use the catalog's spelling (xl, 2l), the seller's own values keep their first spelling, and numbers are text",
    spelled.ok && spelled.drafts[0].errors.length === 0 &&
    (spelled.drafts[0].product.variants as any[]).map((v) => `${v.attributes.Color}/${v.attributes.Size}`).join() === "sky blue/XL,sky blue/42,sky blue/Free Size" &&
    appliance.ok && appliance.drafts[0].errors.length === 0 && (appliance.drafts[0].product.variants as any[]).map((v) => v.attributes.Capacity).join() === "2 L,1.5 L",
    JSON.stringify([spelled, appliance].map((f) => (f.ok ? f.drafts[0].errors : f.error))));
  check("VA16 the same variant twice is refused and names both rows, whatever its case or spacing",
    has(vErrors([black("XL"), black("x l")]), /Variants row 3: Black \/ XL is already in Variants row 2/) &&
    has(vErrors([black("Free Size"), { Colour: "black", Size: "freesize", Stock: 2 }]), /already in Variants row 2/));
  const oddCell = (cell: XLSX.CellObject, column: string, type: "xlsx" | "biff8") => {
    const f = file([P1], [{ "Product Ref": "P1", ...black("S") }], type, (ws) => { ws[XLSX.utils.encode_cell({ r: 1, c: V_HEADERS.findIndex((h) => plain(h) === column) })] = cell; });
    return f.ok ? f.drafts[0].errors : [f.error];
  };
  const date: XLSX.CellObject = { t: "n", v: 46210, z: "d-mmm" };
  const broken: XLSX.CellObject = { t: "e", v: 0x17, w: "#REF!" };
  check("VA17 what Excel turned into a date, formula errors, TRUE/FALSE and overlong values are refused (.xlsx and .xls), never stored as text or read as blank",
    (["xlsx", "biff8"] as const).every((t) => has(oddCell(date, "Size", t), /changed it to a date/) && has(oddCell(date, "Stock", t), /Stock must be a whole number/) &&
      has(oddCell(date, "Product Ref", t), /missing, or is a date/) && has(oddCell(broken, "Size", t), /Size must start with/) && has(oddCell(broken, "Price", t), /leave Price blank/)) &&
    has(vErrors([black(true)]), /Size must be text/) && has(vErrors([black("x".repeat(41))]), /at most 40 characters/));

  // ---- stock and price ----
  check("VA18 variant Stock: blank, negative, fractional and text are refused, and 0 is allowed",
    has(vErrors([black("S", "")]), /Stock is required/) && [-1, 1.5, "ten"].every((n) => has(vErrors([black("S", n)]), /Variants row 2: Stock must be a whole number/)) &&
    vErrors([black("S", 0)]).length === 0);
  check("VA19 the product's own Stock may be blank or equal the total; any other number, or text, is refused",
    vErrors([black("S", 4), black("M", 6)], { stock: 10 }).length === 0 && has(vErrors([black("S", 4)], { stock: 10 }), /Stock \(10\) is not the total of this product's variants \(4\)/) &&
    has(vErrors([black("S", 4)], { stock: "lots" }), /Stock must be a number/));
  const price = (Price: unknown) => phones([galaxy("8 GB", "128 GB"), galaxy("12 GB", "128 GB", { Price })]);
  check("VA20 variant Price: within ₹499–MRP (the existing policy, naming the seller's row); 0, negative, text and formula errors are refused",
    price(21999).length === 0 && price("₹21,999").length === 0 && has(price(498), /^Variants row 3: price must be at least ₹499/) &&
    has(price(25000), /^Variants row 3: price cannot be more than the MRP/) && [0, -5, "free", "#REF!"].every((p) => has(price(p), /Variants row 3: Price must be a number above 0/)), price(498).join());
  check(`VA21 at most ${MAX_VARIANTS_PER_PRODUCT} variants per product`,
    vErrors(Array.from({ length: MAX_VARIANTS_PER_PRODUCT }, (_, i) => black(`S${i}`))).length === 0 &&
    has(vErrors(Array.from({ length: MAX_VARIANTS_PER_PRODUCT + 1 }, (_, i) => black(`S${i}`))), /At most 100 variants/));

  // ---- a later edit ----
  // What VariantSelector's addVariant does in categories that aren't
  // Colour/Shade + Size: one more variant, with a value for EVERY option.
  const addInEdit = (variants: ReturnType<typeof withVariantIds>, values: string[]) =>
    [...variants, { id: "added-in-edit", attributes: Object.fromEntries(variantFieldsFor(idsOf(MOBILES)).map((f, i) => [f.name, values[i]])), stock: 3, price: 0 }];
  /** The variants a customer can still choose, as the product page resolves them. */
  const choosable = (variants: ReturnType<typeof withVariantIds>) => variants.filter((v) => resolveVariant(variants, v.attributes)?.id === v.id).length;
  const phoneFile = file([{ ...P1, categoryPath: MOBILES, mrp: 24999, sellingPrice: 19999 }],
    [galaxy("8 GB", "128 GB", { Stock: 5 }), galaxy("8 GB", "256 GB", { Stock: 7 })].map((v) => ({ "Product Ref": "P1", ...v })));
  const imported = phoneFile.ok ? withVariantIds(phoneFile.drafts[0].product.variants) : [];
  const edited = addInEdit(imported, ["12 GB", "256 GB", "Black"]);
  // The same edit on the variants B1 accepted, to show this check finds it.
  const onlyStorage = ["128 GB", "256 GB"].map((Storage, i) => ({ id: `old-${i}`, attributes: { Storage } as Record<string, string>, stock: 1, price: 0 }));
  check("VA26 after a variant is added in Edit, every imported phone variant can still be chosen, and combinations that weren't listed still can't (with Storage alone, as B1 allowed, the imported ones couldn't)",
    imported.length === 2 && phoneFile.ok && phoneFile.drafts[0].product.stock === 12 && choosable(imported) === 2 && edited.length === 3 && choosable(edited) === 3 &&
    resolveVariant(edited, { RAM: "12 GB", Storage: "128 GB", Color: "Blue" }) === null &&
    choosable(onlyStorage) === 2 && choosable(addInEdit(onlyStorage, ["8 GB", "128 GB", "Black"])) === 1,
    JSON.stringify([choosable(imported), choosable(edited), choosable(addInEdit(onlyStorage, ["8 GB", "128 GB", "Black"]))]));

  // ---- every category, and older files ----
  const wrong = categoryPaths().filter((p) => {
    const fields = variantFieldsFor(idsOf(p.path));
    const variant = { "Product Ref": "P1", Stock: 2, ...Object.fromEntries(fields.map((f) => [optionLabel(f.name), f.values[0]])) };
    const f = draftsFromSheets([HEADERS, productLine({ ...P1, categoryPath: p.path })], [V_HEADERS, variantLine(variant)]);
    if (!f.ok) return true;
    const d = f.drafts[0];
    if (!fields.length) return !has(d.errors, /no variant options/);
    return d.errors.length > 0 || JSON.stringify((d.product.variants as any[])[0].attributes) !== JSON.stringify(Object.fromEntries(fields.map((x) => [x.name, x.values[0]])));
  });
  const optionsAt = (p: string) => variantFieldsFor(idsOf(p)).map((f) => f.name).join();
  check("VA22 every category accepts its own options, or no variants if it has none; the lookup matches the form (by id, then by name)",
    wrong.length === 0 && optionsAt(ROUND_NECK) === "Color,Size" && optionsAt(MOBILES) === "RAM,Storage,Color" && optionsAt(APPLIANCE) === "Color,Capacity" &&
    optionsAt("Electronics > Computers > Laptops") === "RAM,Storage,Processor" &&
    JSON.stringify(variantFieldsFor({ categoryId: "FASHION", subCategoryId: "FASHION_MEN", leafCategoryId: "FASHION_MEN_FOOTWEAR" })) === JSON.stringify(CATEGORY_VARIANTS.FOOTWEAR),
    wrong.slice(0, 3).map((p) => p.path).join(" | "));
  const PREVIOUS = HEADERS.filter((h) => h !== "Product Ref" && h !== "Specifications");
  const previousLine = BULK_COLUMNS.filter((c) => PREVIOUS.includes(c.header)).map((c) => (base as Cells)[c.key]);
  const previous = draftsFromSheets([PREVIOUS, previousLine], []);
  const codeFile = draftsFromSheets([PREVIOUS.map((h) => (h === "Category path *" ? "Category Code *" : h)), previousLine.map((v) => (v === ROUND_NECK ? "MEN_TSHIRT_ROUND_NECK" : v))], []);
  const codeVariants = draftsFromSheets([HEADERS.map((h) => (h === "Category path *" ? "Category Code" : h)), productLine({ ...P1, categoryPath: "MEN_TSHIRT_ROUND_NECK" })],
    [V_HEADERS, variantLine({ "Product Ref": "P1", ...black("S", 3) })]);
  check("VA23 older templates (16 columns, with Category path or Category Code) give the same simple product, and a Category Code file can also have variants",
    PREVIOUS.length === 16 && [previous, codeFile].every((f) => f.ok && f.drafts[0].errors.length === 0 && JSON.stringify(f.drafts[0].product) === JSON.stringify(draftFromRow(row()).product)) &&
    codeVariants.ok && codeVariants.drafts[0].errors.length === 0 && codeVariants.drafts[0].product.stock === 3);
  const twoColours = file([{ ...P1, sku: "" }, { productRef: "P2", stock: "", sku: "" }], [{ "Product Ref": "P1", ...black("S") }, { "Product Ref": "P2", Colour: "Blue", Size: "S", Stock: 1 }]);
  check("VA24 variants and specifications are not part of matching: the same details without a SKU are still one product",
    twoColours.ok && JSON.stringify([...blankSkuMatches(twoColours.drafts)]) === "[[2,[3]],[3,[2]]]" &&
    productFingerprint({ ...twoColours.drafts[0].product, specifications: { a: "b" } }) === productFingerprint(draftFromRow(row()).product));
  const dupSku = file([{}, { title: "Other" }], null);
  check("VA25 reading a whole file still flags repeated SKUs; number parsing for Bulk Edit is unchanged",
    dupSku.ok && dupSku.drafts.every((d) => has(d.errors, /is also used in row/)) && numberCell("₹1,299") === 1299 && numberCell("18%") === 18 && numberCell("x") === null);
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
  check("V5 tampered derived fields refused (category path, slug, minStock), and so are a variant id and non-text specifications",
    has(errs({ ...good, categoryId: "ELECTRONICS" }), /categoryId does not match/) && has(errs({ ...good, slug: "x" }), /slug does not match/) &&
    has(errs({ ...good, variants: [{ id: "v", price: 0, stock: 1 }] }), /Variant 1: these can't be set: id/) &&
    has(errs({ ...good, specifications: { a: 1 } }), /specifications must be names with text values/) && has(errs({ ...good, minStock: 0 }), /minStock does not match/));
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
  check("V11 the server still takes the category as its code only: paths and unknown codes are refused, and so is a categoryPath field",
    has(errs({ ...good, leafCategoryId: ROUND_NECK }), /not a YOMICO category/) && has(errs({ ...good, leafCategoryId: "NOPE" }), /not a YOMICO category/) &&
    has(errs({ ...good, categoryPath: ROUND_NECK }), /can't be set: categoryPath/) &&
    okRes.ok && JSON.stringify(categoryFieldsFor(resolveCategoryCode("MEN_TSHIRT_ROUND_NECK")!)) ===
      JSON.stringify({ categoryId: okRes.product.categoryId, subCategoryId: okRes.product.subCategoryId, leafCategoryId: okRes.product.leafCategoryId }));
  const sizes = SIZES.map(([Size, stock]) => ({ attributes: { Color: "Black", Size }, stock, price: 0 }));
  const shirt = { ...good, variants: sizes, stock: 43, specifications: { Fit: "Regular" } };
  const shirtRes = checkSubmittedBulkProduct(shirt, opts);
  const { stock: _stock, ...noStock } = shirt as any;
  const noStockRes = checkSubmittedBulkProduct(noStock, opts);
  check("V12 the server accepts and rebuilds page-built variants and specifications; a different stock is refused, and none means the total",
    shirtRes.ok && JSON.stringify(shirtRes.product) === JSON.stringify(shirt) && has(errs({ ...shirt, stock: 100 }), /is not the total/) &&
    noStockRes.ok && noStockRes.product.stock === 43, JSON.stringify(shirtRes));
  const one = (over: object) => errs({ ...shirt, stock: 1, variants: [{ attributes: { Color: "Black", Size: "S" }, stock: 1, price: 0, ...over }] });
  check("V13 forged variants are refused: ids, extra fields, wrong types, other options, own prices, two colours, repeats, too many, not a list",
    one({}).length === 0 && has(one({ id: "chosen" }), /can't be set: id/) && has(one({ sku: "x" }), /can't be set: sku/) && has(one({ stock: "1" }), /not valid/) &&
    has(one({ stock: -1 }), /whole number/) && has(one({ stock: 1e300 }), /whole number/) && has(one({ price: null }), /not valid/) && has(one({ price: 1 }), /leave Price blank/) &&
    has(one({ attributes: { Color: "Black", Size: 7 } }), /not valid/) && has(one({ attributes: {} }), /not valid/) && has(one({ attributes: [] }), /not valid/) &&
    has(one({ attributes: JSON.parse('{"Color":"Black","Size":"S","__proto__":"x"}') }), /doesn't use __proto__/) &&
    has(one({ attributes: { Color: "Black" } }), /Size is required/) && has(one({ attributes: { Color: "Black", Size: "S", RAM: "8 GB" } }), /doesn't use RAM/) &&
    has(errs({ ...shirt, variants: [sizes[0], { ...sizes[1], attributes: { Color: "Blue", Size: "M" } }] }), /Only one colour/) &&
    has(errs({ ...shirt, variants: [sizes[0], sizes[0]] }), /Variant 2: Black \/ S is already in Variant 1/) &&
    has(errs({ ...shirt, variants: Array(5000).fill(sizes[0]) }), /At most 100/) && has(errs({ ...shirt, variants: [null] }), /Variant 1 is not valid/) &&
    ["x", {}, null].every((variants) => has(errs({ ...shirt, variants }), /must be a list/)));
  const phone = { ...good, ...idsOf(MOBILES), mrp: 24999, sellingPrice: 19999, stock: 1, variants: [{ attributes: { RAM: "8 GB", Storage: "128 GB", Color: "Blue" }, stock: 1, price: 21999 }] };
  const phonePrice = (price: number) => errs({ ...phone, variants: [{ ...phone.variants[0], price }] });
  check("V14 the ₹499–MRP policy applies to submitted variant prices where a variant may have its own; 0 = product price",
    phonePrice(21999).length === 0 && phonePrice(0).length === 0 && has(phonePrice(100), /Variant 1: price must be at least ₹499/) &&
    has(phonePrice(30000), /more than the MRP/) && has(phonePrice(-1), /above 0/));
  const accepted = categoryPaths().flatMap((p) => {
    const fields = variantFieldsFor(idsOf(p.path));
    const missing = (name: string) => `${optionLabel(name)} is required`;
    return fields.filter((left) => {
      const kept = fields.filter((f) => f !== left);
      const sheet = draftsFromSheets([HEADERS, productLine({ ...P1, categoryPath: p.path })],
        [V_HEADERS, variantLine({ "Product Ref": "P1", Stock: 1, ...Object.fromEntries(kept.map((f) => [optionLabel(f.name), f.values[0]])) })]);
      const server = (attributes: Cells) => errs({ ...good, ...idsOf(p.path), stock: 1, variants: [{ attributes, stock: 1, price: 0 }] });
      const attributes = Object.fromEntries(kept.map((f) => [f.name, f.values[0]]));
      return !sheet.ok || !sheet.drafts[0].errors.some((e) => e.includes(missing(left.name))) ||
        !server({ ...attributes, [left.name]: " " }).some((e) => e.includes(missing(left.name))) ||
        server({ ...attributes, [left.name]: left.values[0] }).length > 0 ||
        !server(attributes).some((e) => e.includes(kept.length ? missing(left.name) : "not valid"));
    }).map((left) => `${p.path}: ${left.name}`);
  });
  check("V16 in every category, a variant with any one option missing or blank is refused in the sheet and by the server; with all of them it is accepted",
    accepted.length === 0, accepted.slice(0, 3).join(" | "));
  const kurti = (specifications: unknown) => errs({ ...good, ...idsOf(KURTIS), specifications });
  check("V15 forged specifications are refused: wrong shape or types, unknown fields or choices, unsafe names, repeats, and a productRef field",
    kurti({ material: "Cotton" }).length === 0 && has(kurti({ madeUp: "x" }), /has no "madeUp"/) && has(kurti({ material: "Gold" }), /not a choice/) &&
    has(kurti({ material: "Cotton", Material: "Silk" }), /more than once/) && [null, [], "a", { a: { b: 1 } }].every((s) => has(kurti(s), /must be names with text values/)) &&
    has(errs({ ...good, specifications: JSON.parse('{"__proto__":"x"}') }), /must start with a letter/) && has(errs({ ...good, productRef: "P1" }), /can't be set: productRef/));
  check("V9 not an object -> refused", has(errs(null), /missing/) && has(errs([good]), /missing/));
}

console.log(`\n${pass}/${pass + fail} bulk-upload checks passed`);
process.exit(fail === 0 ? 0 : 1);
