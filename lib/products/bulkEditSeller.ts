// ==========================================
// YOMICO Marketplace
// lib/products/bulkEditSeller.ts
// ==========================================
//
// Bulk Edit's seller gate — "may this seller change their products right
// now?" — used by app/api/seller/bulk-edit-products:
//
//   - once per request, WITHOUT a transaction, before export / check / apply
//     does anything (a read-only answer; nothing is written); and
//   - again INSIDE every apply transaction, before that transaction reads the
//     product or writes anything, so the update commits only if the seller is
//     still approved at that moment. A block (or any status change) committed
//     between the request's first check and the transaction is seen by the
//     transaction's own read; one committed concurrently conflicts with the
//     transaction's reads, so Firestore retries it and the retry sees it.
//     The request-level answer is never relied on for a write.
//
// Two checks, both required (neither is loosened):
//   1. Bulk Edit's existing rule (lib/sellerBusinessServer findSellerVendor):
//      exactly ONE vendors record for this uid, and it is Approved — more than
//      one record is refused with its own message, as before.
//   2. The canonical seller check (lib/sellerApproval readSellerApproval, the
//      rule update-product and every order path use): every record for the
//      uid, the legacy vendors/{uid} document and the vendors_public mirror
//      must agree on Approved, failing closed.
//
// The uid is always the verified token's; never anything from the request body.

import type { Firestore, Transaction } from "firebase-admin/firestore";
import { findSellerVendor } from "@/lib/sellerBusinessServer";
import { readSellerApproval } from "@/lib/sellerApproval";

export const BULK_EDIT_DUPLICATE_SELLER = "Your seller account has more than one record. Please contact YOMICO support.";
export const BULK_EDIT_NO_SELLER = "No seller account found for this login.";
export const BULK_EDIT_SELLER_NOT_APPROVED = "Your seller account is not approved to change products.";

export type BulkEditSellerVerdict = { ok: true } | { ok: false; error: string };

export async function checkBulkEditSeller(db: Firestore, uid: string, tx?: Transaction): Promise<BulkEditSellerVerdict> {
  const lookup = await findSellerVendor(db, uid, tx);
  if (lookup.kind === "duplicate") return { ok: false, error: BULK_EDIT_DUPLICATE_SELLER };
  if (lookup.kind !== "ok") return { ok: false, error: BULK_EDIT_NO_SELLER };
  if ((lookup.data as { status?: unknown }).status !== "Approved") {
    return { ok: false, error: BULK_EDIT_SELLER_NOT_APPROVED };
  }
  const canonical = await readSellerApproval(db, uid, tx);
  if (!canonical.approved) {
    return { ok: false, error: canonical.reason === "no-record" ? BULK_EDIT_NO_SELLER : BULK_EDIT_SELLER_NOT_APPROVED };
  }
  return { ok: true };
}
