import { Timestamp } from "firebase-admin/firestore";
import { verifyRequestUser } from "@/lib/serverAuth";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { loadCustomerProfile } from "@/lib/customerAccount/customerGuards";
import { payoutNow } from "@/lib/payoutEligibility";
import { listSupportOrders, placeTicketPayoutHold, resolveTicketOrderLine, type TicketOrderRef } from "@/lib/supportTicketHold";

// ---------------------------------------------------------------------------
// POST /api/support/tickets
//   { subject, category, message, orderId?, lineIndex?, clientRequestId?, channel? }
// — open a support ticket and tell admin about it. ONE secure ticket system
// for the website AND the Customer App (Authorization: Bearer <Firebase ID
// token>); firestore.rules no longer let any client create a ticket directly. When the
// customer names one product line of THEIR OWN order and the category is a
// complaint about it, that line's seller payout is held (lib/supportTicketHold).
// GET  /api/support/tickets — the caller's own recent orders and lines, for the form.
//
// The page used to write the ticket, then an admin notification, from the
// browser. firestore.rules refuse a browser-written admin notification, so
// that second write threw: the ticket saved, but the customer never saw a
// confirmation and admin was never told. Both writes now happen here, owned
// by the verified token (userId AND userEmail), in one batch.
//
// Duplicate submissions: a client may send clientRequestId (8–64 of
// [A-Za-z0-9_-], one per submission attempt, reused on retry). The ticket id
// is then derived from (caller, clientRequestId) and created once — a retried
// or double-tapped submission returns the SAME ticket and places no second
// hold. Without it, a repeat complaint on an already-held line is still
// recorded "already-held" (lib/payoutHoldsServer refuses a second hold).
// channel ("web" | "app") is informational only and never trusted for access.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

const CLIENT_REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** A repeated submission: the original ticket, and no second hold. */
function duplicateResponse(id: string, data: Record<string, unknown> | undefined) {
  const ref = data?.orderRef as { productName?: unknown } | undefined;
  const hold = data?.payoutHold as { status?: unknown } | undefined;
  return Response.json({
    success: true,
    id,
    duplicate: true,
    ...(ref ? { linkedProduct: ref.productName, payoutHold: hold?.status ?? null } : {}),
  });
}

function field(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s && s.length <= max ? s : null;
}

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!(await isWithinRateLimit("support-ticket", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }

    let body: { subject?: unknown; category?: unknown; message?: unknown; orderId?: unknown; lineIndex?: unknown; clientRequestId?: unknown; channel?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }
    const subject = field(body.subject, 200);
    const message = field(body.message, 2000);
    const category = field(body.category, 100) || "General";
    if (!subject) return Response.json({ error: "Please enter a subject (up to 200 characters)." }, { status: 400 });
    if (!message) return Response.json({ error: "Please describe the issue (up to 2000 characters)." }, { status: 400 });
    if (body.clientRequestId !== undefined && !(typeof body.clientRequestId === "string" && CLIENT_REQUEST_ID.test(body.clientRequestId))) {
      return Response.json({ error: "Invalid clientRequestId." }, { status: 400 });
    }
    const clientRequestId = typeof body.clientRequestId === "string" ? body.clientRequestId : null;
    const channel = body.channel === "app" ? "app" : "web";

    const db = getAdminDb();
    let orderRef: TicketOrderRef | null = null;
    if (body.orderId !== undefined && body.orderId !== null && body.orderId !== "") {
      const resolved = await resolveTicketOrderLine(db, requester.uid, body.orderId, body.lineIndex);
      if (!resolved.ok) return Response.json({ error: resolved.error }, { status: resolved.status });
      orderRef = resolved.ref;
    }
    const profile = await loadCustomerProfile(db, requester.uid);
    const now = Timestamp.now();
    const ticketRef = clientRequestId
      ? db.collection("tickets").doc(`t_${requester.uid}_${clientRequestId}`)
      : db.collection("tickets").doc();
    if (clientRequestId) {
      const prior = await ticketRef.get();
      if (prior.exists) return duplicateResponse(ticketRef.id, prior.data());
    }
    const batch = db.batch();
    batch.create(ticketRef, {
      userId: requester.uid,
      userEmail: requester.email || "",
      customerName: profile.displayName,
      subject,
      category,
      message,
      status: "Open",
      adminReply: "",
      createdAt: now,
      channel,
      ...(clientRequestId ? { clientRequestId } : {}),
      ...(orderRef ? { orderRef } : {}),
    });
    batch.set(db.collection("notifications").doc(), {
      title: "New Support Ticket",
      message: subject,
      role: "admin",
      type: "support",
      read: false,
      createdAt: now,
    });
    try {
      await batch.commit();
    } catch (error) {
      // Lost a race with the same clientRequestId: the other submission won.
      if (clientRequestId && (error as { code?: unknown })?.code === 6) {
        return duplicateResponse(ticketRef.id, (await ticketRef.get()).data());
      }
      throw error;
    }
    // After the ticket exists: hold ONLY the named line (same workflow as an admin hold).
    const payoutHold = orderRef
      ? await placeTicketPayoutHold(db, { ticketId: ticketRef.id, subject, category, ref: orderRef }, payoutNow())
      : null;
    return Response.json({ success: true, id: ticketRef.id, ...(payoutHold ? { linkedProduct: orderRef!.productName, payoutHold } : {}) });
  } catch (error) {
    console.error("support ticket failed:", error);
    return Response.json({ error: "Couldn't create your ticket. Please try again." }, { status: 500 });
  }
}

export async function GET(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    const orders = await listSupportOrders(getAdminDb(), requester.uid);
    return Response.json({ orders });
  } catch (error) {
    console.error("support ticket orders failed:", error);
    return Response.json({ error: "Couldn't load your orders." }, { status: 500 });
  }
}
