// ==========================================
// YOMICO Marketplace
// lib/products/variantMatrix.ts
// ==========================================
//
// Variant Matrix (V1) — manage every variant of ONE product in a grid: price
// and stock per variant, add variants (one at a time or every missing
// combination of the values you list), remove variants. Shared by the seller
// page (app/seller/products/variants/[id]) and the server route
// (app/api/seller/product-variants), which is the enforcement.
//
// Uses the existing variant shape exactly — { id, attributes, stock, price }
// with price 0 meaning "use the product's selling price"
// (lib/products/variantSelection.ts effectiveVariantPrice) — and the existing
// stock model (lib/products/inventory.ts, Strategy 1): each variant's stock is
// authoritative and product.stock is their sum. The money rules, the ₹499 /
// MRP policy for priced variants and the re-review of a live product whose
// variants are added or removed are NOT re-implemented here: the route runs
// the shared seller edit (lib/products/sellerProductUpdate.ts).
//
// Safety rules specific to the grid:
//   - an existing variant keeps its id AND its attributes (orders, carts and
//     returns refer to it); to change what a variant is, remove it and add a
//     new one;
//   - every variant varies on the same dimensions, with non-empty values, and
//     no two variants are the same combination;
//   - the grid is saved against the variants it was opened with: if an order
//     (or another edit) changed them meanwhile, the save is refused instead of
//     overwriting live stock.
//
// Dependency-free apart from shared pure modules.

import { CATEGORY_VARIANTS } from "@/lib/catalog/categoryVariants";
import { findNodeById } from "@/lib/catalog/categoryUtils";
import { hasStockBearingVariants } from "@/lib/products/inventory";
import { stableStringify } from "@/lib/products/sellerProductFields";
import { variantDimensions } from "@/lib/products/variantSelection";

export const MAX_VARIANTS = 100;
export const MAX_DIMENSIONS = 4;
export const MAX_VALUE_LENGTH = 60;

export type MatrixVariant = { id: string; attributes: Record<string, string>; stock: number; price: number };
/** A grid row as submitted: no id = a new variant (the server assigns one). */
export type MatrixRow = { id?: string; attributes: Record<string, string>; stock: unknown; price: unknown };
/** What the grid was opened with — sent back so a stale save is refused. */
export type MatrixBase = { variants: unknown; stock: unknown };

type ProductLike = {
  categoryId?: unknown; subCategoryId?: unknown; leafCategoryId?: unknown;
  variants?: unknown; stock?: unknown;
};

const str = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * The variant dimensions the product's category offers (e.g. Color + Size),
 * resolved the same way the product form's VariantSelector does: the most
 * specific category first, by id, then by the node's name.
 */
export function categoryVariantFields(product: ProductLike): { name: string; values: string[] }[] {
  const resolve = (id: string) => {
    if (!id) return undefined;
    const direct = CATEGORY_VARIANTS[id.toUpperCase()];
    if (direct) return direct;
    const node = findNodeById(id);
    return node ? CATEGORY_VARIANTS[node.name.toUpperCase()] : undefined;
  };
  const fields = resolve(str(product.leafCategoryId)) || resolve(str(product.subCategoryId)) || resolve(str(product.categoryId)) || [];
  return fields.map((f) => ({ name: f.name, values: [...(f.values || [])] }));
}

/** Whether the grid can manage this product's variants, and why not. */
export function matrixSupport(product: ProductLike): { ok: true } | { ok: false; reason: string } {
  const variants = product.variants;
  if (Array.isArray(variants) && variants.length > 0 && !hasStockBearingVariants(variants)) {
    return { ok: false, reason: "This product's options use an older format and can't be managed in the grid. Use Edit instead." };
  }
  const dims = matrixDimensions(product);
  if (dims.length === 0) {
    return { ok: false, reason: "This product's category has no variant options (such as size or colour)." };
  }
  // Every stored variant must have a value for every dimension, or the grid
  // could never save it (its options are fixed). Such products stay on Edit.
  if (storedMatrixVariants(product).some((v) => dims.some((d) => !(v.attributes[d] || "").trim()))) {
    return { ok: false, reason: "Some of this product's variants are missing an option value, so they can't be managed in the grid. Use Edit instead." };
  }
  return { ok: true };
}

/**
 * The dimensions the grid shows: the ones the product's variants already use
 * (all of them, so an existing product is never re-shaped), else the
 * category's (at most MAX_DIMENSIONS).
 */
export function matrixDimensions(product: ProductLike): string[] {
  if (hasStockBearingVariants(product.variants)) return variantDimensions(product.variants as never);
  return categoryVariantFields(product).map((f) => f.name).slice(0, MAX_DIMENSIONS);
}

/** The product's stored variants in grid form. */
export function storedMatrixVariants(product: ProductLike): MatrixVariant[] {
  if (!hasStockBearingVariants(product.variants)) return [];
  return (product.variants as Record<string, unknown>[])
    .filter((v) => v && typeof v.id === "string" && v.id)
    .map((v) => ({
      id: v.id as string,
      attributes: Object.fromEntries(
        Object.entries((v.attributes && typeof v.attributes === "object" ? v.attributes : {}) as Record<string, unknown>)
          .filter(([, val]) => typeof val === "string")
      ) as Record<string, string>,
      stock: Number(v.stock) || 0,
      price: Number(v.price) || 0,
    }));
}

/** The snapshot the grid is opened with (and saved against). */
export function matrixBase(product: ProductLike): MatrixBase {
  return { variants: product.variants ?? null, stock: product.stock ?? null };
}

/** True when the product still has exactly the variants and stock the grid was opened with. */
export function matchesBase(product: ProductLike, base: unknown): boolean {
  if (!base || typeof base !== "object") return false;
  const b = base as MatrixBase;
  return stableStringify(matrixBase(product)) === stableStringify({ variants: b.variants ?? null, stock: b.stock ?? null });
}

/** "Black / M" — the variant's values in dimension order. */
export function variantLabel(attributes: Record<string, string>, dims: string[]): string {
  return dims.map((d) => attributes[d] || "?").join(" / ");
}

const comboKey = (attributes: Record<string, string>, dims: string[]) =>
  JSON.stringify(dims.map((d) => (attributes[d] || "").trim().toLowerCase()));

/**
 * Every combination of the listed values (e.g. Color: Black, White × Size:
 * S, M, L -> 6), in order. Blank and repeated values are ignored.
 */
export function combinations(valuesByDimension: Record<string, string[]>, dims: string[]): Record<string, string>[] {
  let out: Record<string, string>[] = [{}];
  for (const d of dims) {
    const seen = new Set<string>();
    const values = (valuesByDimension[d] || []).map((v) => v.trim()).filter((v) => v && !seen.has(v.toLowerCase()) && seen.add(v.toLowerCase()));
    if (values.length === 0) return [];
    out = out.flatMap((partial) => values.map((v) => ({ ...partial, [d]: v })));
    if (out.length > MAX_VARIANTS) return out.slice(0, MAX_VARIANTS + 1);
  }
  return out;
}

/** The combinations not already present in `rows` (case-insensitive). */
export function missingCombinations(rows: { attributes: Record<string, string> }[], combos: Record<string, string>[], dims: string[]) {
  const have = new Set(rows.map((r) => comboKey(r.attributes, dims)));
  return combos.filter((c) => !have.has(comboKey(c, dims)));
}

// ------------------------------------------
// Validation (browser preview AND server enforcement)
// ------------------------------------------

export type MatrixValidation =
  | { ok: true; variants: (Omit<MatrixVariant, "id"> & { id?: string })[] }
  | { ok: false; errors: string[]; rowErrors: Record<number, string[]> };

/**
 * Checks the grid rows against the stored variants. `rowErrors` is keyed by
 * the row's index in `rows`. Price and stock must already be numbers here;
 * the ₹499 / MRP policy is applied afterwards by the shared seller edit.
 */
export function validateMatrix(stored: MatrixVariant[], rows: unknown, dims: string[]): MatrixValidation {
  const errors: string[] = [];
  const rowErrors: Record<number, string[]> = {};
  const add = (i: number, e: string) => { (rowErrors[i] ||= []).push(e); };

  if (!Array.isArray(rows)) return { ok: false, errors: ["No variants submitted."], rowErrors };
  if (rows.length === 0) errors.push("A product in the grid keeps at least one variant. To stop selling variants, use Edit.");
  if (rows.length > MAX_VARIANTS) errors.push(`At most ${MAX_VARIANTS} variants per product.`);
  if (dims.length === 0) errors.push("This product has no variant options.");

  const storedById = new Map(stored.map((v) => [v.id, v]));
  const seenIds = new Set<string>();
  const seenCombos = new Map<string, number>();
  const out: (Omit<MatrixVariant, "id"> & { id?: string })[] = [];

  rows.forEach((raw, i) => {
    const row = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const id = row.id === undefined || row.id === null || row.id === "" ? undefined : row.id;
    if (id !== undefined && typeof id !== "string") { add(i, "Variant id is not valid."); return; }
    const before = id ? storedById.get(id) : undefined;
    if (id && !before) add(i, "This variant no longer exists. Reload the page.");
    if (id && seenIds.has(id)) add(i, "This variant appears twice.");
    if (id) seenIds.add(id);

    // Attributes: exactly the product's dimensions, each a non-empty value.
    const attrsIn = (row.attributes && typeof row.attributes === "object" && !Array.isArray(row.attributes) ? row.attributes : {}) as Record<string, unknown>;
    const extra = Object.keys(attrsIn).filter((k) => !dims.includes(k));
    if (extra.length) add(i, `Unknown option: ${extra.join(", ")}.`);
    const attributes: Record<string, string> = {};
    for (const d of dims) {
      const v = attrsIn[d];
      const value = typeof v === "string" ? v.trim() : "";
      if (!value) add(i, `${d} is required.`);
      else if (value.length > MAX_VALUE_LENGTH) add(i, `${d} must be at most ${MAX_VALUE_LENGTH} characters.`);
      attributes[d] = value;
    }
    // An existing variant is what orders refer to: its options never change.
    if (before && stableStringify(before.attributes) !== stableStringify(attributes)) {
      add(i, "An existing variant's options can't be changed. Remove it and add a new variant instead.");
    }
    const key = comboKey(attributes, dims);
    if (dims.every((d) => attributes[d])) {
      if (seenCombos.has(key)) add(i, `${variantLabel(attributes, dims)} is listed more than once (also row ${seenCombos.get(key)! + 1}).`);
      else seenCombos.set(key, i);
    }

    const stock = row.stock;
    if (typeof stock !== "number" || !Number.isSafeInteger(stock) || stock < 0) add(i, "Stock must be a whole number of 0 or more.");
    const price = row.price;
    if (typeof price !== "number" || !Number.isFinite(price) || price < 0) add(i, "Price must be a number of 0 or more (0 = product price).");

    out.push({ ...(id ? { id } : {}), attributes, stock: Number(stock), price: Number(price) });
  });

  if (errors.length || Object.keys(rowErrors).length) return { ok: false, errors, rowErrors };
  return { ok: true, variants: out };
}

// ------------------------------------------
// What changed (shown before saving, returned after)
// ------------------------------------------

export type MatrixChange =
  | { kind: "added"; label: string; stock: number; price: number }
  | { kind: "removed"; label: string; stock: number }
  | { kind: "price" | "stock"; label: string; from: number; to: number };

export function diffMatrix(stored: MatrixVariant[], next: (Omit<MatrixVariant, "id"> & { id?: string })[], dims: string[]): MatrixChange[] {
  const changes: MatrixChange[] = [];
  const nextIds = new Set(next.map((v) => v.id).filter(Boolean));
  for (const v of next) {
    const label = variantLabel(v.attributes, dims);
    const before = v.id ? stored.find((s) => s.id === v.id) : undefined;
    if (!before) { changes.push({ kind: "added", label, stock: v.stock, price: v.price }); continue; }
    if (before.price !== v.price) changes.push({ kind: "price", label, from: before.price, to: v.price });
    if (before.stock !== v.stock) changes.push({ kind: "stock", label, from: before.stock, to: v.stock });
  }
  for (const s of stored) if (!nextIds.has(s.id)) changes.push({ kind: "removed", label: variantLabel(s.attributes, dims), stock: s.stock });
  return changes;
}

/** Adding or removing variants changes what was approved (existing re-review rule). */
export function changesVariantSet(changes: MatrixChange[]): boolean {
  return changes.some((c) => c.kind === "added" || c.kind === "removed");
}
