// SERVER-ONLY (Admin SDK). Admin controls over ONE product line's payout
// eligibility (lib/payoutEligibility), on that seller's own sellerOrders
// record — the existing per-(order, seller) record, not a parallel system:
//
//   hold              a complaint / dispute / disputed delivery holds the line
//   release           the issue is resolved; the hold ends (kept, with releasedAt)
//   confirm-delivery  a line with NO trusted delivery time gets one confirmed
//                     by an admin from evidence (never guessed by the system)
//
// Every action: admin-only (the route), a required note, one transaction,
// an append-only audit_logs entry, and a notification to THAT seller about
// THEIR product only. Nothing is deleted; a release keeps the hold's record.

import { FieldPath, Timestamp, type Firestore } from "firebase-admin/firestore";
import { itemKeyForOrderIndex } from "@/lib/itemRequests";
import { isActivePayoutHold, toDateOrNull } from "@/lib/payoutEligibility";

export const PAYOUT_HOLD_REASONS = ["customer-complaint", "dispute", "delivery-disputed", "other"] as const;
export type PayoutHoldReason = (typeof PAYOUT_HOLD_REASONS)[number];

export type PayoutHoldInput =
  | { action: "hold"; orderId: string; vendorId: string; lineIndex: number; reason: PayoutHoldReason; note: string }
  | { action: "release"; orderId: string; vendorId: string; lineIndex: number; note: string }
  | { action: "confirm-delivery"; orderId: string; vendorId: string; lineIndex: number; deliveredAt: string; note: string };

type Result = { ok: true; itemKey: string } | { ok: false; status: number; error: string };

/** Only a full instant with an explicit offset — never a bare date or local time. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

export async function applyPayoutHoldAction(
  db: Firestore,
  input: PayoutHoldInput,
  actor: { uid: string; email: string },
  now: Date = new Date()
): Promise<Result> {
  const orderRef = db.collection("orders").doc(input.orderId);
  const recordRef = db.collection("sellerOrders").doc(`${input.orderId}_${input.vendorId}`);
  return db.runTransaction<Result>(async (tx) => {
    const [orderSnap, recordSnap] = await Promise.all([tx.get(orderRef), tx.get(recordRef)]);
    if (!orderSnap.exists || !recordSnap.exists) return { ok: false, status: 404, error: "Order line not found." };
    const order = orderSnap.data() || {};
    const k = itemKeyForOrderIndex(order as never, input.lineIndex);
    if (!k || k.vendorId !== input.vendorId) return { ok: false, status: 404, error: "That line is not this seller's." };
    const record = recordSnap.data() || {};
    const holds = (record.payoutHolds && typeof record.payoutHolds === "object" ? record.payoutHolds : {}) as Record<string, unknown>;
    const confirmations = (record.payoutDeliveryConfirmations && typeof record.payoutDeliveryConfirmations === "object"
      ? record.payoutDeliveryConfirmations : {}) as Record<string, unknown>;
    const at = Timestamp.fromDate(now);
    const line = (Array.isArray(order.items) ? order.items[input.lineIndex] : null) as { name?: unknown } | null;
    const productName = typeof line?.name === "string" && line.name ? line.name : k.productId;
    let notice: { title: string; message: string } | null = null;

    if (input.action === "hold") {
      if (isActivePayoutHold(holds[k.itemKey])) return { ok: false, status: 409, error: "This product's payout is already on hold." };
      tx.update(recordRef, new FieldPath("payoutHolds", k.itemKey),
        { reason: input.reason, note: input.note, placedBy: actor.uid, placedAt: at, releasedAt: null }, "updatedAt", at);
      notice = {
        title: "Payout on hold for one product",
        message: `The payout for "${productName}" on order ${input.orderId} is on hold while YOMICO reviews a customer issue. Your other products are not affected.`,
      };
    } else if (input.action === "release") {
      const current = holds[k.itemKey] as Record<string, unknown> | undefined;
      if (!isActivePayoutHold(current)) return { ok: false, status: 409, error: "There is no active hold on this product." };
      tx.update(recordRef, new FieldPath("payoutHolds", k.itemKey),
        { ...current, releasedAt: at, releasedBy: actor.uid, releaseNote: input.note }, "updatedAt", at);
      notice = {
        title: "Payout hold released",
        message: `The review of "${productName}" on order ${input.orderId} is complete. Its payout follows the normal schedule.`,
      };
    } else {
      if (!INSTANT.test(input.deliveredAt)) return { ok: false, status: 400, error: "deliveredAt must be a full date-time with a time zone." };
      const when = new Date(input.deliveredAt);
      if (Number.isNaN(when.getTime()) || when.getTime() > now.getTime()) return { ok: false, status: 400, error: "The delivery time cannot be in the future." };
      const created = toDateOrNull(order.createdAt);
      if (created && when.getTime() < created.getTime()) return { ok: false, status: 400, error: "The delivery time is before the order was placed." };
      const fulfilment = (record.itemFulfilment && typeof record.itemFulfilment === "object" ? record.itemFulfilment : {}) as Record<string, { status?: unknown; deliveredAt?: unknown }>;
      const own = fulfilment[k.itemKey];
      if (own?.status === "Delivered" && toDateOrNull(own.deliveredAt)) {
        return { ok: false, status: 409, error: "This product already has a recorded delivery time." };
      }
      if (confirmations[k.itemKey]) return { ok: false, status: 409, error: "A delivery time was already confirmed for this product." };
      tx.update(recordRef, new FieldPath("payoutDeliveryConfirmations", k.itemKey),
        { deliveredAt: Timestamp.fromDate(when), confirmedBy: actor.uid, confirmedAt: at, note: input.note }, "updatedAt", at);
    }

    tx.set(db.collection("audit_logs").doc(), {
      actorUid: actor.uid,
      actorEmail: actor.email,
      action: `payout_${input.action.replace("-", "_")}`,
      targetId: recordRef.id,
      details: { orderId: input.orderId, vendorId: input.vendorId, lineIndex: input.lineIndex, itemKey: k.itemKey, productId: k.productId,
        note: input.note, ...(input.action === "hold" ? { reason: input.reason } : {}),
        ...(input.action === "confirm-delivery" ? { deliveredAt: input.deliveredAt } : {}) },
      createdAt: at,
    });
    if (notice) {
      tx.set(db.collection("notifications").doc(), { userId: input.vendorId, role: "seller", type: "payout", read: false, createdAt: at, ...notice });
    }
    return { ok: true, itemKey: k.itemKey };
  });
}

// ---------------------------------------------------------------------------
// READ-ONLY review list: every product line whose payout is held for DELIVERY
// REVIEW (no trusted delivery time) or an OPEN ISSUE, with the amount held,
// computed by the ONE payable calculation (lib/vendorPayable via
// loadVendorPayableBreakdown). Writes nothing. Used by /admin/payout-holds and
// by the historical-orders analysis.
// ---------------------------------------------------------------------------

export type PayoutReviewRow = {
  vendorId: string;
  orderId: string;
  lineIndex: number | null;
  productId: string | null;
  bucket: string;
  reasons: string[];
  amount: number;
};

export async function listPayoutReview(
  db: Firestore,
  opts: { maxVendors?: number; buckets?: string[] } = {}
): Promise<{ rows: PayoutReviewRow[]; summary: Record<string, { lines: number; orders: number; amount: number }>; vendorsScanned: number; capped: boolean }> {
  const { loadVendorPayableBreakdown } = await import("@/lib/vendorPayableServer");
  const buckets = new Set(opts.buckets ?? ["delivery-review", "issue"]);
  const max = opts.maxVendors ?? 500;
  const vendorSnap = await db.collection("vendors").limit(max + 1).get();
  const uids = [...new Set(vendorSnap.docs.map((d) => d.get("uid")).filter((u): u is string => typeof u === "string" && !!u))];
  const rows: PayoutReviewRow[] = [];
  for (const uid of uids.slice(0, max)) {
    const b = await loadVendorPayableBreakdown(db, uid);
    for (const h of b.holds) {
      if (!buckets.has(h.bucket)) continue;
      rows.push({ vendorId: uid, orderId: h.orderId, lineIndex: h.lineIndex, productId: h.productId, bucket: h.bucket, reasons: h.reasons, amount: h.amount });
    }
  }
  const summary: Record<string, { lines: number; orders: number; amount: number }> = {};
  for (const bucket of buckets) {
    const mine = rows.filter((r) => r.bucket === bucket);
    summary[bucket] = {
      lines: mine.length,
      orders: new Set(mine.map((r) => r.orderId)).size,
      amount: Math.round(mine.reduce((s, r) => s + r.amount, 0) * 100) / 100,
    };
  }
  return { rows, summary, vendorsScanned: Math.min(uids.length, max), capped: vendorSnap.size > max };
}
