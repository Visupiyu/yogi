import { verifyRequestUser } from "@/lib/serverAuth";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isValidDocId } from "@/lib/customerAccount/customerGuards";
import { resolveReconciliationCase, type ResolveInput } from "@/lib/commissionSettlementServer";

// ---------------------------------------------------------------------------
// ADMIN:  POST /api/admin/commission-reconciliation/[id]
//   { action: "resolve", allocations: [{ vendorId, lineIndex, qty, refundedValue }], note }
//   { action: "dismiss", note }
//   { action: "correct", decision: "resolve" | "dismiss", allocations?, note }
//
// Decides a pending reconciliation case (lib/commissionSettlementServer
// resolveReconciliationCase): one transaction, validated against the order
// (seller on the line, quantity sold, value no more than the line's seller-net
// value), audit-logged. A second ordinary decision is refused (409); a mistake
// is fixed by an audited CORRECTION that appends a new decision (the original
// is kept) and compensates the superseded attribution. A settled
// order then gets its reversal entry at once; an unsettled one is settled by
// the cron using the allocation. Moves no money.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Not authorized." }, { status: 403 });
    if (!(await isWithinRateLimit("admin-commission-reconciliation-decide", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }
    const { id } = await ctx.params;
    if (!isValidDocId(id)) return Response.json({ error: "Reconciliation case not found." }, { status: 404 });

    const body = (await request.json().catch(() => null)) as { action?: unknown; decision?: unknown; allocations?: unknown; note?: unknown } | null;
    const note = typeof body?.note === "string" ? body.note.trim().slice(0, 1000) : "";
    if (note.length < 5) return Response.json({ error: "Explain the decision in a note (at least 5 characters)." }, { status: 400 });
    let input: ResolveInput;
    if (body?.action === "resolve") {
      if (!Array.isArray(body.allocations)) return Response.json({ error: "allocations must be a list." }, { status: 400 });
      input = { action: "resolve", allocations: body.allocations as never, note };
    } else if (body?.action === "dismiss") {
      input = { action: "dismiss", note };
    } else if (body?.action === "correct" && (body.decision === "resolve" || body.decision === "dismiss")) {
      if (body.decision === "resolve" && !Array.isArray(body.allocations)) return Response.json({ error: "allocations must be a list." }, { status: 400 });
      input = { action: "correct", decision: body.decision, allocations: Array.isArray(body.allocations) ? (body.allocations as never) : [], note };
    } else {
      return Response.json({ error: "action must be resolve, dismiss or correct (with decision resolve or dismiss)." }, { status: 400 });
    }

    const result = await resolveReconciliationCase(getAdminDb(), id, input, { uid: requester.uid, email: requester.email || "" });
    if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
    return Response.json({
      success: true,
      status: result.status,
      orderId: result.orderId,
      revision: result.revision,
      reversals: (result.reversal?.entries || []).map((e) => ({ ledgerId: e.ledgerId, vendorId: e.vendorId, amount: e.amount })),
      compensations: (result.reversal?.compensations || []).map((c) => ({ ledgerId: c.ledgerId, vendorId: c.vendorId, amount: c.amount })),
    });
  } catch (error) {
    console.error("admin/commission-reconciliation POST:", error);
    return Response.json({ error: "Couldn't decide this case." }, { status: 500 });
  }
}
