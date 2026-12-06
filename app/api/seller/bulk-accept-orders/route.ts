import { verifyRequestUser } from "@/lib/serverAuth";
import { sellerEmailNotVerified } from "@/lib/sellerEmailVerification";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { findSellerVendor } from "@/lib/sellerBusinessServer";
import { sellerOrderRecordId } from "@/lib/sellerOrderRecord";
import { advanceSellerItem, notifyAfterAdvance } from "@/lib/sellerFulfilmentServer";
import {
  BULK_ACCEPT_FROM,
  acceptableItemKeys,
  orderOutcome,
  summarizeBulkAccept,
  validateBulkOrderIds,
  type BulkAcceptResult,
} from "@/lib/sellerOrders/bulkAccept";

// ---------------------------------------------------------------------------
// Bulk Order Processing (V1) — accept several orders at once.
//   POST { orderIds: string[] }
//
// The body carries ORDER IDS ONLY. Nothing else the browser could know is
// trusted: the seller is the verified token, each record id is derived from
// (orderId, that seller) — so another seller's record cannot be addressed —
// and which items move is read from the stored record (items still at
// Confirmed). Each item then goes through the existing single-item
// transaction (lib/sellerFulfilmentServer.ts advanceSellerItem, shared with
// app/api/seller/advance-item) with fromStatus "Confirmed": ownership, an
// Approved seller, the legal step, a cancelled order never advancing, the
// derived parent order status and the audit entry all apply unchanged.
//
// No double processing: an item that is no longer at Confirmed is never
// moved again — a repeated click, a retry or a concurrent request finds
// nothing to accept (or is refused by the stage check) and reports
// "already". Orders are processed one after another; each order's result is
// reported on its own, so one bad order never blocks the others.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const NOT_YOURS = "This order is not one of your confirmed orders.";
// advanceSellerItem's answer when the item moved since it was read.
const ALREADY_UPDATED = /already updated/i;

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    // Seller routes require a server-verified email (lib/sellerEmailVerification.ts).
    const unverified = sellerEmailNotVerified(requester);
    if (unverified) return unverified;

    if (!(await isWithinRateLimit("bulk-accept-orders", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please wait a few minutes and try again." }, { status: 429 });
    }

    let body: { orderIds?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }
    const checked = validateBulkOrderIds(body?.orderIds);
    if (!checked.ok) return Response.json({ error: checked.error }, { status: 400 });

    const db = getAdminDb();
    // Fail fast for an account that cannot fulfil at all (advanceSellerItem
    // re-checks approval inside every transaction).
    const lookup = await findSellerVendor(db, requester.uid);
    if (lookup.kind !== "ok") {
      return Response.json(
        { error: lookup.kind === "duplicate" ? "Your seller account has more than one record. Please contact YOMICO support." : "No seller account found for this login." },
        { status: 403 }
      );
    }
    if ((lookup.data as { status?: unknown }).status !== "Approved") {
      return Response.json({ error: "Your seller account is not approved for fulfilment." }, { status: 403 });
    }

    // The bulk tool acts for the seller only — never with admin powers.
    const actor = { uid: requester.uid, email: requester.email, isAdmin: false };
    const results: BulkAcceptResult[] = [];

    for (const orderId of checked.orderIds) {
      const recordId = sellerOrderRecordId(orderId, requester.uid);
      try {
        const snap = await db.collection("sellerOrders").doc(recordId).get();
        const record = snap.exists ? (snap.data() as Record<string, unknown>) : null;
        if (!record || record.vendorId !== requester.uid || record.orderId !== orderId) {
          results.push({ orderId, status: "failed", accepted: 0, errors: [NOT_YOURS] });
          continue;
        }

        let accepted = 0;
        const errors: string[] = [];
        for (const itemKey of acceptableItemKeys(record)) {
          const outcome = await advanceSellerItem(db, actor, { recordId, itemKey, fromStatus: BULK_ACCEPT_FROM });
          if (outcome.kind === "advanced") {
            accepted++;
            await notifyAfterAdvance(outcome);
          } else if (!(outcome.status === 409 && ALREADY_UPDATED.test(outcome.error))) {
            // A concurrent accept of the same item is not an error ("already").
            errors.push(outcome.error);
          }
        }
        const unique = [...new Set(errors)];
        results.push({ orderId, status: orderOutcome(accepted, unique), accepted, errors: unique });
      } catch (error) {
        const e = (error && typeof error === "object" ? error : {}) as { code?: unknown; message?: unknown };
        console.error("bulk-accept-orders order failed:", { orderId, code: e.code ?? null, message: String(e.message ?? error).slice(0, 300) });
        results.push({ orderId, status: "failed", accepted: 0, errors: ["Could not update this order. Please try again."] });
      }
    }

    return Response.json({ results, summary: summarizeBulkAccept(results) });
  } catch (error) {
    const e = (error && typeof error === "object" ? error : {}) as { code?: unknown; message?: unknown };
    console.error("bulk-accept-orders failed:", { code: e.code ?? null, message: String(e.message ?? error).slice(0, 300) });
    return Response.json({ error: "Could not process the selected orders. Please try again." }, { status: 500 });
  }
}
