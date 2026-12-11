import { verifyRequestUser } from "@/lib/serverAuth";
import { EMAIL_NOT_VERIFIED_CODE, isSellerEmailVerified, SELLER_EMAIL_NOT_VERIFIED_MESSAGE } from "@/lib/sellerEmailVerification";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { mintSequential } from "@/lib/humanIds";
import { applyPointsMovements, pointsLedgerId } from "@/lib/points/pointsLedger";
import { reverseOrderCommission } from "@/lib/commissionSettlementServer";
import { isValidDocId } from "@/lib/customerAccount/customerGuards";
import {
  SELLER_REPLACE_TARGETS,
  SELLER_RETURN_TARGETS,
  isLegalTransition,
  statusLabel,
  type ItemRequestType,
} from "@/lib/itemRequests";

// ---------------------------------------------------------------------------
// Advance an item-level Return / Replace request. SERVER-AUTHORITATIVE.
//
// itemRequests is create/update/delete:false for every client (firestore.rules),
// so this Admin-SDK route is the only way a request changes state. It enforces:
//
//   - WHO: admin may drive any legal transition; the seller who owns the item
//     may drive ONLY the replacement FULFILMENT stages (SELLER_PREPARING ->
//     READY_FOR_DELIVERY -> HANDED_OVER_TO_COURIER -> DELIVERED) on a replace,
//     or the SELLER_INSPECTION step on a return. The customer's pickup accept /
//     counter is a separate route (app/api/item-request/respond) — never here.
//   - PICKUP: a return's pickup is a negotiation. Admin PROPOSES a slot
//     (PICKUP_PROPOSED, requires a date/time), the customer accepts or counters
//     via the respond route, admin may RE-PROPOSE after a counter, then ASSIGNS
//     a partner (requires one) only once the slot is confirmed.
//   - WHAT: every move is checked against the state machine
//     (lib/itemRequests.isLegalTransition) — one step forward, or reject/cancel
//     from an early stage. No skipping, no rewinding, no leaving a terminal.
//   - MONEY: on REFUNDED (return) the stored, server-computed refund amount is
//     credited to the customer's reward points — the only refund mechanism
//     YOMICO has — exactly once (a credited flag + the one-way state machine
//     both prevent a double credit). The amount is never taken from the client.
//     A return whose parent order no longer exists is refused before any
//     credit, leaving everything unchanged.
//   - STOCK: on APPROVED (replace) one unit is taken from the product's stock
//     (stock down, sales up — the same conserved pair checkout uses); if the
//     product is out of stock the approval is refused rather than overselling.
//
// The original order's sellerOrders / orders roll-up and its 24h/72h SLA are
// never touched here: a replacement's lifecycle lives entirely on its own
// itemRequests document, so this cannot corrupt the parent order's fulfilment.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

type TransitionOutcome =
  | {
      kind: "ok";
      type: ItemRequestType;
      toStatus: string;
      userId: string | null;
      vendorId: string | null;
      itemName: string;
      creditedAmount: number; // >0 only when a refund was just credited
      userEmail: string | null;
      orderId: string | null;
    }
  | { kind: "error"; status: number; error: string; code?: string };

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) {
      return Response.json({ error: "Please sign in." }, { status: 401 });
    }

    if (
      !(await isWithinRateLimit(
        "item-request-transition",
        requester.uid,
        RATE_LIMIT_MAX,
        RATE_LIMIT_WINDOW_MS
      ))
    ) {
      return Response.json(
        { error: "Too many requests. Please try again shortly." },
        { status: 429 }
      );
    }

    let body: {
      requestId?: unknown;
      toStatus?: unknown;
      pickupAt?: unknown;
      pickupPartner?: unknown;
    };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }

    const requestId =
      typeof body.requestId === "string" ? body.requestId.trim() : "";
    const toStatus =
      typeof body.toStatus === "string" ? body.toStatus.trim() : "";

    if (!requestId || !toStatus) {
      return Response.json(
        { error: "Missing request id or target status." },
        { status: 400 }
      );
    }

    // Proposing (or re-proposing) a pickup slot REQUIRES a valid date/time from
    // the admin. `pickupAt` is an ISO datetime string or epoch millis (the
    // client combines its date + time inputs into one). Parsed here (cheap 400)
    // before the transaction; the enforcement that a slot MUST accompany a
    // PICKUP_PROPOSED move happens inside the transaction, once `from`/`to` and
    // the request type are known.
    let pickupProposedAt: Date | null = null;
    const rawPickupAt = body.pickupAt;
    if (
      rawPickupAt !== undefined &&
      rawPickupAt !== null &&
      rawPickupAt !== ""
    ) {
      const parsed =
        typeof rawPickupAt === "string" || typeof rawPickupAt === "number"
          ? new Date(rawPickupAt)
          : null;
      if (!parsed || Number.isNaN(parsed.getTime())) {
        return Response.json(
          { error: "A valid pickup date and time is required." },
          { status: 400 }
        );
      }
      pickupProposedAt = parsed;
    }

    // Delivery partner (courier), set by admin when ASSIGNING the pickup after
    // the customer has confirmed the slot. Trimmed and length-capped; never
    // trusted for identity.
    const pickupPartner =
      typeof body.pickupPartner === "string"
        ? body.pickupPartner.trim().slice(0, 120)
        : "";

    const db = getAdminDb();
    const reqRef = db.collection("itemRequests").doc(requestId);

    const outcome = await db.runTransaction<TransitionOutcome>(async (tx) => {
      // ---- READS FIRST ----
      const snap = await tx.get(reqRef);
      if (!snap.exists) {
        return { kind: "error", status: 404, error: "Request not found." };
      }

      const req = snap.data() as {
  type?: ItemRequestType;
  status?: string;
  vendorId?: string;
  userId?: string;

  pickup?: {
    requestedAt?: Timestamp;
    requestedBy?: string;
    proposedAt?: Timestamp;
    proposedBy?: string;
    customerResponse?: string;
    respondedAt?: Timestamp;
    counterAt?: Timestamp;
    counterCount?: number;
    confirmedAt?: Timestamp;
    scheduledAt?: Timestamp;
    scheduledBy?: string;
    partner?: string;
    assignedAt?: Timestamp;
    pickedUpAt?: Timestamp;
    receivedAt?: Timestamp;
  };

  userEmail?: string;
  orderId?: string;
  productId?: string;
  item?: { qty?: number; name?: string };
  refund?: { amount?: number; credited?: boolean };
  replacement?: Record<string, unknown>;
  history?: unknown[];

  // Replacement delivery assignment (written by the admin-only
  // assign-delivery route). Read here only to gate the handover step.
  deliveryCompanyId?: string;
  deliveryPartnerId?: string;
  shipmentNumber?: string;
};

      const type: ItemRequestType = req.type === "replace" ? "replace" : "return";
      const from = req.status || "REQUESTED";

      // ---- WHO ----
      const isAdmin = requester.isAdmin === true;
      const isSeller = !!req.vendorId && req.vendorId === requester.uid;
      if (!isAdmin && !isSeller) {
        return { kind: "error", status: 403, error: "Not authorized." };
      }

      // Only an admin-Approved seller may progress a return or replacement —
      // read from the vendor record by the verified uid, never the request.
      if (!isAdmin) {
        // Seller branch only: a seller needs a server-verified email
        // (lib/sellerEmailVerification.ts). Admins are unaffected.
        if (!isSellerEmailVerified(requester)) {
          return { kind: "error", status: 403, error: SELLER_EMAIL_NOT_VERIFIED_MESSAGE, code: EMAIL_NOT_VERIFIED_CODE };
        }
        const vendorSnap = await tx.get(
          db.collection("vendors").where("uid", "==", requester.uid).limit(1)
        );
        if (
          vendorSnap.empty ||
          (vendorSnap.docs[0].data() as { status?: unknown })?.status !== "Approved"
        ) {
          return { kind: "error", status: 403, error: "Your seller account is not approved for this action." };
        }
      }

      // ---- WHAT (state machine) ----
      // Admin may RE-PROPOSE a pickup slot after the customer counters: a
      // same-state move (PICKUP_PROPOSED -> PICKUP_PROPOSED) that the
      // forward-only isLegalTransition deliberately rejects, so it is allowed
      // here as an explicit, admin-only exception on returns.
      const isRepropose =
        isAdmin &&
        type === "return" &&
        from === "PICKUP_PROPOSED" &&
        toStatus === "PICKUP_PROPOSED";

      if (!isRepropose && !isLegalTransition(type, from, toStatus)) {
        return {
          kind: "error",
          status: 409,
          error: `Cannot move a ${type} from ${from} to ${toStatus}.`,
        };
      }

      // A seller may only run the stages their role owns: replacement
      // fulfilment on a replace, or the seller-inspection step on a return.
      if (!isAdmin) {
        const sellerTargets =
          type === "replace" ? SELLER_REPLACE_TARGETS : SELLER_RETURN_TARGETS;
        if (!sellerTargets.includes(toStatus)) {
          return {
            kind: "error",
            status: 403,
            error:
              type === "replace"
                ? "Sellers can only progress replacement fulfilment."
                : "Sellers can only confirm the return inspection.",
          };
        }
      }

      // ---- REPLACEMENT DELIVERY GATE (mandatory) ----
      // A replacement may not be handed to the courier until YOMICO has
      // assigned a Delivery Company + Delivery Person and a shipment number
      // exists — exactly like a normal order, where admin assigns delivery
      // before it ships. Enforced server-side so neither the seller UI nor a
      // direct API call can skip it. Only this one replace transition is
      // gated; all other transitions (returns, earlier replace steps) are
      // unchanged.
      if (
        type === "replace" &&
        from === "READY_FOR_DELIVERY" &&
        toStatus === "HANDED_OVER_TO_COURIER" &&
        !(req.deliveryCompanyId && req.deliveryPartnerId && req.shipmentNumber)
      ) {
        return {
          kind: "error",
          status: 409,
          error:
            "YOMICO delivery assignment is required before handover. Ask an admin to assign a Delivery Company and Delivery Person to this replacement.",
        };
      }

      // ---- PICKUP negotiation guards ----
      if (
        type === "return" &&
        toStatus === "PICKUP_PROPOSED" &&
        !pickupProposedAt
      ) {
        return {
          kind: "error",
          status: 400,
          error: "A valid pickup date and time is required.",
        };
      }
      if (
        type === "return" &&
        toStatus === "PICKUP_ASSIGNED" &&
        !pickupPartner
      ) {
        return {
          kind: "error",
          status: 400,
          error: "A delivery partner is required to assign the pickup.",
        };
      }

      const qtyNum = Number(req.item?.qty);
      const qty = Number.isFinite(qtyNum) && qtyNum > 0 ? qtyNum : 1;

      // ---- STOCK: replace approval takes a unit ----
      // Read the product BEFORE any write (transaction rule).
      let productRef: FirebaseFirestore.DocumentReference | null = null;
      if (type === "replace" && toStatus === "APPROVED" && req.productId) {
        productRef = db.collection("products").doc(req.productId);
        const productSnap = await tx.get(productRef);
        if (productSnap.exists) {
          const stock = Number(
            (productSnap.data() as { stock?: unknown }).stock ?? 0
          );
          if (stock < qty) {
            return {
              kind: "error",
              status: 409,
              error:
                "This product is out of stock, so a replacement can't be approved. Reject the request or process a return instead.",
            };
          }
        } else {
          // Unknown product — cannot reserve stock. Approve without touching
          // inventory rather than blocking a legitimate replacement.
          productRef = null;
        }
      }

      // ---- MONEY: refund credit on REFUNDED ----
      const now = Timestamp.now();
      const by = isAdmin ? "admin" : "seller";
      const history = Array.isArray(req.history) ? req.history : [];

      const update: Record<string, unknown> = {
        status: toStatus,
        updatedAt: now,
        history: [...history, { status: toStatus, at: now, by }],
      };

      let creditedAmount = 0;
      if (type === "return" && toStatus === "REFUNDED") {
        // PARENT ORDER GUARD. A refund pays back goods on a real order. When
        // the order this request belongs to is missing (deleted outside the
        // app — scripts/test/reconciliation reports those), the move is
        // refused here, before the refund number is minted or any point is
        // credited. Nothing in this transaction has been written yet, so the
        // request, the balance, the ledger and the seller's return deduction
        // all stay exactly as they were. How such a refund should be settled
        // is a separate business decision, not made here.
        const parentOrderId = typeof req.orderId === "string" ? req.orderId : "";
        const parentOrderSnap = isValidDocId(parentOrderId)
          ? await tx.get(db.collection("orders").doc(parentOrderId))
          : null;
        if (!parentOrderSnap?.exists) {
          return {
            kind: "error",
            status: 409,
            error:
              "The original order for this return no longer exists, so no refund can be credited. Nothing was changed.",
          };
        }

        const alreadyCredited = req.refund?.credited === true;
        const amountNum = Number(req.refund?.amount);
        const amount =
          Number.isFinite(amountNum) && amountNum > 0 ? amountNum : 0;

        // Human-readable refund number, minted once on the first (and only)
        // arrival at REFUNDED. Minted before the credit write below so the
        // counter read precedes every write in this transaction.
        // The customer's profile is read BEFORE mintSequential, which writes
        // its counter — every read must precede the first write.
        const refundUserRef =
          !alreadyCredited && amount > 0 && req.userId
            ? db.collection("users").doc(req.userId)
            : null;
        const refundUserSnap = refundUserRef ? await tx.get(refundUserRef) : null;

        const refundNumber = alreadyCredited
          ? null
          : await mintSequential(tx, db, "refund");

        if (refundUserRef && refundUserSnap && req.userId) {
          // The credit and its refunditem_{requestId} ledger row move together
          // (lib/points). "update", as before: a missing profile fails the
          // transition rather than creating one.
          applyPointsMovements(
            tx,
            db,
            {
              ref: refundUserRef,
              snap: refundUserSnap,
              uid: req.userId,
              email: req.userEmail || "",
              write: "update",
            },
            [
              {
                kind: "refund_item",
                id: pointsLedgerId.refundItem(requestId),
                requested: amount,
                refs: { requestId },
              },
            ]
          );
          creditedAmount = amount;
        }
        // Mark credited regardless, so a (state-machine-impossible) re-entry
        // can never pay twice.
        update.refund = {
          ...(req.refund || {}),
          credited: true,
          creditedAt: now,
          ...(refundNumber ? { refundNumber } : {}),
        };
      }

      // ---- PICKUP: negotiation + logistics writes ----
      // Every branch spreads the existing pickup map, so earlier fields
      // (the customer's counter, the confirmed slot, the partner) are preserved
      // as the request advances. The customer's own accept/counter is written
      // by the separate respond route; here are only the admin/seller steps.
      if (type === "return") {
        if (toStatus === "PICKUP_PROPOSED" && pickupProposedAt) {
          // Admin proposes, or re-proposes after a customer counter. Resets the
          // response to pending — a fresh acceptance is required for the new slot.
          update.pickup = {
            ...(req.pickup || {}),
            proposedAt: Timestamp.fromDate(pickupProposedAt),
            proposedBy: "admin",
            customerResponse: "pending",
          };
        } else if (toStatus === "PICKUP_CONFIRMED") {
          // Admin override-confirm (the customer's own accept goes through the
          // respond route). The agreed appointment is the proposed slot.
          update.pickup = {
            ...(req.pickup || {}),
            confirmedAt: now,
            scheduledBy: "admin",
            customerResponse: "accepted",
            ...(req.pickup?.proposedAt
              ? { scheduledAt: req.pickup.proposedAt }
              : {}),
          };
        } else if (toStatus === "PICKUP_ASSIGNED" && pickupPartner) {
          update.pickup = {
            ...(req.pickup || {}),
            partner: pickupPartner,
            assignedAt: now,
          };
        } else if (toStatus === "PICKED_UP") {
          update.pickup = { ...(req.pickup || {}), pickedUpAt: now };
        } else if (toStatus === "RECEIVED_BY_YOMICO") {
          update.pickup = { ...(req.pickup || {}), receivedAt: now };
        }
      }

      // ---- STOCK write for replace approval ----
      if (productRef) {
        tx.update(productRef, {
          stock: FieldValue.increment(-qty),
          sales: FieldValue.increment(qty),
        });
        update.replacement = {
          ...(req.replacement || {}),
          approvedAt: now,
          stockDecremented: true,
        };
      }

      // ---- STOCK reversal for a replace rejected/cancelled AFTER approval ----
      // Approving a replace reserved a unit (stock down, sales up) and set
      // replacement.stockDecremented. Moving it to a terminal REJECTED/CANCELLED
      // state must return that reservation, or the unit is silently lost and
      // `sales` stays inflated. Fires ONLY for a replace that actually
      // decremented (the flag), restoring the exact stored qty the approval
      // used — no client-supplied quantity — and clears the flag so it can
      // never reverse twice. REJECTED/CANCELLED are terminal, so isLegalTransition
      // refuses any re-transition; combined with the cleared flag, a retry can
      // perform no second reversal. Return requests are unaffected.
      if (
        type === "replace" &&
        (toStatus === "REJECTED" || toStatus === "CANCELLED") &&
        req.replacement?.stockDecremented === true &&
        typeof req.productId === "string" &&
        req.productId
      ) {
        tx.update(db.collection("products").doc(req.productId), {
          stock: FieldValue.increment(qty),
          sales: FieldValue.increment(-qty),
        });
        update.replacement = {
          ...(req.replacement || {}),
          stockDecremented: false,
          stockRestoredAt: now,
        };
      }

      tx.update(reqRef, update);

      return {
        kind: "ok",
        type,
        toStatus,
        userId: req.userId || null,
        vendorId: req.vendorId || null,
        itemName: req.item?.name || "an item",
        creditedAmount,
        userEmail: req.userEmail || null,
        orderId: typeof req.orderId === "string" && req.orderId ? req.orderId : null,
      };
    });

    if (outcome.kind === "error") {
      return Response.json(
        outcome.code ? { error: outcome.error, code: outcome.code } : { error: outcome.error },
        { status: outcome.status }
      );
    }

    // ---- post-commit, best-effort ----
    // (The refund's reward ledger row is written inside the transaction above.)

    // Commission: a return refunded AFTER the sale's commission was settled
    // gets its compensating reversal ledger entry (lib/commissionSettlement-
    // Server — its own transaction, idempotent per return; a no-op before
    // settlement). Only an admin can move a return to REFUNDED. If this fails
    // the settlement cron's reconciliation adds it later.
    if (outcome.type === "return" && outcome.toStatus === "REFUNDED" && outcome.orderId) {
      try {
        await reverseOrderCommission(db, outcome.orderId, { trigger: "item-return-refunded", actorUid: requester.uid });
      } catch (error) {
        console.error("item-request transition: commission reversal failed (cron will reconcile):", error);
      }
    }

    // Seller notification: a replacement just got approved, so the seller now
    // has a fulfilment task. Addressed by vendorId + role "seller", matching
    // lib/sellerOrderNotifications and the seller notifications page.
    if (
      outcome.type === "replace" &&
      outcome.toStatus === "APPROVED" &&
      outcome.vendorId
    ) {
      try {
        await db.collection("notifications").add({
          title: "Replacement to prepare",
          message: `A replacement for "${outcome.itemName}" was approved — please prepare and ship it.`,
          userId: outcome.vendorId,
          role: "seller",
          type: "order",
          read: false,
          createdAt: Timestamp.now(),
        });
      } catch (error) {
        console.error("item-request transition: seller notify failed:", error);
      }
    }

    // Customer notification.
    if (outcome.userId) {
      try {
        await db.collection("notifications").add({
          title:
            outcome.type === "replace"
              ? "Replacement Update"
              : "Return Update",
          message: `Your ${outcome.type} request is now ${statusLabel(
            outcome.type,
            outcome.toStatus
          )}.`,
          userId: outcome.userId,
          role: "customer",
          type: "refund",
          read: false,
          createdAt: Timestamp.now(),
        });
      } catch (error) {
        console.error("item-request transition: notify failed:", error);
      }
    }

    return Response.json({ success: true, status: outcome.toStatus });
  } catch (error) {
    console.error("item-request transition: unexpected failure:", error);
    return Response.json(
      { error: "Something went wrong. Please try again." },
      { status: 500 }
    );
  }
}
