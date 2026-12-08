// SERVER-ONLY (Admin SDK). The seller-borne courier leg that has no event of
// its own in the system: RTO — a seller's forward shipment returned to the
// seller UNDELIVERED. Recorded by an admin; charged at the owner-confirmed
// FIXED rate (lib/sellerCharges, 2026-12-09) — nothing is typed in as an
// amount:
//
//   RTO ................... ₹49 TOTAL per shipment (owner-confirmed): the
//                           whole courier cost of the undelivered shipment —
//                           NOT forward ₹49 + a further ₹49 for the return.
//                           An undelivered order never reaches the
//                           delivered-orders earnings that normally charge
//                           the forward ₹49, so this entry is the shipment's
//                           only courier charge; it marks the record
//                           (rtoForwardCharged) so the payable never charges
//                           a forward ₹49 for that shipment on top of it.
//
// Return pickup, replacement delivery and replacement pickup are NOT recorded
// here: they are derived from each request's own status (lib/sellerCharges
// requestCourierCharges, applied in lib/vendorPayable), which already makes a
// second charge for the same leg impossible. (This ledger briefly accepted
// admin-entered actual-invoice amounts for those legs; that was superseded by
// the fixed charges before release and no such entry exists.)
//
// Immutable, idempotent history:
//   - one RTO charge per (order, seller) shipment: deterministic id + tx.create;
//   - a wrongly recorded RTO is VOIDED by a separate adjustment entry with a
//     note — the original is never edited or deleted;
//   - the seller's own sellerOrders record carries the running total
//     (logisticsChargesTotal) that lib/vendorPayable subtracts — never a
//     negative payable (a shortfall is carried forward / recovered as usual).
// Every entry: admin actor, note, audit_logs entry, seller notification.

import { FieldValue, Timestamp, type Firestore } from "firebase-admin/firestore";
import { itemKeyForOrderIndex } from "@/lib/itemRequests";
import { FIXED_COURIER_CHARGE, SELLER_CHARGES_POLICY_VERSION } from "@/lib/sellerCharges";

export const SELLER_LOGISTICS_COLLECTION = "sellerLogisticsCharges";

export type LogisticsInput =
  | { action: "record"; leg: "rto"; orderId: string; vendorId: string; courierReference: string; note: string }
  | { action: "void"; chargeId: string; note: string };

type Line = { lineIndex: number; itemKey: string; productId: string; qty: number };
type Result =
  | { ok: true; id: string; vendorId: string; orderId: string; amount: number; total: number }
  | { ok: false; status: number; error: string };

const REF = /^[A-Za-z0-9_\-/:.#]{3,100}$/;
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function rtoChargeId(orderId: string, vendorId: string): string {
  return `rto_${orderId}_${vendorId}`.replace(/[^A-Za-z0-9_~-]/g, "-");
}

export async function applyLogisticsCharge(
  db: Firestore,
  input: LogisticsInput,
  actor: { uid: string; email: string },
  now: Date = new Date()
): Promise<Result> {
  if (input.note.trim().length < 5) return { ok: false, status: 400, error: "Explain the charge in a note (at least 5 characters)." };
  if (input.action === "void") return voidCharge(db, input, actor, now);
  if (!REF.test(input.courierReference.trim())) return { ok: false, status: 400, error: "Enter the courier AWB / RTO reference for this shipment." };
  const { orderId, vendorId } = input;

  return db.runTransaction<Result>(async (tx) => {
    const id = rtoChargeId(orderId, vendorId);
    const ref = db.collection(SELLER_LOGISTICS_COLLECTION).doc(id);
    const recordRef = db.collection("sellerOrders").doc(`${orderId}_${vendorId}`);
    const [orderSnap, record, existing] = await Promise.all([
      tx.get(db.collection("orders").doc(orderId)),
      tx.get(recordRef),
      tx.get(ref),
    ]);
    if (!orderSnap.exists || !record.exists) return { ok: false, status: 404, error: "That seller has no shipment on this order." };
    if (existing.exists) return { ok: false, status: 409, error: "An RTO has already been recorded for this shipment (once per shipment; void it if it was recorded in error)." };
    const order = orderSnap.data() || {};
    const fulfilment = (record.get("itemFulfilment") || {}) as Record<string, { status?: unknown }>;
    const lines: Line[] = [];
    (Array.isArray(order.items) ? order.items : []).forEach((item: { qty?: unknown; quantity?: unknown }, i: number) => {
      const k = itemKeyForOrderIndex(order as never, i);
      if (k && k.vendorId === vendorId) lines.push({ lineIndex: i, itemKey: k.itemKey, productId: k.productId, qty: Number(item?.qty ?? item?.quantity) || 1 });
    });
    if (lines.length === 0) return { ok: false, status: 404, error: "That seller has no lines on this order." };
    // RTO means the shipment was NOT delivered.
    if (order.status === "Delivered" || lines.some((l) => fulfilment[l.itemKey]?.status === "Delivered")) {
      return { ok: false, status: 409, error: "This seller's shipment is recorded as delivered, so it was not returned to origin." };
    }
    // ₹49 TOTAL for the shipment — it replaces (never adds to) the forward ₹49.
    const amount = FIXED_COURIER_CHARGE;
    const at = Timestamp.fromDate(now);
    const courierReference = input.courierReference.trim();
    tx.create(ref, {
      kind: "charge", leg: "rto", orderId, vendorId, lines, amount,
      components: { rtoShipment: amount, replacesForwardCharge: true }, policyVersion: SELLER_CHARGES_POLICY_VERSION,
      allocation: "shipment", courierReference, note: input.note.trim(),
      recordedBy: actor.uid, recordedByEmail: actor.email, createdAt: at,
    });
    tx.update(recordRef, { logisticsChargesTotal: FieldValue.increment(amount), rtoForwardCharged: true, updatedAt: at });
    tx.set(db.collection("audit_logs").doc(), {
      actorUid: actor.uid, actorEmail: actor.email, action: "seller_logistics_charge", targetId: id,
      details: { leg: "rto", orderId, vendorId, lines, amount, components: { rtoShipment: amount, replacesForwardCharge: true }, courierReference, note: input.note.trim() },
      createdAt: at,
    });
    tx.set(db.collection("notifications").doc(), {
      userId: vendorId, role: "seller", type: "payout", read: false, createdAt: at,
      title: "Return to origin (RTO) charge",
      message: `Your shipment on order ${orderId} was returned undelivered (courier ref ${courierReference}). A fixed RTO charge of ₹${amount.toLocaleString("en-IN")} for this shipment (in place of the forward delivery charge, not in addition to it) will be deducted from your earnings.`,
    });
    const prior = Number(record.get("logisticsChargesTotal")) || 0;
    return { ok: true, id, vendorId, orderId, amount, total: round2(prior + amount) };
  });
}

async function voidCharge(db: Firestore, input: Extract<LogisticsInput, { action: "void" }>, actor: { uid: string; email: string }, now: Date): Promise<Result> {
  const baseRef = db.collection(SELLER_LOGISTICS_COLLECTION).doc(input.chargeId);
  const voidRef = db.collection(SELLER_LOGISTICS_COLLECTION).doc(`${input.chargeId}~void`);
  return db.runTransaction<Result>(async (tx) => {
    const [base, voided] = await Promise.all([tx.get(baseRef), tx.get(voidRef)]);
    if (!base.exists || base.get("kind") !== "charge") return { ok: false, status: 404, error: "Charge not found." };
    if (voided.exists) return { ok: false, status: 409, error: "This charge is already voided." };
    const orderId = String(base.get("orderId"));
    const vendorId = String(base.get("vendorId"));
    const recordRef = db.collection("sellerOrders").doc(`${orderId}_${vendorId}`);
    const record = await tx.get(recordRef);
    if (!record.exists) return { ok: false, status: 404, error: "That seller has no record for this order." };
    const amount = -(Number(base.get("amount")) || 0);
    const at = Timestamp.fromDate(now);
    tx.create(voidRef, {
      kind: "adjustment", voids: input.chargeId, leg: base.get("leg"), orderId, vendorId, amount,
      note: input.note.trim(), recordedBy: actor.uid, recordedByEmail: actor.email, createdAt: at,
    });
    tx.update(recordRef, { logisticsChargesTotal: FieldValue.increment(amount), rtoForwardCharged: false, updatedAt: at });
    tx.set(db.collection("audit_logs").doc(), {
      actorUid: actor.uid, actorEmail: actor.email, action: "seller_logistics_void", targetId: voidRef.id,
      details: { voids: input.chargeId, orderId, vendorId, amount, note: input.note.trim() },
      createdAt: at,
    });
    tx.set(db.collection("notifications").doc(), {
      userId: vendorId, role: "seller", type: "payout", read: false, createdAt: at,
      title: "RTO charge cancelled",
      message: `The RTO charge of ₹${(-amount).toLocaleString("en-IN")} on order ${orderId} was recorded in error and has been cancelled.`,
    });
    const prior = Number(record.get("logisticsChargesTotal")) || 0;
    return { ok: true, id: voidRef.id, vendorId, orderId, amount, total: round2(prior + amount) };
  });
}
