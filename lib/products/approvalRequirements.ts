// ==========================================
// YOMICO Marketplace
// lib/products/approvalRequirements.ts
// ==========================================
//
// Stage 6A (P1 / P1B / P3): what a product must satisfy, as STORED, before an
// admin may put it on sale — by approving it (pending / rejected -> live) or
// by unblocking it (blocked -> live). Called by app/api/admin/products/[id]/
// moderation on the product snapshot read inside its transaction, so the
// check and the write see the same document. A failure refuses the action
// with 409 and nothing is written: the product stays pending, rejected or
// blocked exactly as it was.
//
// Every rule here is an EXISTING business rule, reused — nothing new:
//   - the ₹499 minimum (MIN_SELLING_PRICE, lib/products/sellerProductValidation)
//     on every price a customer can be charged: the product's base price
//     (productBasePrice, the price checkout uses) and each variant's
//     effective price (effectiveVariantPrice — a variant priced 0 uses the
//     base price). All products, single and Combo (P1B);
//   - Combo only: the temporary Grocery restriction (comboCategoryBlocked,
//     lib/products/setContents) — a single product in Grocery is unaffected.
//     Applied to the Combo's whole category hierarchy: categoryId, and the
//     top-level ancestor (catalog tree, parentId chain) of subCategoryId and
//     leafCategoryId, so a Grocery sub / leaf category under another top-level
//     id cannot slip a Combo into Grocery (Stage 6A final). Ids not in the
//     catalog tree cannot be classified and are judged on categoryId alone;
//   - Combo only: contents that can be ordered (validateSetContents, the same
//     check the order snapshot applies).
// This pure check reads no GST / HSN data (tax declarations are private and
// are not on the product document it receives). The moderation route ALSO
// requires, for a Combo only, a valid Combo-level HSN (4, 6 or 8 digits) read
// from its admin-only private tax record in the same transaction
// (lib/products/comboTax.ts comboHsnApprovalError). That checks the format
// of the seller's declaration only — GST classification review is not
// available, and YOMICO does not certify it.
//
// Pure and dependency-light so it can be unit-tested.

import { MIN_SELLING_PRICE } from "./sellerProductValidation";
import { productBasePrice } from "../pricing/priceRules";
import { effectiveVariantPrice } from "./variantSelection";
import {
  COMBO_CATEGORY_BLOCKED_MESSAGE,
  comboCategoryBlocked,
  listingTypeOf,
  validateSetContents,
} from "./setContents";
import { findNodeById } from "../catalog/categoryUtils";

const MAX_CATEGORY_DEPTH = 10;

/**
 * The id itself, then each parent up to the top level, following parentId in
 * the catalog tree. Empty for an id the tree does not know.
 */
export function categoryLineageOf(id: unknown): string[] {
  if (typeof id !== "string" || !id.trim()) return [];
  const lineage: string[] = [];
  let node = findNodeById(id.trim());
  while (node && lineage.length < MAX_CATEGORY_DEPTH && !lineage.includes(node.id)) {
    lineage.push(node.id);
    node = node.parentId ? findNodeById(node.parentId) : undefined;
  }
  return lineage;
}

/** A Combo whose category hierarchy (any level) is in a Combo-blocked category. */
export function comboHierarchyBlocked(product: unknown): boolean {
  const p = (product && typeof product === "object" ? product : {}) as Record<string, unknown>;
  if (comboCategoryBlocked(p.categoryId)) return true;
  return [p.subCategoryId, p.leafCategoryId].some((id) => {
    const lineage = categoryLineageOf(id);
    return lineage.length > 0 && comboCategoryBlocked(lineage[lineage.length - 1]);
  });
}

export const APPROVAL_REQUIREMENTS_CODE = "APPROVAL_REQUIREMENTS_NOT_MET";

export type ApprovalRequirementsResult = { ok: true } | { ok: false; errors: string[] };

/** The moderation actions that put a product (back) on sale. */
export function actionNeedsApprovalRequirements(action: unknown): boolean {
  return action === "approve" || action === "unblock";
}

export function checkApprovalRequirements(product: unknown): ApprovalRequirementsResult {
  const p = (product && typeof product === "object" ? product : {}) as Record<string, unknown>;
  const errors: string[] = [];
  const floor = MIN_SELLING_PRICE;
  const rupees = (n: number) => `₹${n}`;

  const base = productBasePrice(p);
  if (base < floor) {
    errors.push(
      base > 0
        ? `Selling price must be at least ${rupees(floor)} (it is ${rupees(base)}).`
        : `Selling price must be at least ${rupees(floor)} (no valid price is set).`
    );
  }
  if (Array.isArray(p.variants)) {
    p.variants.forEach((variant, index) => {
      const price = effectiveVariantPrice(base, variant);
      if (price < floor) {
        errors.push(`Variant ${index + 1} price must be at least ${rupees(floor)} (it is ${rupees(price)}).`);
      }
    });
  }

  if (listingTypeOf(p) === "set") {
    if (comboHierarchyBlocked(p)) errors.push(COMBO_CATEGORY_BLOCKED_MESSAGE);
    const contents = validateSetContents(p.setContents);
    if (!contents.ok) errors.push(...contents.errors.map((e) => `Combo contents: ${e}`));
  }

  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/** One-line admin message for a refusal (the toast shows `error`). */
export function approvalRequirementsMessage(action: "approve" | "unblock", errors: readonly string[]): string {
  const verb = action === "approve" ? "approved" : "unblocked";
  return `This product can't be ${verb} yet: ${errors.join(" ")}`;
}

// ---------------------------------------------------------------------------
// Stage 6A closure (P3) / final (B): approving AND unblocking also need the
// product's seller to be approved RIGHT NOW, judged by the one authoritative
// seller model
// (lib/sellerApproval readSellerApproval — the same verdict every order path
// uses, failing closed on a missing / mismatched / duplicated record or a
// disagreeing public mirror). Never inferred from the product or a public
// profile. Reject and block never need it.
// ---------------------------------------------------------------------------
export const SELLER_NOT_APPROVED_CODE = "SELLER_NOT_APPROVED";

export type SellerVerdictReason =
  | "ok"
  | "missing-uid"
  | "too-many-records"
  | "no-record"
  | "record-not-approved"
  | "mirror-not-approved";

/** The moderation actions that need the seller approved. */
export function actionNeedsApprovedSeller(action: unknown): action is "approve" | "unblock" {
  return action === "approve" || action === "unblock";
}

/** Admin-facing refusal for an approve / unblock whose seller is not approved. */
export function sellerNotApprovedMessage(action: "approve" | "unblock", reason: SellerVerdictReason): string {
  const head = `This product can't be ${action === "approve" ? "approved" : "unblocked"}:`;
  const verb = action === "approve" ? "approve" : "unblock";
  switch (reason) {
    case "missing-uid":
      return `${head} it has no seller on record.`;
    case "no-record":
      return `${head} no seller account matches its seller. Check the seller under Vendors.`;
    case "too-many-records":
      return `${head} its seller has too many seller records to check. Resolve the duplicate seller records first.`;
    default:
      return `${head} its seller is not approved. Approve the seller under Vendors first, then ${verb} the product.`;
  }
}
