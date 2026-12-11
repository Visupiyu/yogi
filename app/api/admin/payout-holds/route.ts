import { verifyRequestUser } from "@/lib/serverAuth";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isValidDocId } from "@/lib/customerAccount/customerGuards";
import { payoutNow } from "@/lib/payoutEligibility";
import { applyPayoutHoldAction, listPayoutReview, PAYOUT_HOLD_REASONS, type PayoutHoldInput, type PayoutHoldReason } from "@/lib/payoutHoldsServer";

// ---------------------------------------------------------------------------
// ADMIN:  POST /api/admin/payout-holds
//   { action: "hold", orderId, vendorId, lineIndex, reason, note }
//   { action: "release", orderId, vendorId, lineIndex, note }
//   { action: "confirm-delivery", orderId, vendorId, lineIndex, deliveredAt, note }
//
// Holds or releases ONE product line's payout (complaint, dispute, disputed
// delivery), or confirms the delivery time of a line that has none
// (lib/payoutHoldsServer). Audit-logged; the seller is told about their own
// product only. Moves no money.
//
// ADMIN:  GET /api/admin/payout-holds — READ-ONLY list of every product line
// held for delivery review (no trusted delivery time) or an open issue, with
// amounts (lib/payoutHoldsServer listPayoutReview). Writes nothing.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Not authorized." }, { status: 403 });
    if (!(await isWithinRateLimit("admin-payout-holds", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const orderId = typeof body?.orderId === "string" ? body.orderId : "";
    const vendorId = typeof body?.vendorId === "string" ? body.vendorId : "";
    const lineIndex = body?.lineIndex;
    const note = typeof body?.note === "string" ? body.note.trim().slice(0, 1000) : "";
    if (!isValidDocId(orderId) || !isValidDocId(vendorId)) return Response.json({ error: "Invalid order or seller." }, { status: 400 });
    if (typeof lineIndex !== "number" || !Number.isInteger(lineIndex) || lineIndex < 0) return Response.json({ error: "Invalid line." }, { status: 400 });
    if (note.length < 5) return Response.json({ error: "Explain the action in a note (at least 5 characters)." }, { status: 400 });

    let input: PayoutHoldInput;
    if (body?.action === "hold") {
      if (!(PAYOUT_HOLD_REASONS as readonly unknown[]).includes(body.reason)) return Response.json({ error: "Choose a hold reason." }, { status: 400 });
      input = { action: "hold", orderId, vendorId, lineIndex, reason: body.reason as PayoutHoldReason, note };
    } else if (body?.action === "release") {
      input = { action: "release", orderId, vendorId, lineIndex, note };
    } else if (body?.action === "confirm-delivery") {
      if (typeof body.deliveredAt !== "string") return Response.json({ error: "deliveredAt is required." }, { status: 400 });
      input = { action: "confirm-delivery", orderId, vendorId, lineIndex, deliveredAt: body.deliveredAt, note };
    } else {
      return Response.json({ error: "action must be hold, release or confirm-delivery." }, { status: 400 });
    }

    const result = await applyPayoutHoldAction(getAdminDb(), input, { uid: requester.uid, email: requester.email || "" }, payoutNow());
    if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
    return Response.json({ success: true, itemKey: result.itemKey });
  } catch (error) {
    console.error("admin/payout-holds:", error);
    return Response.json({ error: "Couldn't update this payout hold." }, { status: 500 });
  }
}

export async function GET(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Not authorized." }, { status: 403 });
    if (!(await isWithinRateLimit("admin-payout-holds-list", requester.uid, 30, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }
    return Response.json(await listPayoutReview(getAdminDb()));
  } catch (error) {
    console.error("admin/payout-holds list:", error);
    return Response.json({ error: "Couldn't load payout holds." }, { status: 500 });
  }
}
