// SERVER-ONLY (firebase-admin). The ONE implementation of a seller's product
// edit, shared by app/api/seller/update-product (the product form) and
// app/api/seller/bulk-edit-products (Bulk Edit via Excel), so both apply the
// exact same rules in the same order:
//
//   - only fields that actually change are written; server-owned fields and
//     stored Timestamps are never written back;
//   - category is fixed once the product is approved (lib/products/
//     categoryLock.ts) — refused, not dropped;
//   - money is validated on the document as it will be AFTER the write
//     (lib/products/sellerProductValidation.ts), and the MRP / ₹499 pricing
//     policy whenever a price field changes;
//   - the discount is re-derived from MRP and selling price, never taken from
//     the browser;
//   - changing content an admin approved (or MRP) on an approved / legacy-live
//     product sends it back to "pending" review, hidden, with an admin
//     notification.
//
//   - Combo ("set") products (Stage 2 / 5A, ported here at integration):
//     the listing type is fixed and set contents are validated
//     (lib/products/setContents); a Combo's seller-declared tax information
//     (its own hsn / gstRate and every item's declaration) is PRIVATE — it
//     lives in productTaxPrivate/{id} and is never written onto the public
//     product; gstPercent cannot be set for a Combo (Fix 1); legacy public
//     copies are proven consistent first, then moved off the product in the
//     same transaction; an HSN / GST change is re-reviewed like content.
//     Every caller must pass the SellerEditContext (readSellerEditContext,
//     read inside its transaction) — a Combo is never planned without it.
//   - the seller's cost price is private (PR #20): it is written to
//     productPrivate/{id}, never to the public product.
//
// Ownership and the seller-account check stay with each caller (they read
// the product inside their own transaction and must refuse another seller's
// product before planning anything).

import { FieldValue, Timestamp, type DocumentReference, type Firestore, type Transaction } from "firebase-admin/firestore";
import { listingTypeOf, validateListingForUpdate } from "@/lib/products/setContents";
import {
  COMBO_PRIVATE_PRODUCT_FIELDS,
  COMBO_TAX_NEEDS_REVIEW_MESSAGE,
  PRODUCT_TAX_PRIVATE_COLLECTION,
  RE_REVIEW_COMBO_TAX,
  RE_REVIEW_ITEM_TAX,
  checkLegacyComboTax,
  classifyStoredProductTax,
  comboHsnInputError,
  legacyComboTaxOf,
  planComboTax,
  type ProductTaxPrivate,
} from "@/lib/products/comboTax";
import {
  deriveDiscountPercent,
  pricePolicyFieldsChanged,
  validateSellerProductMoney,
  validateSellerProductPricing,
} from "@/lib/products/sellerProductValidation";
import { reReviewFieldsChanged, stableStringify } from "@/lib/products/sellerProductFields";
import { isApprovedForSale } from "@/lib/products/visibility";
import {
  PRODUCT_CATEGORY_FIELDS,
  changedLockedCategoryFields,
  isCategoryLocked,
} from "@/lib/products/categoryLock";

// Never writable through a seller edit. active/approved/featured are admin
// moderation; vendorId/productNumber/createdAt are identity; the counters
// accrue only through their own guarded paths; updatedAt is stamped here.
export const SELLER_EDIT_SERVER_OWNED_FIELDS = new Set([
  "id",
  "productNumber",
  "vendorId",
  "approved",
  "featured",
  "active",
  "createdAt",
  "updatedAt",
  "sales",
  "rating",
  "reviewCount",
  "views",
  "wishlistCount",
  // Approval moderation — written only by the admin moderation route.
  "approvalStatus",
  "rejectionReason",
  "moderatedAt",
  "moderatedBy",
]);

/**
 * What a seller edit needs besides the product itself, read by the caller
 * INSIDE its transaction (before any write): the acting seller's verified uid,
 * one timestamp for the whole edit, and — for a Combo — its private tax
 * record and what state it is in:
 *
 *   "not-combo"  a single product (no private tax record is read)
 *   "absent"     no productTaxPrivate document (a pre-Stage-5A Combo):
 *                storedTax null, the legacy compatibility policy applies
 *   "valid"      a well-formed document: storedTax holds it
 *   "malformed"  a document exists but is incomplete or mistyped: storedTax
 *                null, and every edit is refused (409) — never treated as
 *                absent, never repaired (lib/products/comboTax
 *                classifyStoredProductTax)
 */
export type ComboTaxRecordState = "not-combo" | "absent" | "valid" | "malformed";
export type SellerEditContext = {
  sellerUid: string;
  now: Timestamp;
  storedTax: ProductTaxPrivate<Timestamp> | null;
  storedTaxState: ComboTaxRecordState;
};

/**
 * Reads the SellerEditContext for `existing` (the product read in `tx`).
 * `tx` null is only for a read-only PREVIEW (Bulk Edit "check"); every write
 * re-reads it inside its own transaction.
 */
export async function readSellerEditContext(
  tx: Transaction | null,
  db: Firestore,
  productId: string,
  existing: Record<string, unknown>,
  sellerUid: string
): Promise<SellerEditContext> {
  if (listingTypeOf(existing) !== "set") {
    return { sellerUid, now: Timestamp.now(), storedTax: null, storedTaxState: "not-combo" };
  }
  const taxRef = db.collection(PRODUCT_TAX_PRIVATE_COLLECTION).doc(productId);
  const snap = tx ? await tx.get(taxRef) : await taxRef.get();
  const record = classifyStoredProductTax<Timestamp>(snap.exists, snap.data());
  return {
    sellerUid,
    now: Timestamp.now(),
    storedTax: record.state === "valid" ? record.doc : null,
    storedTaxState: record.state,
  };
}

/** The Combo part of a plan: the private record to store and the public tax copies to remove. */
export type ComboEditWrite = {
  taxDoc: ProductTaxPrivate<Timestamp> | null;
  legacyPublicTaxFields: string[];
};

export type SellerEditPlan =
  | { ok: true; changes: Record<string, unknown>; reReview: string[]; now: Timestamp; combo: ComboEditWrite | null }
  | { ok: false; status: number; error: string; errors?: string[]; code?: string };

/**
 * What a seller edit of `existing` with `incoming` (already limited to seller
 * product fields) would write, or why it is refused. Pure: reads nothing,
 * writes nothing. `changes` empty means there is nothing to write.
 */
export function planSellerProductEdit(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
  ctx: SellerEditContext
): SellerEditPlan {
  // Stage 5A — a Combo's seller-declared tax information is PRIVATE
  // (lib/products/comboTax.ts): its own hsn / gstRate and every item's
  // declaration live in productTaxPrivate/{id} (ctx.storedTax, read by the
  // caller inside its transaction) and are rewritten in that same
  // transaction. They are taken out of the fields compared and written on
  // the public product, which never stores them for a Combo. A single
  // product is untouched by all of this.
  const isCombo = listingTypeOf(existing) === "set";
  // A Combo is planned only with a context that actually read its private
  // record ("absent" or "valid"). A record that exists but is malformed — or a
  // context that never read one — refuses the WHOLE edit before anything else
  // is looked at: nothing is written, the record is not repaired or completed,
  // and no legacy public tax field is removed. The seller sees the same
  // generic message as any other tax inconsistency (no values in it).
  if (isCombo && ctx.storedTaxState !== "absent" && ctx.storedTaxState !== "valid") {
    return { ok: false, status: 409, error: COMBO_TAX_NEEDS_REVIEW_MESSAGE, code: "COMBO_TAX_NEEDS_REVIEW" };
  }
  const storedTax = isCombo ? ctx.storedTax : null;
  const comboTaxInput: { hsn?: unknown; gstRate?: unknown } = {};
  let incomingFields = incoming;
  if (isCombo) {
    // Fix 1: gstPercent (a legacy mobile field the order lines copy) can never
    // be set for a Combo — re-sending the stored value unchanged is not an edit.
    if (incoming.gstPercent !== undefined && JSON.stringify(incoming.gstPercent) !== JSON.stringify(existing.gstPercent)) {
      return { ok: false, status: 400, error: "A Combo's GST rate is set with gstRate only.", code: "COMBO_TAX_FIELD_NOT_ALLOWED" };
    }
    if (incoming.hsn !== undefined && typeof incoming.hsn !== "string") {
      return { ok: false, status: 400, error: "The Combo's HSN code must be text." };
    }
    // A Combo-level HSN the seller CHANGES must be valid (4, 6 or 8 digits —
    // lib/products/comboTax.ts comboHsnInputError); an omitted or unchanged
    // one is kept as stored. Compared with the same base planComboTax uses.
    const comboHsnError = comboHsnInputError(
      incoming.hsn,
      storedTax?.combo.hsn ?? legacyComboTaxOf(existing)?.hsn ?? ""
    );
    if (comboHsnError) {
      return { ok: false, status: 400, error: comboHsnError, code: "COMBO_HSN_INVALID" };
    }
    comboTaxInput.hsn = incoming.hsn;
    comboTaxInput.gstRate = incoming.gstRate;
    incomingFields = { ...incoming };
    delete incomingFields.hsn;
    delete incomingFields.gstRate;

    // Every successful Combo edit removes the legacy public hsn / gstRate /
    // gstPercent / comboTaxReview (writeSellerProductEdit). Before anything is
    // written, prove those legacy values and any private record agree with
    // the authoritative Combo rate and belong to this seller; otherwise refuse
    // the whole edit (lib/products/comboTax.ts checkLegacyComboTax). The
    // reason is internal; the seller sees a message with no tax values in it.
    const legacyCheck = checkLegacyComboTax(existing, storedTax, ctx.sellerUid);
    if (!legacyCheck.ok) {
      return { ok: false, status: 409, error: COMBO_TAX_NEEDS_REVIEW_MESSAGE, code: "COMBO_TAX_NEEDS_REVIEW" };
    }
  }

  // Listing type and set contents (lib/products/setContents.ts): the listing
  // type is fixed at creation — it may be re-sent only unchanged and is never
  // written by an edit — and only a set may send contents, which must be
  // valid. Refused outright, like the category lock.
  const listing = validateListingForUpdate(existing, incoming, storedTax);
  if (!listing.ok) {
    return {
      ok: false,
      status: listing.status,
      error: listing.error,
      ...(listing.errors ? { errors: listing.errors } : {}),
      ...(listing.code ? { code: listing.code } : {}),
    };
  }

  // Only fields the seller actually changed are written. A field whose
  // stored value is a Firestore Timestamp is server-owned (it cannot
  // survive the JSON round trip intact), so it is never written back.
  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(incomingFields)) {
    if (SELLER_EDIT_SERVER_OWNED_FIELDS.has(key)) continue;
    if (value === undefined) continue;
    if (key === "listingType") continue; // validated unchanged above
    if (key === "setContents") {
      // Contents re-sent exactly as stored come back with no setContents (not
      // an edit, never re-validated, never written). Changed contents come
      // back validated and normalised; compared key-order-independently, so a
      // normalisation-only difference is not a change.
      if (listing.setContents !== undefined && stableStringify(existing.setContents) !== stableStringify(listing.setContents)) {
        changes.setContents = listing.setContents;
      }
      continue;
    }
    if (existing[key] instanceof Timestamp) continue;
    if (JSON.stringify(existing[key]) === JSON.stringify(value)) continue;
    changes[key] = value;
  }

  // Category is fixed once the product is approved (see
  // lib/products/categoryLock.ts; firestore.rules enforces the same rule on
  // direct SDK writes). Refused outright rather than silently dropped, so
  // the seller is told why their change did not apply.
  const lockedCategoryChanges = changedLockedCategoryFields(existing, changes);
  if (lockedCategoryChanges.length > 0) {
    return {
      ok: false,
      status: 403,
      error:
        "The category of an approved product can't be changed. Please contact YOMICO support to move it to another category.",
    };
  }
  // Anything left under a category key on a locked product is a no-op
  // (e.g. "" re-sent for a field the product never had) — never write it.
  if (isCategoryLocked(existing)) {
    for (const field of PRODUCT_CATEGORY_FIELDS) delete changes[field];
  }

  // The discount figure is never the browser's: it is re-derived below
  // from the resulting MRP and sellingPrice.
  delete changes.discount;

  // Validate the document as it will be AFTER this write. For a Combo the
  // GST rate checked is its (private) Combo-level declaration after this edit
  // — the same required, shared-list rule a single product meets.
  const comboGstRateAfter = isCombo
    ? comboTaxInput.gstRate !== undefined
      ? comboTaxInput.gstRate
      : storedTax?.combo.gstRate ?? legacyComboTaxOf(existing)?.gstRate ?? undefined
    : undefined;
  const after: Record<string, unknown> = {
    ...existing,
    ...changes,
    ...(isCombo ? { gstRate: comboGstRateAfter } : {}),
  };
  const validation = validateSellerProductMoney(after);
  if (!validation.ok) {
    return { ok: false, status: 400, error: validation.errors.join("\n"), errors: validation.errors };
  }
  // MRP / selling-price policy (F-10) whenever the edit touches a price
  // field (mrp, sellingPrice, price, variants). "Touches" is the exact
  // diff above — a price field that is SENT and differs from what is
  // stored is an intentional edit and is validated strictly (mrp 0,
  // negative, null or non-numeric is refused; nothing is normalized). A
  // stock- or content-only edit that does not send changed price fields
  // (ProductForm omits a legacy product's untouched ones —
  // lib/products/sellerProductEdit.ts) is not forced to reprice first.
  if (pricePolicyFieldsChanged(changes)) {
    const pricing = validateSellerProductPricing(after, {
      checkLegacyPrice: Object.prototype.hasOwnProperty.call(changes, "price"),
    });
    if (!pricing.ok) {
      return { ok: false, status: 400, error: pricing.errors.join("\n"), errors: pricing.errors };
    }
  }
  // Keep the stored discount equal to what MRP and price actually support
  // (0 when there is no valid MRP or no genuine discount).
  const discount = deriveDiscountPercent(after.mrp, after.sellingPrice);
  if (existing.discount !== discount) changes.discount = discount;

  // RE-REVIEW through the existing moderation model: changing content an
  // admin approved on an approved (or pre-approval legacy) product returns
  // it to "pending" — hidden until approved again. So does an MRP change
  // (the discount claim). Selling-price/stock/tax edits do not. A
  // pending or rejected product keeps its state (a rejected one
  // is resubmitted explicitly: app/api/seller/product-status).
  // Stage 5A: the Combo's private record after this edit. Unchanged item
  // declarations keep their status; whitespace-only HSN differences are not
  // changes. Any public copy left from before Stage 5A is removed from the
  // product in the same write (moved, value unchanged unless this edit
  // changes it).
  const comboPlan = isCombo
    ? planComboTax<Timestamp>({
        vendorId: ctx.sellerUid,
        existing: storedTax,
        legacy: legacyComboTaxOf(existing),
        comboInput: comboTaxInput,
        items: listing.itemTax,
        now: ctx.now,
        create: false,
      })
    : null;
  // A change to any HSN code or GST rate — an item's or the Combo's own — is
  // re-reviewed like content (Stage 5A policy); single products are judged
  // exactly as before.
  const reReview = isApprovedForSale(existing)
    ? [
        ...reReviewFieldsChanged(existing, { ...existing, ...changes }),
        ...(comboPlan?.itemTaxChanged ? [RE_REVIEW_ITEM_TAX] : []),
        ...(comboPlan?.comboChanged ? [RE_REVIEW_COMBO_TAX] : []),
      ]
    : [];
  const combo: ComboEditWrite | null = isCombo
    ? {
        taxDoc: comboPlan?.needsWrite ? comboPlan.doc : null,
        legacyPublicTaxFields: COMBO_PRIVATE_PRODUCT_FIELDS.filter((field) =>
          Object.prototype.hasOwnProperty.call(existing, field)
        ),
      }
    : null;
  return { ok: true, changes, reReview, now: ctx.now, combo };
}

/** Writes a planned edit inside `tx` (the caller has read `ref` in `tx`). */
export function writeSellerProductEdit(
  tx: Transaction,
  db: Firestore,
  ref: DocumentReference,
  existing: Record<string, unknown>,
  plan: { changes: Record<string, unknown>; reReview: string[]; now: Timestamp; combo: ComboEditWrite | null }
): void {
  const { changes: allChanges, reReview, now, combo } = plan;
  // The seller's cost price is private (products are publicly readable): it is
  // written to the productPrivate/{id} companion (readable only by the
  // product's own seller and admins). A legacy copy still on the public
  // document is moved there by ANY edit — value unchanged unless this edit
  // sets a new one — and removed from the product in the same transaction.
  // (Every writer that sets productPrivate.costPrice removes the public copy
  // in the same write, so a public copy is never newer than the private one.)
  const { costPrice: newCost, ...changes } = allChanges;
  const legacyPublicCost = Object.prototype.hasOwnProperty.call(existing, "costPrice");
  const costPrice = newCost !== undefined ? newCost : legacyPublicCost ? existing.costPrice : undefined;
  if (costPrice !== undefined && costPrice !== null) {
    tx.set(db.collection("productPrivate").doc(ref.id),
      { costPrice, vendorId: existing.vendorId ?? null, updatedAt: now }, { merge: true });
  }
  // Stage 5A: the Combo's private tax record, and the removal of any legacy
  // public tax copy, in this same transaction.
  if (combo?.taxDoc) {
    tx.set(db.collection(PRODUCT_TAX_PRIVATE_COLLECTION).doc(ref.id), combo.taxDoc);
  }
  const legacyPublicTaxDeletes = Object.fromEntries(
    (combo?.legacyPublicTaxFields ?? []).map((field) => [field, FieldValue.delete()])
  );
  tx.update(ref, {
    ...changes,
    ...legacyPublicTaxDeletes,
    ...(legacyPublicCost ? { costPrice: FieldValue.delete() } : {}),
    ...(reReview.length > 0
      ? {
          approvalStatus: "pending",
          approved: false,
          active: false,
          reReviewRequestedAt: now,
          reReviewFields: reReview,
        }
      : {}),
    updatedAt: now,
  });
  if (reReview.length > 0) {
    const title = typeof existing.title === "string" ? existing.title : "A product";
    tx.set(db.collection("notifications").doc(), {
      title: "Product edit needs review",
      message: `"${title}" was edited (${reReview.join(", ")}) and is waiting for review.`,
      role: "admin",
      type: "vendor",
      read: false,
      createdAt: now,
    });
  }
}
