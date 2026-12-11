// The seller GSTIN shown on an invoice — read ONLY from the order's immutable
// tax snapshot (orders.taxSnapshot.sellers, frozen at confirmation by
// app/api/confirm-order), never from the seller's current, editable tax
// profile. A seller who later edits or loses their GST approval cannot change
// an invoice already issued, and an invoice never shows a GSTIN the seller
// had not had approved when the order was confirmed.
//
// Shown only when the snapshot itself recorded the seller's GST as
// ADMIN-APPROVED (gstEvidence.status "approved", PR #24) and the GSTIN is
// well-formed. Everything else — a legacy snapshot from before the approval
// evidence existed, an order with no snapshot, an unapproved / unregistered
// seller — returns null, and the invoice shows "-" exactly as it always has.
//
// Pure and client-safe (used by the customer, seller and admin invoice pages
// and the seller order view API).

import { isValidGstin } from "@/lib/sellerTax";

type Doc = Record<string, unknown>;

function sellersOf(order: Doc | null | undefined): Record<string, Doc> {
  const s = (order?.taxSnapshot as Doc | null | undefined)?.sellers;
  return s && typeof s === "object" ? (s as Record<string, Doc>) : {};
}

/**
 * The approved GSTIN frozen for `vendorId` on this order, or null.
 *
 * Without a vendorId (the customer / admin invoice, which has one "Sold by"
 * block) it answers only for a SINGLE-seller order: a multi-seller order has
 * several suppliers, and naming one GSTIN for all of them would be wrong, so
 * it returns null there.
 */
export function invoiceSellerGstin(order: Doc | null | undefined, vendorId?: string | null): string | null {
  const sellers = sellersOf(order);
  let id = typeof vendorId === "string" && vendorId ? vendorId : null;
  if (!id) {
    const fromOrder = Array.isArray(order?.vendorIds)
      ? [...new Set((order!.vendorIds as unknown[]).filter((v): v is string => typeof v === "string" && !!v))]
      : [];
    const keys = Object.keys(sellers);
    const candidates = fromOrder.length > 0 ? fromOrder : keys;
    if (candidates.length !== 1) return null;
    id = candidates[0];
  }
  const entry = sellers[id];
  if (!entry || typeof entry !== "object") return null;
  const evidence = entry.gstEvidence as Doc | null | undefined;
  if (!evidence || evidence.status !== "approved") return null;
  const gstin = typeof entry.gstin === "string" ? entry.gstin.trim().toUpperCase() : "";
  if (!isValidGstin(gstin)) return null;
  // The approved GSTIN recorded in the evidence must be the one on the entry.
  if (typeof evidence.gstin === "string" && evidence.gstin.trim().toUpperCase() !== gstin) return null;
  return gstin;
}
