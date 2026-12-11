import { verifyRequestUser } from "@/lib/serverAuth";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isValidDocId } from "@/lib/customerAccount/customerGuards";
import { applyLogisticsCharge, type LogisticsInput } from "@/lib/sellerLogisticsServer";

// ---------------------------------------------------------------------------
// ADMIN:  POST /api/admin/seller-logistics-charges
//   { action: "record", leg: "rto", orderId, vendorId, courierReference, note }
//   { action: "void", chargeId, note }
//
// Records an RTO (a seller's shipment returned undelivered) at the FIXED
// courier charges (lib/sellerLogisticsServer, lib/sellerCharges): no amount is
// entered. Once per shipment; a mistake is voided by a separate entry, never
// edited. Audit-logged; the seller is notified. Return pickup and replacement
// legs need no entry: they follow from the request's own status.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Not authorized." }, { status: 403 });
    if (!(await isWithinRateLimit("admin-logistics-charges", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const note = typeof body?.note === "string" ? body.note.slice(0, 1000) : "";
    const courierReference = typeof body?.courierReference === "string" ? body.courierReference : "";
    let input: LogisticsInput;
    if (body?.action === "void") {
      if (typeof body.chargeId !== "string" || !/^[A-Za-z0-9_~-]{3,400}$/.test(body.chargeId)) return Response.json({ error: "Invalid charge." }, { status: 400 });
      input = { action: "void", chargeId: body.chargeId, note };
    } else if (body?.action === "record" && body.leg === "rto") {
      if (typeof body.orderId !== "string" || !isValidDocId(body.orderId) || typeof body.vendorId !== "string" || !isValidDocId(body.vendorId)) {
        return Response.json({ error: "Invalid order or seller." }, { status: 400 });
      }
      input = { action: "record", leg: "rto", orderId: body.orderId, vendorId: body.vendorId, courierReference, note };
    } else {
      return Response.json({ error: "action must be record (leg rto) or void. Return and replacement legs are charged automatically." }, { status: 400 });
    }
    const result = await applyLogisticsCharge(getAdminDb(), input, { uid: requester.uid, email: requester.email || "" });
    if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
    return Response.json({ success: true, id: result.id, amount: result.amount, total: result.total });
  } catch (error) {
    console.error("admin/seller-logistics-charges:", error);
    return Response.json({ error: "Couldn't record this logistics charge." }, { status: 500 });
  }
}
