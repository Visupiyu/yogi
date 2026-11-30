// ==========================================
// YOMICO Marketplace
// lib/products/bulkUpload.ts
// ==========================================
//
// Bulk Product Upload (V1) — the ONE definition of the Excel template, how a
// sheet row becomes a product, and what makes a row valid. Shared by the
// seller page (app/seller/products/bulk-upload: early feedback, before any
// photo is uploaded) and the server route (app/api/seller/bulk-create-products:
// the enforcement). The browser check is a convenience; the server re-runs
// everything here and is the authority.
//
// A bulk row is one product, optionally with specifications (its
// Specifications cell, lib/products/bulkSpecifications.ts) and variants (rows
// of the Variants sheet with its Product Ref, lib/products/bulkVariants.ts).
// Both are stored as the product form stores them. Everything a row becomes
// is a field of lib/products/sellerProductFields.ts, and every money
// rule is the existing one (lib/products/sellerProductValidation.ts) — MRP
// mandatory, selling price within [₹499, MRP], GST slab, whole-unit stock.
// Server-owned fields (vendor identity, product number, variant ids,
// moderation, counters, timestamps) are never produced here.
//
// Dependency-free apart from shared pure modules: safe for the browser, the
// server route and plain-Node tests.

import { catalogTree } from "@/lib/catalog/catalogTree";
import { flattenTree } from "@/lib/catalog/categoryUtils";
import { MAX_RETURN_DAYS, MIN_RETURN_DAYS } from "@/lib/returnEligibility";
import { generateSlug } from "@/lib/products/helpers";
import { headerKey, isBlank, longText, nameKey, numberCell, text } from "@/lib/products/bulkCells";
import { specificationsFromCell, specificationsFromSubmitted, type SpecificationsResult } from "@/lib/products/bulkSpecifications";
import { VARIANTS_SHEET, checkVariants, linkVariantRows, refKey, variantRowsFromSheet, variantsFromSubmitted, type VariantsResult } from "@/lib/products/bulkVariants";
import { sumVariantStock } from "@/lib/products/inventory";
import {
  GST_SLABS,
  MIN_SELLING_PRICE,
  validateSellerProductMoney,
  validateSellerProductPricing,
} from "@/lib/products/sellerProductValidation";
import { unknownSellerProductFields } from "@/lib/products/sellerProductFields";

export { numberCell };

/** Most product rows one upload may carry (photos are uploaded per row). */
export const MAX_BULK_ROWS = 50;
/** The same limit as the single-product form. */
export const MAX_IMAGES_PER_PRODUCT = 5;
/** storage.rules products/{uid}/ accepts images under 5 MB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Defaults the single-product form starts every new product with. */
export const DEFAULT_RETURN_DAYS = 7;
const DEFAULT_MIN_STOCK = 5;
const DEFAULT_MAX_STOCK = 1000;

export const TEMPLATE_SHEET = "Products";
export const INSTRUCTIONS_SHEET = "Instructions";
export const CATEGORIES_SHEET = "Categories";
export const SPECIFICATIONS_SHEET = "Specification Guide";

export type BulkColumnKey =
  | "productRef" | "specifications"
  | "sku" | "title" | "shortTitle" | "description" | "brand" | "model" | "categoryPath"
  | "mrp" | "sellingPrice" | "stock" | "gstRate" | "hsn" | "returnDays" | "warranty"
  | "weight" | "imageFiles";

/**
 * What a row can hold: the template's columns, plus the Category Code column
 * of templates downloaded before Category path replaced it. Those files still
 * work, and the server also reads a submitted leafCategoryId as a code.
 */
export type BulkCellKey = BulkColumnKey | "categoryCode";

export type BulkColumn = {
  key: BulkColumnKey;
  header: string;
  /** Every product row must fill this cell. */
  required: boolean;
  /**
   * The column must be in the sheet although its cells may be blank. Without
   * this, a renamed SKU column would be ignored and every product would
   * silently get a generated SKU instead of the seller's own.
   */
  keepColumn?: boolean;
  help: string;
  example: string | number;
};

/** The template's columns, in order. Headers are matched case-insensitively. */
export const BULK_COLUMNS: readonly BulkColumn[] = [
  { key: "productRef", header: "Product Ref", required: false, help: `Only for a product with variants: a short name of your choice, e.g. P1. Use it for one product only, and repeat it on each of that product's rows on the "${VARIANTS_SHEET}" sheet. Leave it blank for a product without variants. It is not saved.`, example: "P1" },
  { key: "sku", header: "SKU (optional)", required: false, keepColumn: true, help: "Keep this column, but you may leave the cell blank and YOMICO creates the SKU (e.g. FAS-LUM-P000123). To use your own, enter a code you use for no other product (letters, numbers, - _ . /, up to 64 characters).", example: "TSHIRT-BLK-001" },
  { key: "title", header: "Product Name *", required: true, help: "Full product name shown on the product page (3–200 characters).", example: "Men's Cotton Round Neck T-Shirt" },
  { key: "shortTitle", header: "Short Title", required: false, help: "Optional short name for cards (up to 80 characters).", example: "Cotton T-Shirt" },
  { key: "description", header: "Description *", required: true, help: "Product description (up to 5000 characters).", example: "Soft 100% cotton t-shirt, regular fit." },
  { key: "brand", header: "Brand *", required: true, help: "Brand name.", example: "YourBrand" },
  { key: "model", header: "Model", required: false, help: "Optional model number or name.", example: "RN-01" },
  { key: "categoryPath", header: "Category path *", required: true, help: `The full path, copied from the "${CATEGORIES_SHEET}" sheet. Pick the most specific one that fits.`, example: "Fashion > Men > Clothing > Top Wear > T-Shirts > Round Neck" },
  { key: "specifications", header: "Specifications", required: false, help: `Optional. Write each one as Name: Value and put ; between them. If your category is on the "${SPECIFICATIONS_SHEET}" sheet, use its names and choices. Otherwise you can use your own names.`, example: "Material: Cotton; Pattern: Printed; Fit: Regular; Sleeve Type: Full Sleeve" },
  { key: "mrp", header: "MRP (₹) *", required: true, help: "Maximum retail price in rupees.", example: 999 },
  { key: "sellingPrice", header: "Selling Price (₹) *", required: true, help: `Your price in rupees, GST included. At least ₹${MIN_SELLING_PRICE} and not more than the MRP.`, example: 799 },
  { key: "stock", header: "Stock *", required: true, help: `Units available (whole number, 0 or more). If the product has variants, leave this cell blank: it becomes the total of their stock on the "${VARIANTS_SHEET}" sheet. If you fill it in, it must equal that total.`, example: 25 },
  { key: "gstRate", header: "GST Rate (%) *", required: true, help: `One of ${GST_SLABS.join(", ")}.`, example: 5 },
  { key: "hsn", header: "HSN Code", required: false, help: "Optional HSN/SAC code (4 to 8 digits).", example: "6109" },
  { key: "returnDays", header: "Return Days", required: false, help: `Return window in days, ${MIN_RETURN_DAYS}–${MAX_RETURN_DAYS}. Leave blank for ${DEFAULT_RETURN_DAYS}.`, example: 7 },
  { key: "warranty", header: "Warranty", required: false, help: "Optional, e.g. \"6 months\".", example: "" },
  { key: "weight", header: "Weight (kg)", required: false, help: "Optional shipping weight in kg.", example: 0.25 },
  { key: "imageFiles", header: "Image Files *", required: true, help: `File names of the photos you select on the upload page, separated by commas (1 to ${MAX_IMAGES_PER_PRODUCT}). The first is the main photo.`, example: "tshirt-black-1.jpg, tshirt-black-2.jpg" },
];

// ------------------------------------------
// Categories
// ------------------------------------------

type CatalogNodeLike = { id: string; name: string; level: number; parentId?: string; active?: boolean };

let catalogIndex: Map<string, CatalogNodeLike> | null = null;
function catalog(): Map<string, CatalogNodeLike> {
  if (!catalogIndex) {
    catalogIndex = new Map();
    // Rebuilt from each node's own parentId, exactly as the form's
    // CategorySelector does; a repeated id keeps its first node, as there.
    for (const node of flattenTree(catalogTree) as CatalogNodeLike[]) {
      if (node.active !== false && !catalogIndex.has(node.id)) catalogIndex.set(node.id, node);
    }
  }
  return catalogIndex;
}

/** The path of node ids from the top-level category to `code`, or null. */
export function resolveCategoryCode(code: string): string[] | null {
  const index = catalog();
  const start = index.get(code.trim().toUpperCase());
  if (!start) return null;
  const path: string[] = [];
  const seen = new Set<string>();
  let node: CatalogNodeLike | undefined = start;
  while (node && !seen.has(node.id)) {
    seen.add(node.id);
    path.unshift(node.id);
    node = node.parentId ? index.get(node.parentId) : undefined;
  }
  return path;
}

/** Every selectable category code with its readable path, for the template. */
export function categoryOptions(): { code: string; path: string }[] {
  const index = catalog();
  return [...index.values()].map((node) => ({
    code: node.id,
    path: (resolveCategoryCode(node.id) || [node.id]).map((id) => index.get(id)?.name || id).join(" > "),
  }));
}

const PATH_SEPARATOR = " > ";

/** A whole path as compared. No category name contains ">" or "→". */
const categoryPathKey = (path: string) => path.normalize("NFKC").split(/[>→]/).map(nameKey).join(">");

type CategoryPath = { path: string; code: string; mostSpecific: boolean };

let categoryPathList: CategoryPath[] | null = null;
/**
 * The full path of every active category, in catalog order. Unlike
 * categoryOptions this covers every NODE, not every id: "Jackets"
 * (WOMEN_JACKETS) is listed under both Western and Winter Wear, and a seller
 * may use either path. Both are the same code, so both store the same fields.
 */
export function categoryPaths(): readonly CategoryPath[] {
  if (!categoryPathList) {
    const index = catalog();
    const nodes = (flattenTree(catalogTree) as CatalogNodeLike[]).filter((n) => n.active !== false);
    const parents = new Set(nodes.map((n) => n.parentId));
    categoryPathList = nodes.map((node) => {
      const above = node.parentId ? resolveCategoryCode(node.parentId) || [] : [];
      return {
        path: [...above.map((id) => index.get(id)?.name || id), node.name].join(PATH_SEPARATOR),
        code: node.id,
        mostSpecific: !parents.has(node.id),
      };
    });
  }
  return categoryPathList;
}

let codeByPath: Map<string, string | null> | null = null;
/**
 * The category code for a full path, or null. The WHOLE path must match —
 * partial paths and category names alone never do (e.g. "Jeans" is six
 * categories) — and a path two categories shared would match neither.
 */
export function resolveCategoryPath(path: string): string | null {
  if (!codeByPath) {
    codeByPath = new Map();
    for (const p of categoryPaths()) {
      const key = categoryPathKey(p.path);
      codeByPath.set(key, codeByPath.has(key) && codeByPath.get(key) !== p.code ? null : p.code);
    }
  }
  return codeByPath.get(categoryPathKey(path)) ?? null;
}

/**
 * Up to three real paths to show for one that doesn't match: the category
 * whose code was typed, else categories with a similar last name, those
 * sharing the most names with it first. Only ever shown, never used.
 */
function suggestCategoryPaths(typed: string): string[] {
  const code = typed.toUpperCase();
  const byCode = categoryPaths().filter((p) => p.code === code);
  if (byCode.length) return byCode.map((p) => p.path);
  const names = categoryPathKey(typed).split(">").filter(Boolean);
  const last = names[names.length - 1] || "";
  if (last.length < 3) return [];
  return categoryPaths()
    .map((p) => ({ path: p.path, names: categoryPathKey(p.path).split(">") }))
    .filter((p) => {
      const name = p.names[p.names.length - 1];
      return name.startsWith(last) || last.startsWith(name);
    })
    .map((p) => ({ path: p.path, shared: p.names.filter((n) => names.includes(n)).length }))
    .sort((a, b) => b.shared - a.shared)
    .slice(0, 3)
    .map((p) => p.path);
}

/**
 * The form's category fields for a resolved path: categoryId is the top
 * level, subCategoryId the second, leafCategoryId the code the seller chose.
 */
export function categoryFieldsFor(path: string[]) {
  return {
    categoryId: path[0] || "",
    subCategoryId: path[1] || "",
    leafCategoryId: path[path.length - 1] || "",
  };
}

// ------------------------------------------
// Sheet -> rows
// ------------------------------------------

const HEADER_TO_KEY: Map<string, BulkCellKey> = new Map<string, BulkCellKey>([
  ...BULK_COLUMNS.map((c): [string, BulkCellKey] => [headerKey(c.header), c.key]),
  // Files made from an older template.
  [headerKey("Category Code"), "categoryCode"],
  // Otherwise these likely slips would silently drop what the seller typed.
  [headerKey("Specification"), "specifications"],
  [headerKey("Specs"), "specifications"],
]);

export type RawBulkRow = { rowNumber: number; cells: Partial<Record<BulkCellKey, unknown>> };

export type SheetParseResult =
  | { ok: true; rows: RawBulkRow[] }
  | { ok: false; error: string };

/**
 * The product rows of a sheet given as a matrix (first row = headers, as
 * SheetJS sheet_to_json(..., { header: 1 }) returns it). Completely empty rows
 * are skipped; rowNumber is the spreadsheet row the seller sees (header = 1).
 */
export function rowsFromSheet(matrix: unknown[][]): SheetParseResult {
  if (!Array.isArray(matrix) || matrix.length === 0) {
    return { ok: false, error: "The sheet is empty. Use the YOMICO template and add your products below the header row." };
  }
  const header = Array.isArray(matrix[0]) ? matrix[0] : [];
  const columnOf = new Map<BulkCellKey, number>();
  header.forEach((h, i) => {
    const key = HEADER_TO_KEY.get(headerKey(h));
    if (key && !columnOf.has(key)) columnOf.set(key, i);
  });
  for (const [key, name] of [["productRef", "Product Ref"], ["specifications", "Specifications"]] as const) {
    if (header.filter((h) => HEADER_TO_KEY.get(headerKey(h)) === key).length > 1) {
      return { ok: false, error: `This file has more than one ${name} column. Keep only one of them.` };
    }
  }
  if (columnOf.has("categoryPath") && columnOf.has("categoryCode")) {
    // They could disagree, and an approved product's category can't be changed.
    return { ok: false, error: "This file has both a Category path and a Category Code column. Keep only one of them." };
  }
  const missing = BULK_COLUMNS.filter(
    (c) => (c.required || c.keepColumn) && !columnOf.has(c.key) && !(c.key === "categoryPath" && columnOf.has("categoryCode"))
  );
  if (missing.length) {
    const names = missing.map((c) => c.header.replace(/ \*$| \(optional\)$/, "")).join(", ");
    const skuHint = missing.some((c) => c.key === "sku") ? " Keep the SKU column even if you leave its cells blank." : "";
    return { ok: false, error: `This file is missing required columns: ${names}. Download the template and keep its header row.${skuHint}` };
  }
  const rows: RawBulkRow[] = [];
  for (let r = 1; r < matrix.length; r++) {
    const line = Array.isArray(matrix[r]) ? matrix[r] : [];
    const cells: Partial<Record<BulkCellKey, unknown>> = {};
    for (const [key, i] of columnOf) cells[key] = line[i];
    if (Object.values(cells).every(isBlank)) continue;
    rows.push({ rowNumber: r + 1, cells });
  }
  if (rows.length === 0) {
    return { ok: false, error: "No products found. Add one product per row below the header row." };
  }
  if (rows.length > MAX_BULK_ROWS) {
    return { ok: false, error: `This file has ${rows.length} products. Upload at most ${MAX_BULK_ROWS} at a time — split it into smaller files.` };
  }
  return { ok: true, rows };
}

// ------------------------------------------
// Cell parsing (strict: nothing is guessed)
// ------------------------------------------

/** Normalised SKU used for duplicate detection (case and spaces ignored). */
export function normalizeSku(sku: unknown): string {
  return text(sku).toUpperCase();
}

/** One fingerprint field: Unicode (NFKC), case and whitespace differences ignored. */
function fingerprintPart(v: unknown): string {
  if (typeof v !== "string" && typeof v !== "number") return "";
  return String(v).normalize("NFKC").toLowerCase().normalize("NFKC").replace(/\s+/g, " ").trim();
}

/**
 * What identifies a product whose SKU cell is blank: title, brand, model and
 * leaf category — never price, stock, description, photos or the row number,
 * so changing those and uploading again is still the same product. "" when a
 * title, brand or category is missing (nothing to match on).
 *
 * FROZEN as "auto-v1": document ids are derived from this value
 * (lib/products/bulkUploadServer.ts autoSkuProductDocId). Changing the fields
 * or their normalisation would let files already uploaded create duplicates.
 */
export function productFingerprint(product: Record<string, unknown>): string {
  const title = fingerprintPart(product.title);
  const brand = fingerprintPart(product.brand);
  const model = fingerprintPart(product.model);
  const leafCategoryId = fingerprintPart(product.leafCategoryId);
  if (!title || !brand || !leafCategoryId) return "";
  // JSON, not a joined string: text can't shift between fields and still match.
  return JSON.stringify([title, brand, model, leafCategoryId]);
}

/** The image file names a row lists, in order, without duplicates. */
export function imageNamesOf(cell: unknown): string[] {
  const names = text(cell).split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
  const seen = new Set<string>();
  return names.filter((n) => {
    const k = n.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ------------------------------------------
// Row -> product
// ------------------------------------------

export type BulkRowDraft = {
  rowNumber: number;
  sku: string;
  title: string;
  imageNames: string[];
  /** The seller product fields this row becomes (images added at import). */
  product: Record<string, unknown>;
  errors: string[];
};

const SKU_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,63}$/;
const HSN_PATTERN = /^\d{4,8}$/;

type CategoryIds = ReturnType<typeof categoryFieldsFor>;

/** Where a row's specifications and variants come from: the sheets or a request. */
type RowDetails = {
  specifications: (category: CategoryIds) => SpecificationsResult;
  variants: (category: CategoryIds) => VariantsResult;
  /** The row is meant to have variants, so its stock is their total. */
  hasVariants: boolean;
  /** What to call the product's nth variant (from 0) in an error. */
  variantLabel: (index: number) => string;
};

/**
 * One row of the Products sheet, without any Variants rows, as a product
 * draft. Use draftsFromSheets for a whole file.
 */
export function draftFromRow(row: RawBulkRow): BulkRowDraft {
  return draftWithVariants(row, []);
}

function draftWithVariants(row: RawBulkRow, variantRows: Parameters<typeof checkVariants>[0]): BulkRowDraft {
  const ref = text(row.cells.productRef);
  return buildDraft(row, {
    specifications: (category) => specificationsFromCell(row.cells.specifications, category),
    variants: (category) =>
      ref && !variantRows.length
        ? { variants: [], errors: [`Product Ref "${ref.slice(0, 40)}" has no rows on the ${VARIANTS_SHEET} sheet. Add its variants there, or clear its Product Ref if it has none. A .csv file can't hold variants; use an Excel file (.xlsx).`] }
        : checkVariants(variantRows, category),
    hasVariants: ref !== "",
    variantLabel: (i) => variantRows[i].label,
  });
}

/**
 * Every product of a file, from its Products and Variants sheets as matrices
 * ([] = no Variants sheet). Refused whole when a sheet can't be understood or
 * a variant row belongs to no product; otherwise each draft has its own errors.
 */
export function draftsFromSheets(
  products: unknown[][],
  variants: unknown[][]
): { ok: true; drafts: BulkRowDraft[] } | { ok: false; error: string } {
  const parsed = rowsFromSheet(products);
  if (!parsed.ok) return parsed;
  const variantRows = variantRowsFromSheet(variants);
  if (!variantRows.ok) return variantRows;
  const refs = parsed.rows.map((r) => ({ rowNumber: r.rowNumber, ref: text(r.cells.productRef) }));
  const linked = linkVariantRows(refs, variantRows.rows);
  if (!linked.ok) return linked;

  const drafts = parsed.rows.map((row, i) => {
    const draft = draftWithVariants(row, linked.byProduct.get(row.rowNumber) || []);
    const { ref } = refs[i];
    const others = refs.filter((o) => ref && o.rowNumber !== row.rowNumber && refKey(o.ref) === refKey(ref)).map((o) => o.rowNumber);
    if (!others.length) return draft;
    return { ...draft, errors: [...draft.errors, `Product Ref "${ref.slice(0, 40)}" is also used in row ${others.join(", ")}. Give each product with variants its own Product Ref.`] };
  });
  return { ok: true, drafts: markDuplicateSkus(drafts) };
}

/**
 * One row as a product draft, with every problem found. Photos are not part
 * of the draft yet: the page uploads them and adds their URLs (withImages)
 * before import.
 */
function buildDraft(row: RawBulkRow, details: RowDetails): BulkRowDraft {
  const c = row.cells;
  const errors: string[] = [];

  const sku = text(c.sku);
  // Blank is allowed: the server generates the SKU when it creates the product.
  if (sku && !SKU_PATTERN.test(sku)) errors.push("SKU may only use letters, numbers and - _ . / (up to 64 characters).");

  const title = text(c.title);
  if (!title) errors.push("Product Name is required.");
  else if (title.length < 3 || title.length > 200) errors.push("Product Name must be 3 to 200 characters.");

  const shortTitle = text(c.shortTitle);
  if (shortTitle.length > 80) errors.push("Short Title must be at most 80 characters.");

  const description = longText(c.description);
  if (!description) errors.push("Description is required.");
  else if (description.length > 5000) errors.push("Description must be at most 5000 characters.");

  const brand = text(c.brand);
  if (!brand) errors.push("Brand is required.");
  else if (brand.length > 100) errors.push("Brand must be at most 100 characters.");

  const model = text(c.model);
  if (model.length > 100) errors.push("Model must be at most 100 characters.");

  // A Category path becomes the same code an older file states directly, so
  // everything after this — stored fields, matching, document ids — is the same.
  let path: string[] | null = null;
  if ("categoryPath" in c) {
    const categoryPath = text(c.categoryPath);
    const code = categoryPath ? resolveCategoryPath(categoryPath) : null;
    path = code ? resolveCategoryCode(code) : null;
    if (!categoryPath) errors.push("Category path is required.");
    else if (!path) {
      const suggestions = suggestCategoryPaths(categoryPath).map((s) => `"${s}"`);
      errors.push(
        `Category path "${categoryPath.slice(0, 150)}" is not a YOMICO category. Copy the full path from the ${CATEGORIES_SHEET} sheet.` +
          (suggestions.length ? ` Similar: ${suggestions.join(", ")}.` : "")
      );
    }
  } else {
    const categoryCode = text(c.categoryCode);
    path = categoryCode ? resolveCategoryCode(categoryCode) : null;
    if (!categoryCode) errors.push("Category Code is required.");
    else if (!path) errors.push(`Category Code "${categoryCode}" is not a YOMICO category. Use a code from the ${CATEGORIES_SHEET} sheet of the file you downloaded, or download the new template and use its Category path column.`);
  }

  const category = categoryFieldsFor(path || []);
  // Without a category there is nothing to check these against; its own
  // error is already reported.
  const specs = path ? details.specifications(category) : { specifications: {}, errors: [] };
  const { variants, errors: variantErrors } = path ? details.variants(category) : { variants: [], errors: [] };
  errors.push(...specs.errors, ...variantErrors);

  const numeric = (key: BulkColumnKey, label: string, required: boolean): number | undefined => {
    if (isBlank(c[key])) {
      if (required) errors.push(`${label} is required.`);
      return undefined;
    }
    const n = numberCell(c[key]);
    if (n === null) errors.push(`${label} must be a number.`);
    return n === null ? undefined : n;
  };
  const mrp = numeric("mrp", "MRP", true);
  const sellingPrice = numeric("sellingPrice", "Selling Price", true);
  // Variants own the stock, and the product's is their total, exactly as the
  // form stores it (lib/products/inventory.ts, Strategy 1). A different
  // number in the product's own cell is a conflict, so neither is chosen.
  const enteredStock = numeric("stock", "Stock", !details.hasVariants);
  let stock = enteredStock;
  if (variants.length && (isBlank(c.stock) || enteredStock !== undefined)) {
    stock = sumVariantStock(variants);
    if (enteredStock !== undefined && enteredStock !== stock) {
      errors.push(`Stock (${enteredStock}) is not the total of this product's variants (${stock}). Leave Stock blank to use the total, or correct the numbers.`);
    }
  }
  const gstRate = numeric("gstRate", "GST Rate", true);
  const returnDays = numeric("returnDays", "Return Days", false);
  const weight = numeric("weight", "Weight", false);
  if (weight !== undefined && (weight < 0 || weight > 1000)) errors.push("Weight must be between 0 and 1000 kg.");

  const hsn = text(c.hsn);
  if (hsn && !HSN_PATTERN.test(hsn)) errors.push("HSN Code must be 4 to 8 digits.");

  const warranty = text(c.warranty);
  if (warranty.length > 100) errors.push("Warranty must be at most 100 characters.");

  const imageNames = imageNamesOf(c.imageFiles);
  if (imageNames.length === 0) errors.push("Image Files is required: list at least one photo file name.");
  else if (imageNames.length > MAX_IMAGES_PER_PRODUCT) errors.push(`At most ${MAX_IMAGES_PER_PRODUCT} photos per product.`);

  // Exactly the fields the single-product form sends (the server adds each
  // variant's id).
  const product: Record<string, unknown> = {
    sku,
    slug: generateSlug(title),
    ...category,
    title,
    shortTitle,
    description,
    brand,
    model,
    mrp,
    sellingPrice,
    currency: "INR",
    hsn,
    gstRate,
    stock,
    minStock: DEFAULT_MIN_STOCK,
    maxStock: DEFAULT_MAX_STOCK,
    video: "",
    specifications: specs.specifications,
    variants,
    weight: weight ?? 0,
    length: 0,
    width: 0,
    height: 0,
    warranty,
    returnDays: returnDays ?? DEFAULT_RETURN_DAYS,
    metaTitle: "",
    metaDescription: "",
    keywords: [],
  };

  // The existing money rules, verbatim. Only reported when the values parsed
  // (a "must be a number" error is already there otherwise).
  if ([mrp, sellingPrice, stock, gstRate].every((v) => v !== undefined)) {
    // "Variant 2 price …" names the seller's own row instead.
    const named = (list: string[]) => list.map((e) => e.replace(/^Variant (\d+)/, (_, n) => `${details.variantLabel(Number(n) - 1)}:`));
    const money = validateSellerProductMoney(product);
    if (!money.ok) errors.push(...named(money.errors));
    const pricing = validateSellerProductPricing(product, { checkLegacyPrice: true });
    if (!pricing.ok) errors.push(...named(pricing.errors));
  } else if (returnDays !== undefined) {
    const money = validateSellerProductMoney({ ...product, sellingPrice: 1, stock: 0, gstRate: 0 });
    if (!money.ok) errors.push(...money.errors.filter((e) => /return days/i.test(e)));
  }

  return { rowNumber: row.rowNumber, sku, title, imageNames, product, errors: [...new Set(errors)] };
}

/** Flags every row whose SKU appears more than once in the same file. */
export function markDuplicateSkus(drafts: BulkRowDraft[]): BulkRowDraft[] {
  const rowsBySku = new Map<string, number[]>();
  for (const d of drafts) {
    const k = normalizeSku(d.sku);
    if (!k) continue;
    rowsBySku.set(k, [...(rowsBySku.get(k) || []), d.rowNumber]);
  }
  return drafts.map((d) => {
    const rows = rowsBySku.get(normalizeSku(d.sku)) || [];
    if (rows.length < 2) return d;
    const others = rows.filter((r) => r !== d.rowNumber).join(", ");
    return { ...d, errors: [...d.errors, `SKU "${d.sku}" is also used in row ${others}. Each SKU can be used only once.`] };
  });
}

/**
 * Blank-SKU rows that describe the same product as another row of the file
 * (with or without a SKU), mapped to those other rows. Nothing tells such rows
 * apart, so a blank one is not created. A row with its own SKU is never in the
 * result: the SKU says which product it is.
 */
export function blankSkuMatches(
  rows: readonly { rowNumber: number; sku: string; product: Record<string, unknown> }[]
): Map<number, number[]> {
  const prints = rows.map((r) => productFingerprint(r.product));
  const rowsByPrint = new Map<string, number[]>();
  rows.forEach((r, i) => {
    if (prints[i]) rowsByPrint.set(prints[i], [...(rowsByPrint.get(prints[i]) || []), r.rowNumber]);
  });
  const matches = new Map<number, number[]>();
  rows.forEach((r, i) => {
    if (normalizeSku(r.sku) || !prints[i]) return;
    const others = (rowsByPrint.get(prints[i]) || []).filter((n) => n !== r.rowNumber);
    if (others.length) matches.set(r.rowNumber, others);
  });
  return matches;
}

export function blankSkuMatchError(otherRows: number[]): string {
  return `Same name, brand, model and category as row ${otherRows.join(", ")}. If they are different products, give each one its own SKU; otherwise remove the extra row.`;
}

/** The draft's product with its uploaded photo URLs (first = main photo). */
export function withImages(product: Record<string, unknown>, imageUrls: string[]): Record<string, unknown> {
  return { ...product, thumbnail: imageUrls[0] || "", images: imageUrls };
}

// ------------------------------------------
// Server-side validation of a submitted product
// ------------------------------------------

export type ImageUrlPolicy = {
  /** The project's Storage bucket the photos must be in. */
  bucket: string;
  /** Local emulator only: also accept http://127.0.0.1:9199 URLs. */
  allowEmulator?: boolean;
};

/**
 * True when `url` is a Firebase Storage download URL for an object this
 * seller uploaded: the project's own bucket, under products/{uid}/ — the
 * path storage.rules lets only that seller create.
 */
export function isOwnProductImageUrl(url: unknown, uid: string, policy: ImageUrlPolicy): boolean {
  if (typeof url !== "string" || url.length > 2048 || !uid) return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  const prod = u.protocol === "https:" && u.hostname === "firebasestorage.googleapis.com" && !u.port;
  const emu = policy.allowEmulator === true && u.protocol === "http:" && u.hostname === "127.0.0.1" && u.port === "9199";
  if (!prod && !emu) return false;
  if (u.username || u.password) return false;
  const m = /^\/v0\/b\/([^/]+)\/o\/([^/]+)$/.exec(u.pathname);
  if (!m || decodeURIComponent(m[1]) !== policy.bucket) return false;
  let objectPath: string;
  try { objectPath = decodeURIComponent(m[2]); } catch { return false; }
  const prefix = `products/${uid}/`;
  const name = objectPath.slice(prefix.length);
  return objectPath.startsWith(prefix) && name.length > 0 && !name.includes("/") && name !== "." && name !== "..";
}

/** The keys a bulk product carries: the draft's fields plus its photos. */
export const BULK_PRODUCT_KEYS: readonly string[] = [
  ...Object.keys(draftFromRow({ rowNumber: 0, cells: {} }).product),
  "thumbnail",
  "images",
];

const BULK_TEXT_KEYS = ["sku", "title", "shortTitle", "description", "brand", "model", "leafCategoryId", "hsn", "warranty"] as const;
const BULK_NUMBER_KEYS = { mrp: "MRP", sellingPrice: "Selling Price", stock: "Stock", gstRate: "GST Rate", returnDays: "Return Days", weight: "Weight" } as const;

export type SubmittedBulkProduct =
  | { ok: true; product: Record<string, unknown> }
  | { ok: false; errors: string[] };

/**
 * A product as the route receives it, checked and REBUILT by the server: the
 * product that is stored is derived here from the submitted values with the
 * sheet's own rules (buildDraft), never the browser's object as sent. Only
 * the bulk product keys are accepted; text must be text and numbers numbers;
 * specifications and variants are checked against the category and rebuilt
 * (a variant id is refused — the route creates them), and with variants the
 * stock must be their total; the category / slug / fixed fields must be
 * exactly what the rules derive; and, when photos are required (import), 1–5 photos this seller
 * uploaded, the first one as the main photo.
 */
export function checkSubmittedBulkProduct(
  product: unknown,
  opts: { uid: string; requireImages: boolean; images: ImageUrlPolicy }
): SubmittedBulkProduct {
  if (!product || typeof product !== "object" || Array.isArray(product)) return { ok: false, errors: ["Product data is missing."] };
  const p = product as Record<string, unknown>;
  const errors: string[] = [];

  const notSeller = unknownSellerProductFields(p);
  const notBulk = Object.keys(p).filter((k) => !BULK_PRODUCT_KEYS.includes(k) && !notSeller.includes(k));
  if (notSeller.length) errors.push(`These product fields can't be set: ${notSeller.join(", ")}`);
  if (notBulk.length) errors.push(`Bulk upload does not set: ${notBulk.join(", ")}`);

  const cell = (key: string): string => {
    const v = p[key];
    if (v === undefined) return "";
    if (typeof v !== "string") { errors.push(`${key} must be text.`); return ""; }
    return v;
  };
  const num = (key: keyof typeof BULK_NUMBER_KEYS): unknown => {
    const v = p[key];
    if (v !== undefined && typeof v !== "number") { errors.push(`${BULK_NUMBER_KEYS[key]} must be a number.`); return undefined; }
    return v;
  };
  const cells: Partial<Record<BulkCellKey, unknown>> = {};
  for (const key of BULK_TEXT_KEYS) cells[key === "leafCategoryId" ? "categoryCode" : key] = cell(key);
  for (const key of Object.keys(BULK_NUMBER_KEYS) as (keyof typeof BULK_NUMBER_KEYS)[]) cells[key] = num(key);
  cells.imageFiles = "photos"; // photos are checked below, as URLs

  const re = buildDraft({ rowNumber: 0, cells }, {
    specifications: (category) => specificationsFromSubmitted(p.specifications, category),
    variants: (category) => variantsFromSubmitted(p.variants, category),
    hasVariants: Array.isArray(p.variants) && p.variants.length > 0,
    variantLabel: (i) => `Variant ${i + 1}`,
  });
  errors.push(...re.errors);

  // Everything else the browser sent must equal what the rules derive.
  for (const key of Object.keys(re.product)) {
    if ((BULK_TEXT_KEYS as readonly string[]).includes(key) || key in BULK_NUMBER_KEYS) continue;
    if (key === "specifications" || key === "variants") continue; // checked and rebuilt above
    if (p[key] !== undefined && stableJson(p[key]) !== stableJson(re.product[key])) {
      errors.push(`${key} does not match what bulk upload sets for this product.`);
    }
  }

  let imageUrls: string[] = [];
  const images = p.images;
  if (opts.requireImages || images !== undefined || p.thumbnail !== undefined) {
    if (!Array.isArray(images) || images.length === 0) errors.push("At least one photo is required.");
    else if (images.length > MAX_IMAGES_PER_PRODUCT) errors.push(`At most ${MAX_IMAGES_PER_PRODUCT} photos per product.`);
    else if (!images.every((u) => isOwnProductImageUrl(u, opts.uid, opts.images))) errors.push("Photos must be ones you uploaded on the bulk upload page.");
    else if (new Set(images).size !== images.length) errors.push("The same photo is listed twice.");
    else if (p.thumbnail !== images[0]) errors.push("The main photo must be the first photo.");
    else imageUrls = images as string[];
  }

  const unique = [...new Set(errors)];
  if (unique.length) return { ok: false, errors: unique };
  return { ok: true, product: imageUrls.length ? withImages(re.product, imageUrls) : re.product };
}

function stableJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`).join(",")}}`;
}

// ------------------------------------------
// Request / response shapes (route <-> page)
// ------------------------------------------

export type BulkMode = "check" | "import";
export type BulkRowRequest = { rowNumber: number; product: Record<string, unknown> };
export type BulkRowStatus = "ready" | "created" | "duplicate" | "error";
export type BulkRowResult = {
  rowNumber: number;
  /**
   * The product's SKU: the stored one for "created" and "duplicate" (for a
   * blank cell, the generated one), otherwise what the row says ("" = blank).
   */
  sku: string;
  status: BulkRowStatus;
  /** "created" and "duplicate": the new or already existing product. */
  productId?: string;
  productNumber?: string;
  /** "duplicate": why the row is skipped, for the seller. */
  message?: string;
  errors?: string[];
};
export type BulkResponse = {
  mode: BulkMode;
  results: BulkRowResult[];
  summary: Record<BulkRowStatus, number>;
};

/** Why a row that is already one of the seller's products is skipped. */
export function duplicateMessage(blankSku: boolean): string {
  return blankSku
    ? "Already in your products — skipped. Rows without a SKU are matched by name, brand, model and category. If this is a different product, give it its own SKU."
    : "Already in your products — skipped.";
}

/** The result line shown after an import. */
export function importSummaryMessage(summary: Record<BulkRowStatus, number>): string {
  const products = (n: number) => `${n} product${n === 1 ? "" : "s"}`;
  const parts = [
    summary.created ? `${products(summary.created)} added and sent to YOMICO for review.` : "No new products were added.",
  ];
  if (summary.duplicate) {
    parts.push(`${products(summary.duplicate)} ${summary.duplicate === 1 ? "was" : "were"} already in your products and skipped.`);
  }
  if (summary.error) parts.push(`${summary.error} could not be added — see the list below.`);
  return parts.join(" ");
}

export function summarize(results: BulkRowResult[]): Record<BulkRowStatus, number> {
  const s: Record<BulkRowStatus, number> = { ready: 0, created: 0, duplicate: 0, error: 0 };
  for (const r of results) s[r.status]++;
  return s;
}
