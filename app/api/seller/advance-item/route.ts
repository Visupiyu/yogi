import { verifyRequestUser } from "@/lib/serverAuth";
import { sellerEmailNotVerified } from "@/lib/sellerEmailVerification";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { advanceSellerItem, notifyAfterAdvance } from "@/lib/sellerFulfilmentServer";

// ---------------------------------------------------------------------------
// Advance ONE line item, and roll the parent order's status up, in a single
// transaction.
//
// SELLER SCOPE. A seller moves their own items only through the seller-side
// stages — Confirmed -> Packed -> Shipped (handover) — and "Shipped" only when
// no Delivery Engine job covers the shipment (there, handover is the delivery
// company's pickup scan). "Out For Delivery" and "Delivered" are delivery
// milestones owned by the Delivery Engine or an admin: a seller can never make
// their own order Delivered (and so settlement-eligible). Every request must
// carry the stage the seller saw (fromStatus), so a duplicate or stale request
// is refused rather than advancing twice; a cancelled order never advances;
// and every advance is audit-logged in the same transaction.
//
// sellerOrders.itemFulfilment stays the source of truth. orders.status becomes
// a DERIVED summary of it: the least advanced item across every seller on the
// order. A seller never chooses the parent status — they advance one of their
// own products and the parent follows arithmetically.
//
// This runs server-side rather than from the browser for one reason: the
// roll-up has to read every seller's records for the order, and a seller is
// forbidden to read another seller's record. Only the Admin SDK can see the
// whole order, so only the server can compute the summary. firestore.rules
// correspondingly makes itemFulfilment server-only — a direct client write is
// refused, so the roll-up cannot be skipped.
//
// What this route does NOT touch: confirmedAt, adminConfirmDeadlineAt,
// deliveryDeadlineAt or any other timing field. The 24h confirmation and 72h
// delivery clocks are exactly as app/api/confirm-order stamped them.
// ---------------------------------------------------------------------------
//
// The transaction itself lives in lib/sellerFulfilmentServer.ts (advanceSellerItem),
// shared unchanged with app/api/seller/bulk-accept-orders (Bulk Order Processing).


const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 300;

async function isWithinRateLimit(uid: string): Promise<boolean> {
  const ref = getAdminDb().collection("rateLimits").doc(`advance-item_${uid}`);
  const now = Date.now();

  return getAdminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : null;

    const windowStart = Number(data?.windowStart || 0);
    const count = Number(data?.count || 0);

    if (!data || now - windowStart > RATE_LIMIT_WINDOW_MS) {
      tx.set(ref, { windowStart: now, count: 1 }, { merge: true });
      return true;
    }

    if (count >= RATE_LIMIT_MAX) return false;

    tx.set(ref, { windowStart, count: count + 1 }, { merge: true });
    return true;
  });
}

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);

    if (!requester) {
      return Response.json({ error: "Please sign in." }, { status: 401 });
    }
    // Seller routes require a server-verified email (lib/sellerEmailVerification.ts).
    const unverified = sellerEmailNotVerified(requester);
    if (unverified) return unverified;

    if (!(await isWithinRateLimit(requester.uid))) {
      return Response.json(
        { error: "Too many requests. Please try again shortly." },
        { status: 429 }
      );
    }

    let body: { recordId?: unknown; itemKey?: unknown; fromStatus?: unknown } = {};
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }

    const recordId =
      typeof body.recordId === "string" ? body.recordId.trim() : "";
    const itemKey =
      typeof body.itemKey === "string" ? body.itemKey.trim() : "";
    const fromStatus =
      typeof body.fromStatus === "string" ? body.fromStatus.trim() : "";

    if (!recordId || !itemKey) {
      return Response.json(
        { error: "Missing record id or item key." },
        { status: 400 }
      );
    }

    const db = getAdminDb();

    const outcome = await advanceSellerItem(db, requester, { recordId, itemKey, fromStatus });

    if (outcome.kind === "error") {
      return Response.json({ error: outcome.error }, { status: outcome.status });
    }

    await notifyAfterAdvance(outcome);

    return Response.json({
      success: true,
      itemStatus: outcome.itemStatus,
      parentStatus: outcome.parentStatus,
      allDelivered: outcome.allDelivered,
    });
  } catch (error) {
    console.error("advance-item failed:", error);
    return Response.json(
      { error: "Could not update this product. Please try again." },
      { status: 500 }
    );
  }
}
