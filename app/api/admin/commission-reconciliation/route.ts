import { verifyRequestUser } from "@/lib/serverAuth";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { COMMISSION_RECONCILIATION_COLLECTION } from "@/lib/commissionSettlement";

// ---------------------------------------------------------------------------
// ADMIN, READ-ONLY:  GET /api/admin/commission-reconciliation[?status=pending|resolved|dismissed|all]
//
// Completed refunds whose product / seller could not be attributed reliably
// (lib/commissionSettlement). No commission has been reversed for a PENDING
// case, and a pending case holds back settlement of an unsettled order.
// Each case lists the order's lines (seller, product, qty, seller-net value)
// so an admin can decide it via POST /api/admin/commission-reconciliation/[id],
// and carries its full decision history (original resolution + corrections).
// ?status=decided lists resolved and dismissed cases (for corrections).
// No customer name, phone, address or payment ids.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 120;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const STATUSES = new Set(["pending", "resolved", "dismissed"]);

export async function GET(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Not authorized." }, { status: 403 });
    if (!(await isWithinRateLimit("admin-commission-reconciliation", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }
    const status = new URL(request.url).searchParams.get("status") || "pending";
    const base = getAdminDb().collection(COMMISSION_RECONCILIATION_COLLECTION);
    const query = status === "decided" ? base.where("status", "in", ["resolved", "dismissed"]) : STATUSES.has(status) ? base.where("status", "==", status) : base;
    const snap = await query.limit(500).get();
    const iso = (v: unknown) => (v as { toDate?: () => Date } | null)?.toDate?.()?.toISOString() ?? null;
    const cases = snap.docs
      .map((d) => {
        const c = d.data();
        const resolution = c.resolution
          ? { ...c.resolution, actorEmail: undefined, decidedAt: iso(c.resolution.decidedAt) }
          : null;
        const corrections = Array.isArray(c.corrections)
          ? (c.corrections as Record<string, unknown>[]).map((x) => ({ ...x, actorEmail: undefined, decidedAt: iso(x.decidedAt) }))
          : [];
        return {
          id: d.id, orderId: c.orderId, corrections, revision: corrections.length, refundKey: c.refundKey, source: c.source, sourceId: c.sourceId, reason: c.reason,
          refundAmount: c.refundAmount, candidateVendorIds: c.candidateVendorIds, lines: c.lines, phase: c.phase,
          status: c.status, trigger: c.trigger, createdAt: iso(c.createdAt), resolution,
        };
      })
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return Response.json({ cases });
  } catch (error) {
    console.error("admin/commission-reconciliation GET:", error);
    return Response.json({ error: "Couldn't load reconciliation cases." }, { status: 500 });
  }
}
