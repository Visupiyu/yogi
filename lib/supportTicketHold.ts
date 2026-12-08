// SERVER-ONLY (Admin SDK). Links a customer's support ticket to ONE product
// line of THEIR OWN order, and — for a complaint about that order / product —
// places a payout hold on exactly that line through the existing admin hold
// workflow (lib/payoutHoldsServer applyPayoutHoldAction). Nothing new is
// invented: the hold is the same record, audit entry and seller notification
// an admin hold creates, with reason "customer-complaint" and the ticket id in
// its note; an admin releases it the same way (/admin/payout-holds).
//
// Only the line the CUSTOMER names is held — another product of the same
// order, and any other seller, are untouched. A ticket that names no order
// line (free text only) cannot be linked to a product and places no hold: an
// admin must place one by hand. The website and the Customer App both create
// tickets only through app/api/support/tickets (firestore.rules refuse a
// client-created ticket), so both get exactly this behaviour.

import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { itemKeyForOrderIndex } from "@/lib/itemRequests";
import { applyPayoutHoldAction } from "@/lib/payoutHoldsServer";
import { isValidDocId } from "@/lib/customerAccount/customerGuards";

/** Ticket categories that are a complaint about an order's product and so hold its payout. */
export const SUPPORT_HOLD_CATEGORIES = ["Order Issue", "Refund Issue", "Product Issue"] as const;

/** The system actor recorded on holds placed from a ticket. */
export const SUPPORT_TICKET_ACTOR = { uid: "system:support-ticket", email: "" };

export type TicketOrderRef = {
  orderId: string;
  lineIndex: number;
  productId: string;
  vendorId: string;
  itemKey: string;
  productName: string;
};

export type TicketHoldStatus = "placed" | "already-held" | "not-applicable" | "not-a-complaint" | "failed";

const NOT_FOUND = { ok: false as const, status: 404, error: "We couldn't find that order item on your account." };

/** Validates that the line belongs to the CALLER's own order; never reveals other customers' orders. */
export async function resolveTicketOrderLine(
  db: Firestore,
  uid: string,
  orderId: unknown,
  lineIndex: unknown
): Promise<{ ok: true; ref: TicketOrderRef } | { ok: false; status: number; error: string }> {
  if (typeof orderId !== "string" || !isValidDocId(orderId)) return NOT_FOUND;
  if (typeof lineIndex !== "number" || !Number.isInteger(lineIndex) || lineIndex < 0 || lineIndex > 500) return NOT_FOUND;
  const snap = await db.collection("orders").doc(orderId).get();
  const order = snap.data();
  if (!snap.exists || !order || order.userId !== uid) return NOT_FOUND;
  const k = itemKeyForOrderIndex(order as never, lineIndex);
  if (!k) return NOT_FOUND;
  const line = (Array.isArray(order.items) ? order.items[lineIndex] : null) as { name?: unknown; title?: unknown } | null;
  const productName = typeof line?.name === "string" && line.name ? line.name
    : typeof line?.title === "string" && line.title ? line.title : k.productId;
  return { ok: true, ref: { orderId, lineIndex, productId: k.productId, vendorId: k.vendorId, itemKey: k.itemKey, productName } };
}

/**
 * Places the payout hold for a linked complaint ticket and records the outcome
 * on the ticket. Idempotent in effect: an already-held line is left as it is.
 */
export async function placeTicketPayoutHold(
  db: Firestore,
  params: { ticketId: string; subject: string; category: string; ref: TicketOrderRef },
  now: Date
): Promise<TicketHoldStatus> {
  let status: TicketHoldStatus;
  if (!(SUPPORT_HOLD_CATEGORIES as readonly string[]).includes(params.category)) {
    status = "not-a-complaint";
  } else {
    try {
      const result = await applyPayoutHoldAction(db, {
        action: "hold",
        orderId: params.ref.orderId,
        vendorId: params.ref.vendorId,
        lineIndex: params.ref.lineIndex,
        reason: "customer-complaint",
        note: `Support ticket ${params.ticketId} (${params.category}): ${params.subject}`.slice(0, 1000),
      }, SUPPORT_TICKET_ACTOR, now);
      status = result.ok ? "placed" : result.status === 409 ? "already-held" : result.status === 404 ? "not-applicable" : "failed";
    } catch (error) {
      console.error("support ticket payout hold failed:", params.ticketId, error);
      status = "failed";
    }
  }
  await db.collection("tickets").doc(params.ticketId).update({
    payoutHold: { status, itemKey: params.ref.itemKey, vendorId: params.ref.vendorId, at: Timestamp.fromDate(now) },
  });
  return status;
}

/** The caller's own most recent orders and their product lines, for the support form. */
export async function listSupportOrders(db: Firestore, uid: string) {
  const snap = await db.collection("orders").where("userId", "==", uid).limit(100).get();
  const millis = (v: unknown) => (v && typeof (v as { toMillis?: unknown }).toMillis === "function" ? (v as { toMillis: () => number }).toMillis() : 0);
  return snap.docs
    .map((d) => ({ id: d.id, data: d.data() }))
    .filter((o) => !o.data.duplicateIntentPayment) // not an inert duplicate-payment record
    .sort((a, b) => millis(b.data.createdAt) - millis(a.data.createdAt))
    .slice(0, 20)
    .map((o) => ({
      orderId: o.id,
      orderNumber: typeof o.data.orderNumber === "string" ? o.data.orderNumber : null,
      status: typeof o.data.status === "string" ? o.data.status : "",
      createdAt: millis(o.data.createdAt) ? new Date(millis(o.data.createdAt)).toISOString() : null,
      lines: (Array.isArray(o.data.items) ? o.data.items : []).map((l: { name?: unknown; title?: unknown }, i: number) => ({
        lineIndex: i,
        name: typeof l?.name === "string" && l.name ? l.name : typeof l?.title === "string" ? l.title : `Item ${i + 1}`,
      })),
    }));
}
