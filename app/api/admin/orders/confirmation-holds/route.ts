import { verifyRequestUser } from "@/lib/serverAuth";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { PRODUCT_TAX_PRIVATE_COLLECTION } from "@/lib/products/comboTax";
import {
  CONFIRMATION_HOLDS_COLLECTION,
  canCloseHold,
  comboConfirmationBlock,
  holdNextAction,
  holdOrderState,
  holdPaymentState,
  orderProductIdsToRead,
} from "@/lib/orders/confirmationHold";

// ---------------------------------------------------------------------------
// R3 — ADMIN, READ-ONLY:  GET /api/admin/orders/confirmation-holds
//
// Lists (1) Pending orders that app/api/confirm-order would refuse for a Combo
// reason (COMBO_PRODUCT_MISSING / COMBO_TAX_UNRESOLVED), found by re-running
// its checks over the same documents (lib/orders/confirmationHold), and
// (2) every tracked hold not yet closed, whatever the order's state now (for
// example cancelled, refund pending).
//
// Writes NOTHING (apart from the shared admin rate-limit counter) and calls no
// payment gateway: the payment state is derived from the stored order. Safe
// diagnostics only — no customer name, phone, address or payment ids.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 120;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
/** Pending orders examined per request (newest first is not required: all Pending are candidates). */
const PENDING_SCAN_LIMIT = 500;

type Doc = Record<string, unknown>;

export async function GET(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Not authorized." }, { status: 403 });
    if (!(await isWithinRateLimit("admin-confirmation-holds", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }

    const db = getAdminDb();
    const [pendingSnap, openHoldsSnap] = await Promise.all([
      db.collection("orders").where("status", "==", "Pending").limit(PENDING_SCAN_LIMIT).get(),
      db.collection(CONFIRMATION_HOLDS_COLLECTION).where("closed", "==", false).get(),
    ]);

    const orders: Record<string, Doc> = {};
    for (const d of pendingSnap.docs) orders[d.id] = d.data() as Doc;
    const holds: Record<string, Doc> = {};
    for (const d of openHoldsSnap.docs) holds[d.id] = d.data() as Doc;
    const missingOrderIds = Object.keys(holds).filter((id) => !(id in orders));
    if (missingOrderIds.length) {
      const snaps = await db.getAll(...missingOrderIds.map((id) => db.collection("orders").doc(id)));
      snaps.forEach((s, i) => { if (s.exists) orders[missingOrderIds[i]] = s.data() as Doc; });
    }

    // Only orders with a Combo line can hit a Combo block.
    const itemsOf = (o: Doc) => (Array.isArray(o.items) ? (o.items as unknown[]) : []);
    const hasComboLine = (o: Doc) => itemsOf(o).some((it) => (it as Doc | null)?.listingType === "set");
    const candidates = Object.keys(orders).filter((id) => hasComboLine(orders[id]) || id in holds);

    const productIds = [...new Set(candidates.flatMap((id) => orderProductIdsToRead(itemsOf(orders[id]))))];
    const productDocs: Record<string, Doc | null> = {};
    const taxExists: Record<string, boolean> = {};
    const taxDocs: Record<string, unknown> = {};
    if (productIds.length) {
      const snaps = await db.getAll(...productIds.map((id) => db.collection("products").doc(id)));
      snaps.forEach((s, i) => { productDocs[productIds[i]] = s.exists ? ((s.data() || {}) as Doc) : null; });
      const comboIds = productIds.filter((id) => productDocs[id]?.listingType === "set");
      if (comboIds.length) {
        const taxSnaps = await db.getAll(...comboIds.map((id) => db.collection(PRODUCT_TAX_PRIVATE_COLLECTION).doc(id)));
        taxSnaps.forEach((s, i) => { taxExists[comboIds[i]] = s.exists; taxDocs[comboIds[i]] = s.exists ? s.data() : null; });
      }
    }

    const millis = (v: unknown) =>
      v && typeof (v as { toMillis?: unknown }).toMillis === "function" ? (v as { toMillis: () => number }).toMillis() : null;

    const rows = candidates
      .map((orderId) => {
        const o = orders[orderId];
        const items = itemsOf(o);
        // The order's own documents only (confirm-order reads exactly these).
        const own = orderProductIdsToRead(items);
        const ownDocs: Record<string, Doc | null> = {};
        for (const id of own) ownDocs[id] = productDocs[id] ?? null;
        const block = holdOrderState(o) === "open" ? comboConfirmationBlock(items, ownDocs, taxExists, taxDocs) : null;
        const hold = holds[orderId] ?? null;
        if (!block && !hold) return null;
        const contacted = hold?.customerContacted === true;
        return {
          orderId,
          createdAt: millis(o.createdAt),
          orderStatus: typeof o.status === "string" ? o.status : "",
          paymentMethod: typeof o.paymentMethod === "string" ? o.paymentMethod : "",
          paymentState: holdPaymentState(o),
          orderState: holdOrderState(o),
          amount: Number(o.finalTotal ?? o.total) || 0,
          refundAmountDue: Number(o.refundAmountDue) || 0,
          blocked: block, // null once the Combo is fixed (or the order left Pending)
          comboLines: items.filter((it) => (it as Doc | null)?.listingType === "set").length,
          nextAction: holdNextAction(o, contacted),
          canClose: canCloseHold(o, contacted),
          hold: hold && {
            reasonCode: hold.reasonCode ?? null,
            openedAt: millis(hold.openedAt),
            customerContacted: contacted,
            contactChannel: hold.contactChannel ?? null,
            contactedAt: millis(hold.contactedAt),
            actions: Array.isArray(hold.actions)
              ? (hold.actions as Doc[]).map((a) => ({ action: a.action, at: millis(a.at), byEmail: a.byEmail ?? "", note: a.note ?? "", channel: a.channel ?? null, paymentState: a.paymentState, orderState: a.orderState }))
              : [],
          },
        };
      })
      .filter(Boolean)
      .sort((a, b) => (a!.createdAt ?? 0) - (b!.createdAt ?? 0));

    return Response.json({ holds: rows, scannedPending: pendingSnap.size, scanLimit: PENDING_SCAN_LIMIT });
  } catch (error) {
    console.error("admin/orders/confirmation-holds:", error);
    return Response.json({ error: "Couldn't load blocked orders." }, { status: 500 });
  }
}
