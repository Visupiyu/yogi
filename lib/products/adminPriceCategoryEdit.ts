// ==========================================
// YOMICO Marketplace
// lib/products/adminPriceCategoryEdit.ts
// ==========================================
//
// Stage 6A closure (P1): the ONLY way an admin changes a product's chargeable
// prices or category — POST /api/admin/products/[id]/price-category. The
// admin browser can no longer write sellingPrice / price / variants (any
// product) or a Combo's categoryId directly (firestore.rules), because such a
// write could leave a product on sale below the ₹499 minimum or put a Combo
// in Grocery without approval ever re-checking it.
//
// Pure: given the product as read inside the route's transaction and the
// request body, decide what to write or why not.
//
//   - Editable: sellingPrice, price (legacy), variantPrices (one price per
//     EXISTING variant, 0 = "use the product price"; ids, stock and every
//     other variant field are kept), categoryId, subCategoryId,
//     leafCategoryId. Anything else is refused. mrp / discount are NOT
//     here: their admin path is unchanged (F-14). costPrice is private
//     (productPrivate, PR #20) and is never written on the product.
//   - A product that is on sale without another approval check — live, or
//     archived from live (the seller's restore puts it straight back on sale)
//     — must still meet checkApprovalRequirements AFTER the change, or the
//     change is refused whole. The rule is the moderation route's own; there
//     is no second definition of chargeable price.
//   - Any other product (pending, rejected, blocked) takes a well-formed change
//     as-is: approve / unblock re-check it before it can go on sale.
//   - Combo category hierarchy (Stage 6A final): a change to categoryId,
//     subCategoryId or leafCategoryId of a Combo must leave a hierarchy the
//     catalog tree confirms — categoryId a top-level category, subCategoryId
//     (if set) under it, leafCategoryId (if set) under subCategoryId (or
//     categoryId) — so a Grocery sub / leaf category cannot hide under another
//     top level. And a Combo is never MOVED into Grocery at any level, live or
//     not (the same rule the seller update path applies). Single products keep
//     their previous category behaviour (no tree check).
//   - Nothing is ever adjusted to make a request pass.

import {
  checkApprovalRequirements,
  APPROVAL_REQUIREMENTS_CODE,
  categoryLineageOf,
  comboHierarchyBlocked,
} from "./approvalRequirements";
import { COMBO_CATEGORY_BLOCKED_MESSAGE, listingTypeOf } from "./setContents";
import { isApprovedForSale, productModerationStatus } from "./visibility";

export const ADMIN_PRICE_CATEGORY_FIELDS = [
  "sellingPrice",
  "price",
  "variantPrices",
  "categoryId",
  "subCategoryId",
  "leafCategoryId",
] as const;

const MAX_ID_LENGTH = 100;

export type AdminPriceCategoryPlan =
  | { ok: true; changes: Record<string, unknown>; previous: Record<string, unknown>; checked: boolean }
  | { ok: false; status: 400 | 409; error: string; code?: string; errors?: string[] };

/**
 * On sale with no further approval check: live, or archived from live and
 * still approved (app/api/seller/product-status restores it to active
 * without re-approval).
 */
export function onSaleWithoutReapproval(product: unknown): boolean {
  const p = (product && typeof product === "object" ? product : {}) as Record<string, unknown>;
  const status = productModerationStatus(p);
  if (status === "live") return true;
  return status === "archived" && p.archivedFromStatus === "live" && isApprovedForSale(p);
}

const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const nonNegative = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

export function planAdminPriceCategoryEdit(product: unknown, body: unknown): AdminPriceCategoryPlan {
  const current = (product && typeof product === "object" ? product : {}) as Record<string, unknown>;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, status: 400, error: "Invalid request body." };
  }
  const input = body as Record<string, unknown>;
  const unknownKeys = Object.keys(input).filter((k) => !(ADMIN_PRICE_CATEGORY_FIELDS as readonly string[]).includes(k));
  if (unknownKeys.length > 0) {
    return { ok: false, status: 400, error: `These fields can't be changed here: ${unknownKeys.join(", ")}.` };
  }

  const errors: string[] = [];
  const changes: Record<string, unknown> = {};

  if ("sellingPrice" in input) {
    if (positive(input.sellingPrice)) changes.sellingPrice = input.sellingPrice;
    else errors.push("Selling price must be a number greater than zero.");
  }
  if ("price" in input) {
    if (positive(input.price)) changes.price = input.price;
    else errors.push("Price must be a number greater than zero.");
  }
  if ("variantPrices" in input) {
    const existing = Array.isArray(current.variants) ? current.variants : [];
    const prices = input.variantPrices;
    if (!Array.isArray(prices) || prices.length !== existing.length || existing.length === 0) {
      errors.push(`Variant prices must list one price for each of the product's ${existing.length} variant(s).`);
    } else {
      const bad = prices.findIndex((v) => !nonNegative(v));
      if (bad >= 0) errors.push(`Variant ${bad + 1}: price must be a number of zero or more.`);
      else {
        changes.variants = existing.map((v, i) =>
          v && typeof v === "object" && !Array.isArray(v) ? { ...(v as object), price: prices[i] } : v
        );
      }
    }
  }
  for (const key of ["categoryId", "subCategoryId", "leafCategoryId"] as const) {
    if (!(key in input)) continue;
    const v = input[key];
    const required = key === "categoryId";
    if (typeof v !== "string" || v.trim().length > MAX_ID_LENGTH || (required && v.trim() === "")) {
      errors.push(required ? "Category is required." : `${key} must be text.`);
    } else {
      changes[key] = v.trim();
    }
  }

  if (errors.length > 0) return { ok: false, status: 400, error: errors.join(" "), errors };
  if (Object.keys(changes).length === 0) return { ok: false, status: 400, error: "Nothing to change." };

  const hierarchyKeys = ["categoryId", "subCategoryId", "leafCategoryId"];
  if (listingTypeOf(current) === "set" && hierarchyKeys.some((k) => k in changes)) {
    const next = { ...current, ...changes };
    // Grocery first: comboCategoryBlocked is case / space-insensitive, the
    // tree lookup below is not.
    if (comboHierarchyBlocked(next) && !comboHierarchyBlocked(current)) {
      return { ok: false, status: 409, code: APPROVAL_REQUIREMENTS_CODE, errors: [COMBO_CATEGORY_BLOCKED_MESSAGE], error: COMBO_CATEGORY_BLOCKED_MESSAGE };
    }
    const problems = comboHierarchyProblems(next.categoryId, next.subCategoryId, next.leafCategoryId);
    if (problems.length > 0) {
      return {
        ok: false,
        status: 400,
        errors: problems,
        error: `This Combo's category can't be saved: ${problems.join(" ")} Send categoryId, subCategoryId and leafCategoryId together.`,
      };
    }
  }

  const previous: Record<string, unknown> = {};
  for (const key of Object.keys(changes)) previous[key] = current[key] ?? null;

  const checked = onSaleWithoutReapproval(current);
  if (checked) {
    const result = checkApprovalRequirements({ ...current, ...changes });
    if (!result.ok) {
      return {
        ok: false,
        status: 409,
        code: APPROVAL_REQUIREMENTS_CODE,
        errors: result.errors,
        error: `This change can't be saved while the product is on sale: ${result.errors.join(" ")}`,
      };
    }
  }
  return { ok: true, changes, previous, checked };
}

/** Why a Combo's (categoryId, subCategoryId, leafCategoryId) is not one the catalog tree confirms. */
export function comboHierarchyProblems(categoryId: unknown, subCategoryId: unknown, leafCategoryId: unknown): string[] {
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const cat = text(categoryId);
  const sub = text(subCategoryId);
  const leaf = text(leafCategoryId);
  const problems: string[] = [];
  const catLineage = categoryLineageOf(cat);
  if (catLineage.length !== 1) {
    problems.push(`Category "${cat}" is not a top-level catalog category.`);
    return problems;
  }
  if (sub) {
    const l = categoryLineageOf(sub);
    if (l.length < 2 || !l.includes(cat)) problems.push(`Sub-category "${sub}" is not under "${cat}".`);
  }
  if (leaf) {
    const parent = sub || cat;
    const l = categoryLineageOf(leaf);
    if (l.length < 2 || !l.slice(1).includes(parent)) problems.push(`Leaf category "${leaf}" is not under "${parent}".`);
  }
  return problems;
}
