import { verifyRequestUser } from "@/lib/serverAuth";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { Timestamp } from "firebase-admin/firestore";
import { PRODUCT_TAX_PRIVATE_COLLECTION } from "@/lib/products/comboTax";
import {
  CONFIRMATION_HOLDS_COLLECTION,
  HOLD_ACTIONS_KEPT,
  canCloseHold,
  comboConfirmationBlock,
  holdActionAuditId,
  holdOrderState,
  holdPaymentState,
  orderProductIdsToRead,
  parseHoldAction,
} from "@/lib/orders/confirmationHold";

// ---------------------------------------------------------------------------
// R3 — ADMIN:  POST /api/admin/orders/[id]/confirmation-hold
//   { action: "note" | "customer-contacted" | "close", actionId, note?, channel? }
//
// Tracks the resolution of an order that confirm-order refuses for a Combo
// reason (lib/orders/confirmationHold). It writes ONLY the server-only hold
// (orderConfirmationHolds/{id}) and an audit_logs entry, in one transaction:
//   - it NEVER changes the order, its payment / refund fields, stock, seller
//     records, earnings, commission, GST or payouts, and calls no gateway.
//     Cancelling and refunding stay with /api/cancel-order and
//     /api/admin/orders/[id]/refund;
//   - a hold is opened only for an order confirm-order would refuse right now
//     (re-checked in the transaction, read-only);
//   - idempotent: the audit entry's id is derived from actionId, so a repeated
//     or retried request records once (200 duplicate: true);
//   - concurrent admins are serialized by the transaction; a second "close"
//     finds the hold closed and gets 409;
//   - "close" only when canCloseHold: confirmed, or cancelled with no money
//     held (Pay on Delivery or refund recorded Refunded) and the customer
//     recorded as told. Never while money is captured, owed, in flight or
//     unclear.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 120;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

type Doc = Record<string, unknown>;
type Outcome =
  | { status: 200; duplicate: boolean; closed: boolean; customerContacted: boolean }
  | { status: 400 | 404 | 409; error: string; code?: string };

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Not authorized." }, { status: 403 });
    if (!(await isWithinRateLimit("admin-confirmation-hold", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }

    const { id } = await ctx.params;
    const orderId = typeof id === "string" ? id : "";
    if (!orderId || orderId.includes("/") || orderId.length > 200) {
      return Response.json({ error: "Missing order id." }, { status: 400 });
    }
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }
    const parsed = parseHoldAction(body);
    if (!parsed.ok) return Response.json({ error: parsed.error }, { status: 400 });
    const input = parsed.value;

    const db = getAdminDb();
    const orderRef = db.collection("orders").doc(orderId);
    const holdRef = db.collection(CONFIRMATION_HOLDS_COLLECTION).doc(orderId);
    const auditRef = db.collection("audit_logs").doc(holdActionAuditId(orderId, input.actionId));

    const outcome: Outcome = await db.runTransaction(async (tx) => {
      // ---- reads ----
      const [auditSnap, orderSnap, holdSnap] = await Promise.all([tx.get(auditRef), tx.get(orderRef), tx.get(holdRef)]);
      const hold = holdSnap.exists ? ((holdSnap.data() || {}) as Doc) : null;
      if (auditSnap.exists) {
        return { status: 200, duplicate: true, closed: hold?.closed === true, customerContacted: hold?.customerContacted === true };
      }
      if (!orderSnap.exists) return { status: 404, error: "Order not found." };
      const order = (orderSnap.data() || {}) as Doc;

      let reason: { code: string; productIds: string[] } | null = null;
      if (!hold) {
        // Open a hold only for an order confirm-order would refuse NOW.
        const items = Array.isArray(order.items) ? (order.items as unknown[]) : [];
        const ids = holdOrderState(order) === "open" ? orderProductIdsToRead(items) : [];
        const productSnaps = await Promise.all(ids.map((pid) => tx.get(db.collection("products").doc(pid))));
        const productDocs: Record<string, Doc | null> = {};
        productSnaps.forEach((s, i) => { productDocs[ids[i]] = s.exists ? ((s.data() || {}) as Doc) : null; });
        const comboIds = ids.filter((pid) => productDocs[pid]?.listingType === "set");
        const taxSnaps = await Promise.all(comboIds.map((pid) => tx.get(db.collection(PRODUCT_TAX_PRIVATE_COLLECTION).doc(pid))));
        const taxExists: Record<string, boolean> = {};
        const taxDocs: Record<string, unknown> = {};
        taxSnaps.forEach((s, i) => { taxExists[comboIds[i]] = s.exists; taxDocs[comboIds[i]] = s.exists ? s.data() : null; });
        reason = ids.length ? comboConfirmationBlock(items, productDocs, taxExists, taxDocs) : null;
        if (!reason) {
          return { status: 409, code: "NOT_BLOCKED", error: "This order is not blocked at confirmation for a Combo reason, so there is nothing to track here." };
        }
        if (input.action === "close") {
          return { status: 409, code: "HOLD_NOT_OPEN", error: "There is no open hold to close for this order." };
        }
      } else if (hold.closed === true) {
        return { status: 409, code: "HOLD_CLOSED", error: "This hold is already closed." };
      }

      const contactedBefore = hold?.customerContacted === true;
      const contacted = contactedBefore || input.action === "customer-contacted";
      if (input.action === "close" && !canCloseHold(order, contacted)) {
        return {
          status: 409,
          code: "HOLD_NOT_RESOLVED",
          error:
            "This hold can't be closed yet: the order must be confirmed, or cancelled with no money held (Pay on Delivery, or the refund recorded as Refunded) and the customer recorded as told.",
        };
      }

      // ---- writes (hold + audit only) ----
      const now = Timestamp.now();
      const paymentState = holdPaymentState(order);
      const orderState = holdOrderState(order);
      const entry = {
        actionId: input.actionId,
        action: input.action,
        at: now,
        byUid: requester.uid,
        byEmail: requester.email || "",
        note: input.note,
        channel: input.channel,
        paymentState,
        orderState,
      };
      const previous = Array.isArray(hold?.actions) ? (hold!.actions as unknown[]) : [];
      const closing = input.action === "close";
      tx.set(holdRef, {
        orderId,
        ...(hold
          ? {}
          : { reasonCode: reason!.code, productIds: reason!.productIds, openedAt: now, openedByUid: requester.uid }),
        customerContacted: contacted,
        ...(input.action === "customer-contacted" && !contactedBefore ? { contactedAt: now, contactChannel: input.channel } : {}),
        closed: closing,
        ...(closing ? { closedAt: now, closedByUid: requester.uid } : {}),
        actions: [...previous, entry].slice(-HOLD_ACTIONS_KEPT),
        updatedAt: now,
      }, { merge: true });
      tx.set(auditRef, {
        actorUid: requester.uid,
        actorEmail: requester.email || "",
        action: `order_confirmation_hold_${input.action.replace(/-/g, "_")}`,
        targetId: orderId,
        details: { paymentState, orderState, channel: input.channel, ...(reason ? { opened: true, reasonCode: reason.code } : {}) },
        createdAt: now,
      });
      return { status: 200, duplicate: false, closed: closing, customerContacted: contacted };
    });

    if (outcome.status !== 200) {
      return Response.json({ error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) }, { status: outcome.status });
    }
    return Response.json({ success: true, ...outcome });
  } catch (error) {
    console.error("admin/orders/confirmation-hold:", error);
    return Response.json({ error: "Couldn't update this hold." }, { status: 500 });
  }
}
