import { verifyRequestUser } from "@/lib/serverAuth";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isValidDocId } from "@/lib/customerAccount/customerGuards";
import { recordProviderRefundReversal } from "@/lib/commissionSettlementServer";

// ---------------------------------------------------------------------------
// ADMIN:  POST /api/admin/refund-reversals
//   { orderId, refundKey, providerReference, recoveredAmount,
//     deductions: { delivery, rto, other }, note }
//
// Records that the PAYMENT PROVIDER reversed a completed refund (with its own
// reference as evidence), and the money actually recovered net of delivery,
// RTO and other authorised recoveries (lib/commissionSettlementServer
// recordProviderRefundReversal). The original refund and commission entries
// are never edited: a NEW compensation entry re-charges the commission on the
// seller value restored. Calls no payment-provider API and moves no money.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 30;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Not authorized." }, { status: 403 });
    if (!(await isWithinRateLimit("admin-refund-reversals", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const orderId = typeof body?.orderId === "string" ? body.orderId : "";
    const refundKey = typeof body?.refundKey === "string" ? body.refundKey : "";
    const note = typeof body?.note === "string" ? body.note.trim().slice(0, 1000) : "";
    const d = (body?.deductions || {}) as Record<string, unknown>;
    if (!isValidDocId(orderId)) return Response.json({ error: "Invalid order." }, { status: 400 });
    if (!/^(ir|ret)_[A-Za-z0-9_-]{1,200}$/.test(refundKey)) return Response.json({ error: "refundKey must name a completed refund (ir_… or ret_…)." }, { status: 400 });
    if (note.length < 5) return Response.json({ error: "Explain the reversal in a note (at least 5 characters)." }, { status: 400 });
    const result = await recordProviderRefundReversal(getAdminDb(), {
      orderId,
      refundKey,
      providerReference: typeof body?.providerReference === "string" ? body.providerReference : "",
      recoveredAmount: body?.recoveredAmount as number,
      deductions: { delivery: (d.delivery ?? 0) as number, rto: (d.rto ?? 0) as number, other: (d.other ?? 0) as number },
      note,
    }, { uid: requester.uid, email: requester.email || "" });
    if (!result.ok) return Response.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, { status: result.status });
    return Response.json({
      success: true,
      id: result.id,
      sellerValueRestored: result.sellerValueRestored,
      compensations: (result.reversal?.compensations || []).map((c) => ({ ledgerId: c.ledgerId, vendorId: c.vendorId, amount: c.amount })),
    });
  } catch (error) {
    console.error("admin/refund-reversals:", error);
    return Response.json({ error: "Couldn't record this refund reversal." }, { status: 500 });
  }
}
