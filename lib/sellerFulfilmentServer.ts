// SERVER-ONLY (Admin SDK). Advancing ONE of a seller's line items — the single
// implementation shared by app/api/seller/advance-item (one item) and
// app/api/seller/bulk-accept-orders (Bulk Order Processing), so both apply the
// same rules in the same transaction: ownership, an Approved seller, the
// legal forward step only, the stage the seller saw (duplicate / stale
// requests refused), seller scope (packing and handover only), Delivery
// Engine ownership of handover / delivery, a cancelled order never advancing,
// the parent order status derived from every seller's items, and an audit
// entry. Moved here unchanged from app/api/seller/advance-item/route.ts —
// see that route for the full rationale.
import type { Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { emailEventForStatus, sendOrderStatusEmail } from "@/lib/orderStatusEmail";
import {
  SELLER_ITEM_TARGETS,
  buildItemAdvancePayload,
  deriveStageAcross,
  isLegalItemTransition,
  nextItemStage,
  type ItemFulfilmentMap,
} from "@/lib/itemFulfilment";

export type AdvanceRequester = { uid: string; email?: string | null; isAdmin?: boolean };

export type AdvanceOutcome =
  | {
      kind: "advanced";
      orderId: string;
      itemStatus: string;
      parentStatus: string | null;
      previousParentStatus: string | null;
      allDelivered: boolean;
    }
  | { kind: "error"; status: number; error: string };

/** Advances one item of one sellerOrders record, in one transaction. */
export async function advanceSellerItem(
  db: Firestore,
  requester: AdvanceRequester,
  params: { recordId: string; itemKey: string; fromStatus: string }
): Promise<AdvanceOutcome> {
  const { recordId, itemKey, fromStatus } = params;
  const recordRef = db.collection("sellerOrders").doc(recordId);
  return db.runTransaction<AdvanceOutcome>(async (tx) => {
    // ---- ALL READS FIRST (Firestore transaction requirement) ----
    const recordSnap = await tx.get(recordRef);

    if (!recordSnap.exists) {
      return { kind: "error", status: 404, error: "Fulfilment record not found." };
    }

    const record = recordSnap.data() as {
      vendorId?: unknown;
      orderId?: unknown;
      itemFulfilment?: ItemFulfilmentMap;
    };

    // 2B-5: if a Delivery Engine job covers this record (jobId === recordId),
    // physical Delivered is owned by the Delivery Engine and its commerce
    // reconciliation — the seller may not manually mark it Delivered. Earlier
    // stages remain seller-controlled. Read here (reads-first) and enforced
    // below once the target stage is known. Orders with no delivery job keep
    // the existing manual Delivered path.
    const deliveryJobSnap = await tx.get(db.collection("deliveryJobs").doc(recordId));
    const hasDeliveryJob = deliveryJobSnap.exists;

    // Ownership. A seller may only ever advance their own product — this is
    // the same boundary firestore.rules draws on reads, restated here
    // because the Admin SDK bypasses rules.
    if (record.vendorId !== requester.uid && !requester.isAdmin) {
      return { kind: "error", status: 403, error: "Not authorized." };
    }

    // Only an admin-Approved seller may advance fulfilment. Admin operations
    // are intentionally unaffected (an admin has no vendor doc and is already
    // authorized above). Status is read from the vendor document by the
    // verified uid — never from the request — so a Pending/Rejected/Blocked
    // seller is refused here even on their own record. This is a read, placed
    // before any write, per the transaction's reads-first rule.
    if (!requester.isAdmin) {
      const vendorSnap = await tx.get(
        db.collection("vendors").where("uid", "==", requester.uid).limit(1)
      );
      if (
        vendorSnap.empty ||
        (vendorSnap.docs[0].data() as { status?: unknown })?.status !==
          "Approved"
      ) {
        return {
          kind: "error",
          status: 403,
          error: "Your seller account is not approved for fulfilment.",
        };
      }
    }

    const orderId = typeof record.orderId === "string" ? record.orderId : "";

    if (!orderId) {
      return { kind: "error", status: 409, error: "Record has no parent order." };
    }

    const current = record.itemFulfilment?.[itemKey]?.status;

    if (typeof current !== "string") {
      return { kind: "error", status: 404, error: "Unknown item." };
    }

    const next = nextItemStage(current);

    if (!next) {
      return {
        kind: "error",
        status: 409,
        error: "This product is already Delivered.",
      };
    }

    // Belt and braces: the same rule the UI and the client-side model use.
    if (!isLegalItemTransition(current, next)) {
      return { kind: "error", status: 409, error: "Illegal transition." };
    }

    // Duplicate / stale request: the caller must be advancing the stage they
    // actually saw. Required from sellers; honoured from admins when sent.
    if ((!requester.isAdmin || fromStatus) && fromStatus !== current) {
      return {
        kind: "error",
        status: 409,
        error: "This product was already updated. Refresh to see its current status.",
      };
    }

    // Seller scope: packing and handover only.
    if (!requester.isAdmin && !SELLER_ITEM_TARGETS.includes(next)) {
      return {
        kind: "error",
        status: 403,
        error:
          "Out for delivery and delivered are recorded by the delivery partner or YOMICO, not by the seller.",
      };
    }
    // A Delivery Engine job owns handover and out-for-delivery (the
    // company's pickup and dispatch scans) for sellers AND admins: an admin
    // advance here would move the item without the job, its events or its
    // OTP. Without a job, the admin manual path below is unchanged.
    if (next === "Shipped" && hasDeliveryJob) {
      return {
        kind: "error",
        status: 409,
        error:
          "This shipment is handed over when the delivery company scans the pickup. Mark it packed and wait for collection.",
      };
    }
    if (next === "Out For Delivery" && hasDeliveryJob) {
      return {
        kind: "error",
        status: 409,
        error:
          "Out for delivery for this order is recorded by the Delivery Engine and cannot be set manually.",
      };
    }

    // 2B-5 server guard: the seller cannot manually mark a Delivery-Engine-
    // covered record Delivered — that transition is owned by the DELIVER scan
    // + commerce reconciliation. Earlier stages are unaffected.
    if (next === "Delivered" && hasDeliveryJob) {
      return {
        kind: "error",
        status: 409,
        error:
          "Final delivery for this order is handled by the Delivery Engine and cannot be marked manually.",
      };
    }

    // Every seller's records for this order — needed to roll the parent up.
    // A seller cannot read these themselves, which is exactly why the
    // roll-up lives here.
    const siblingsSnap = await tx.get(
      db.collection("sellerOrders").where("orderId", "==", orderId)
    );

    const orderRef = db.collection("orders").doc(orderId);
    const orderSnap = await tx.get(orderRef);

    // A cancelled order is closed: none of its items advance any more.
    if (orderSnap.exists && (orderSnap.data() as { status?: unknown }).status === "Cancelled") {
      return { kind: "error", status: 409, error: "This order was cancelled." };
    }

    // ---- compute ----
    const stampedAt = Timestamp.now();

    const payload = buildItemAdvancePayload(
      record.itemFulfilment,
      itemKey,
      stampedAt
    );

    if (!payload) {
      return { kind: "error", status: 409, error: "Nothing to advance." };
    }

    const updatedMap = payload.itemFulfilment as ItemFulfilmentMap;

    // Substitute the pending change before deriving — the query above still
    // holds this record's PREVIOUS state.
    const maps = siblingsSnap.docs.map((docSnap) =>
      docSnap.id === recordId
        ? updatedMap
        : ((docSnap.data() as { itemFulfilment?: ItemFulfilmentMap })
            .itemFulfilment ?? null)
    );

    const parentStage = deriveStageAcross(maps);
    const allDelivered = parentStage === "Delivered";

    // ---- writes ----
    tx.update(recordRef, payload);
    tx.set(db.collection("audit_logs").doc(), {
      actorUid: requester.uid,
      actorEmail: requester.email || "",
      action: "order_item_advanced",
      targetId: recordId,
      details: {
        orderId,
        itemKey,
        from: current,
        to: next,
        by: requester.isAdmin ? "admin" : "seller",
      },
      createdAt: stampedAt,
    });

    const orderStatus = orderSnap.exists
      ? (orderSnap.data() as { status?: unknown }).status
      : undefined;

    // Cancellation is untouched: a cancelled order keeps its status, and no
    // roll-up resurrects it. That policy lives in /api/cancel-order.
    if (orderSnap.exists && orderStatus !== "Cancelled" && parentStage) {
      const orderUpdate: Record<string, unknown> = {
        status: parentStage,
        updatedAt: stampedAt,
      };

      // The 72h delivery clock is measured against the parent deliveredAt.
      // It is stamped once, when the LAST item is delivered — the same
      // meaning it has always had, just no longer chosen by a seller.
      if (
        allDelivered &&
        !(orderSnap.data() as { deliveredAt?: unknown }).deliveredAt
      ) {
        orderUpdate.deliveredAt = stampedAt;
      }

      tx.update(orderRef, orderUpdate);
    }

    return {
      kind: "advanced",
      orderId,
      itemStatus: next,
      parentStatus:
        orderStatus === "Cancelled" ? String(orderStatus) : parentStage,
      previousParentStatus: typeof orderStatus === "string" ? orderStatus : null,
      allDelivered,
    };
  });
}

/**
 * Customer status email when the ORDER's status moved (Shipped, Out For
 * Delivery, Delivered) — after the commit, once per order + event.
 */
export async function notifyAfterAdvance(outcome: AdvanceOutcome): Promise<void> {
  if (outcome.kind !== "advanced") return;
  if (outcome.parentStatus !== outcome.previousParentStatus) {
    const event = emailEventForStatus(outcome.parentStatus);
    if (event === "shipped" || event === "out_for_delivery" || event === "delivered") {
      await sendOrderStatusEmail(outcome.orderId, event);
    }
  }
}
