// ==========================================
// YOMICO Marketplace
// lib/sellerOrders/bulkAccept.ts
// ==========================================
//
// Bulk Order Processing (V1) — "Accept" several orders at once.
//
// The ONE bulk action is the existing seller step Confirmed -> Packed (shown
// to sellers as "MARK ACCEPT" / "Accept", lib/itemFulfilment.ts labels). It
// is the only seller transition that is always the seller's own: the next
// one, Shipped ("Ready for Delivery"), is owned by the delivery company's
// pickup scan whenever a Delivery Engine job covers the shipment, and is
// refused for a seller then. Accepting an order accepts every one of THIS
// seller's items still at Confirmed; each item goes through the existing
// single-item transaction (lib/sellerFulfilmentServer.ts advanceSellerItem),
// so every existing rule and the audit entry apply per item.
//
// Dependency-free: shared by the Seller Orders page and the server route
// (app/api/seller/bulk-accept-orders), which is the enforcement.

/** Most orders one bulk request may carry. */
export const BULK_ACCEPT_MAX = 50;

/** The stage a bulk accept moves FROM, and TO. */
export const BULK_ACCEPT_FROM = "Confirmed";
export const BULK_ACCEPT_TO = "Packed";

type RecordLike = { itemFulfilment?: unknown } | null | undefined;

/** This record's item keys still at Confirmed (the ones an accept would move). */
export function acceptableItemKeys(record: RecordLike): string[] {
  const map = record?.itemFulfilment;
  if (!map || typeof map !== "object" || Array.isArray(map)) return [];
  return Object.entries(map as Record<string, { status?: unknown } | null>)
    .filter(([, entry]) => entry?.status === BULK_ACCEPT_FROM)
    .map(([key]) => key)
    .sort();
}

/**
 * Whether the page offers the order for bulk accept, and if not, why.
 * `orderStatus` is the parent order's status from the seller-scoped view
 * (a cancelled order keeps its items' stages on the seller record).
 * Display only — the server re-decides everything.
 */
export function bulkAcceptEligibility(record: RecordLike, orderStatus: string | null | undefined): { ok: true; items: number } | { ok: false; reason: string } {
  if (orderStatus === "Cancelled") return { ok: false, reason: "Cancelled" };
  const items = acceptableItemKeys(record).length;
  return items > 0 ? { ok: true, items } : { ok: false, reason: "Already accepted" };
}

/** The order ids a bulk request may carry: unique, well-formed, at most BULK_ACCEPT_MAX. */
export function validateBulkOrderIds(value: unknown): { ok: true; orderIds: string[] } | { ok: false; error: string } {
  if (!Array.isArray(value) || value.length === 0) return { ok: false, error: "Select at least one order." };
  if (value.length > BULK_ACCEPT_MAX) return { ok: false, error: `Accept at most ${BULK_ACCEPT_MAX} orders at a time.` };
  const ids: string[] = [];
  for (const v of value) {
    if (typeof v !== "string" || !v.trim() || v.includes("/") || v.length > 200) return { ok: false, error: "An order id is not valid." };
    if (ids.includes(v.trim())) return { ok: false, error: "The same order was selected twice." };
    ids.push(v.trim());
  }
  return { ok: true, orderIds: ids };
}

export type BulkAcceptStatus = "accepted" | "partial" | "already" | "failed";
export type BulkAcceptResult = {
  orderId: string;
  status: BulkAcceptStatus;
  /** Items moved to Packed by this request. */
  accepted: number;
  /** Why an order (or some of its items) could not be accepted. */
  errors: string[];
};
export type BulkAcceptResponse = {
  results: BulkAcceptResult[];
  summary: Record<BulkAcceptStatus, number>;
};

/**
 * One order's outcome from its items: any item accepted -> accepted (or
 * partial when another item failed); none accepted but some failed ->
 * failed; nothing failed and nothing left to accept -> already (a repeat
 * click or a retry).
 */
export function orderOutcome(accepted: number, errors: string[]): BulkAcceptStatus {
  if (accepted > 0) return errors.length ? "partial" : "accepted";
  return errors.length ? "failed" : "already";
}

export function summarizeBulkAccept(results: BulkAcceptResult[]): Record<BulkAcceptStatus, number> {
  const s: Record<BulkAcceptStatus, number> = { accepted: 0, partial: 0, already: 0, failed: 0 };
  for (const r of results) s[r.status]++;
  return s;
}
