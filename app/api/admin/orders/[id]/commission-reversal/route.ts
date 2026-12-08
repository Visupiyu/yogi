import { Timestamp } from "firebase-admin/firestore";
import { verifyRequestUser } from "@/lib/serverAuth";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isValidDocId } from "@/lib/customerAccount/customerGuards";
import { reverseOrderCommission } from "@/lib/commissionSettlementServer";

// ---------------------------------------------------------------------------
// ADMIN:  POST /api/admin/orders/[id]/commission-reversal
//
// Reconciles the commission of ONE settled order with its completed refunds:
// writes any missing compensating REVERSAL ledger entries, and opens a
// reconciliation case for any refund that cannot be attributed to a product
// and seller
// (lib/commissionSettlementServer.reverseOrderCommission — one transaction,
// deterministic per-return ids, never more than the original commission,
// never edits the settlement entry). Safe to repeat: a second call finds
// nothing to reverse. It moves no money and changes no order, payment,
// refund, GST or payout record; the payout maths reads the new net commission.
//
// The admin refund routes already call the same function after a refund
// commits; this is the manual path (and the settlement cron reconciles too).
// Admin only (verified token); every call that writes is audit-logged.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Not authorized." }, { status: 403 });
    if (!(await isWithinRateLimit("admin-commission-reversal", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }
    const { id } = await ctx.params;
    if (!isValidDocId(id)) return Response.json({ error: "Order not found." }, { status: 404 });

    const db = getAdminDb();
    const result = await reverseOrderCommission(db, id, { trigger: "admin-reconcile", actorUid: requester.uid });
    if (result.reason === "not-found") return Response.json({ error: "Order not found." }, { status: 404 });
    const entries = result.entries.map((e) => ({
      ledgerId: e.ledgerId, vendorId: e.vendorId, refundKey: e.refundKey, productIds: e.lines.map((l) => l.productId),
      amount: e.amount, cumulativeReversed: e.cumulativeReversed,
    }));
    if (entries.length > 0 || result.casesOpened.length > 0) {
      await db.collection("audit_logs").add({
        actorUid: requester.uid,
        actorEmail: requester.email || "",
        action: "commission_reversal_reconcile",
        targetId: id,
        details: { entries, casesOpened: result.casesOpened },
        createdAt: Timestamp.now(),
      });
    }
    return Response.json({
      success: true,
      reversed: result.reversed,
      entries,
      // Refunds that could not be attributed: opened for admin review, nothing reversed for them.
      reconciliationCasesOpened: result.casesOpened,
      ...(result.reason ? { reason: result.reason } : {}),
    });
  } catch (error) {
    console.error("admin/orders/commission-reversal:", error);
    return Response.json({ error: "Couldn't reconcile this order's commission." }, { status: 500 });
  }
}
