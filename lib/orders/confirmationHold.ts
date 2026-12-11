// ==========================================
// YOMICO Marketplace
// lib/orders/confirmationHold.ts
// ==========================================
//
// R3 — orders REFUSED at admin confirmation for a Combo integrity reason
// (app/api/confirm-order: 409 COMBO_TAX_UNRESOLVED / COMBO_PRODUCT_MISSING).
//
// Such an order stays Pending. For an ONLINE order the money is ALREADY
// CAPTURED: an online order is created only after Razorpay reports the payment
// captured (lib/onlineOrder / lib/mobileOnlineOrder, called by the finalize
// routes and the payment.captured webhook — authorized-only payments never
// become orders). A Pay-on-Delivery order has taken no money.
//
// confirm-order's refusal still writes NOTHING. Blocked orders are FOUND by
// re-running confirm-order's Combo checks read-only (comboConfirmationBlock,
// below, over the same product and productTaxPrivate documents; the tests
// check it agrees with the real route). An admin then tracks the case in a
// server-only HOLD (orderConfirmationHolds/{orderId}; firestore.rules'
// default deny — no browser can read or write it), created only by an
// explicit admin action. The hold is a TRACKING and AUDIT record only:
//   - it never changes the order, its payment or refund fields, stock, seller
//     records, earnings or payouts;
//   - money moves only through the EXISTING server routes: cancel-order (which
//     records the refund obligation, restores stock and points exactly once)
//     and admin/orders/{id}/refund (Razorpay refund with its own claim lock and
//     lost-response recovery — never refunds twice);
//   - the payment state shown is DERIVED from the stored order, never assumed
//     from the 409 and never from a gateway call here.
//
// Pure (no Firestore / network); the admin page and tests import it.

import { resolveComboInvoiceTax } from "../products/comboTax";

export const CONFIRMATION_HOLDS_COLLECTION = "orderConfirmationHolds";

/** The confirm-order refusal codes that open a hold. */
export const HOLD_REASON_CODES = ["COMBO_TAX_UNRESOLVED", "COMBO_PRODUCT_MISSING"] as const;
export type HoldReasonCode = (typeof HOLD_REASON_CODES)[number];

/** Where the customer's money stands, derived from the stored order. */
export type HoldPaymentState =
  | "cod-unpaid"         // Pay on Delivery: nothing was collected
  | "captured"           // online: captured, no refund recorded
  | "refund-required"    // a refund is owed (recorded by cancel-order), nothing sent yet
  | "refund-processing"  // Razorpay accepted the refund (or a manual one was initiated)
  | "refund-failed"      // the automatic refund did not go through — money NOT returned
  | "refunded"           // money returned
  | "unknown";           // anything else: verify in the Razorpay dashboard first

/** Where the ORDER stands. */
export type HoldOrderState = "open" | "confirmed" | "cancelled" | "other";

type OrderFacts = {
  status?: unknown;
  paymentMethod?: unknown;
  paymentStatus?: unknown;
  refundStatus?: unknown;
};

const str = (v: unknown) => (typeof v === "string" ? v : "");

export function holdPaymentState(order: OrderFacts | null | undefined): HoldPaymentState {
  const o = order ?? {};
  const refund = str(o.refundStatus);
  if (refund === "Refunded") return "refunded";
  if (refund === "Processing") return "refund-processing";
  if (refund === "Failed") return "refund-failed";
  if (refund === "Required") return "refund-required";
  if (refund) return "unknown";
  const method = str(o.paymentMethod);
  const paid = str(o.paymentStatus);
  if (method === "ONLINE") return paid === "Paid" ? "captured" : "unknown";
  if (method && method !== "ONLINE") return paid === "Paid" ? "unknown" : "cod-unpaid";
  return "unknown";
}

export function holdOrderState(order: OrderFacts | null | undefined): HoldOrderState {
  const s = str(order?.status);
  if (s === "Pending") return "open";
  if (s === "Cancelled") return "cancelled";
  if (s === "") return "other";
  return "confirmed"; // Confirmed or any later fulfilment state
}

/**
 * Whether the hold may be CLOSED by an admin: only once the customer's case is
 * finished — the order was confirmed, or it was cancelled AND no money is held
 * (Pay on Delivery, or the refund is recorded as Refunded) AND the customer
 * has been told. Never while money is captured, owed, in flight or unclear.
 */
export function canCloseHold(order: OrderFacts | null | undefined, customerContacted: boolean): boolean {
  const os = holdOrderState(order);
  if (os === "confirmed") return true;
  if (os !== "cancelled") return false;
  const ps = holdPaymentState(order);
  return (ps === "cod-unpaid" || ps === "refunded") && customerContacted;
}

export type HoldNextAction = { code: string; text: string };

/** The documented next step for an admin (no customer or payment identifiers in it). */
export function holdNextAction(order: OrderFacts | null | undefined, customerContacted: boolean): HoldNextAction {
  const os = holdOrderState(order);
  const ps = holdPaymentState(order);
  if (os === "confirmed") {
    return { code: "resolved-confirmed", text: "Resolved: the order was confirmed after the Combo was corrected. Close the hold." };
  }
  if (ps === "unknown") {
    return {
      code: "verify-payment",
      text: "The payment state is unclear. Check this order's payment in the Razorpay dashboard before cancelling or refunding. Do not refund, cancel or mark anything paid without gateway evidence.",
    };
  }
  if (os === "open") {
    if (ps === "cod-unpaid") {
      return {
        code: "fix-or-cancel-cod",
        text: "No money was collected (Pay on Delivery). Fix the Combo (its tax record / HSN, or restore the product) and confirm again, or cancel the order and tell the customer.",
      };
    }
    if (ps === "captured") {
      return {
        code: "fix-or-cancel-paid",
        text: "The customer has PAID. Fix the Combo (its tax record / HSN, or restore the product) and confirm again. If it can't be fixed promptly, cancel the order (this records the refund owed), then refund it from Orders, and tell the customer. Never mark the order paid, confirmed or delivered to clear this.",
      };
    }
  }
  if (ps === "refund-required") {
    return { code: "refund", text: "A refund is owed and nothing has been sent. Refund it from Orders → Refund (a repeat never refunds twice), or refund in Razorpay and record it." };
  }
  if (ps === "refund-processing") {
    return { code: "sync-refund", text: "Razorpay accepted the refund. Use Sync in Orders until it settles. Do not start another refund." };
  }
  if (ps === "refund-failed") {
    return { code: "retry-refund", text: "The automatic refund did NOT go through — the money has not been returned. Retry the refund from Orders (it recovers a refund Razorpay already accepted, never refunds twice), or refund in Razorpay and record it." };
  }
  if (os === "cancelled" && (ps === "refunded" || ps === "cod-unpaid")) {
    return customerContacted
      ? { code: "close", text: "Cancelled and settled, and the customer was told. Close the hold." }
      : { code: "tell-customer", text: "Cancelled and settled. Tell the customer what happened (record it here), then close the hold." };
  }
  return { code: "review", text: "Review this order in Orders." };
}

// ---------------- diagnosis (mirrors app/api/confirm-order) ----------------

export type ComboConfirmationBlock = { code: HoldReasonCode; productIds: string[] };

/** The product a stored order line is for (productId, else id) — as confirm-order. */
export function lineProductIdOf(it: unknown): string {
  const l = (it && typeof it === "object" ? it : {}) as { productId?: unknown; id?: unknown };
  if (typeof l.productId === "string" && l.productId) return l.productId;
  return typeof l.id === "string" ? l.id : "";
}

/** Every product id confirm-order would read for these lines (by `id` and by productId). */
export function orderProductIdsToRead(items: unknown[]): string[] {
  const ids = new Set<string>();
  for (const it of items) {
    const l = (it && typeof it === "object" ? it : {}) as { id?: unknown };
    if (typeof l.id === "string" && l.id) ids.add(l.id);
    const pid = lineProductIdOf(it);
    if (pid) ids.add(pid);
  }
  return [...ids];
}

/**
 * Would app/api/confirm-order refuse this order for a Combo reason, given the
 * product documents (null = missing) and productTaxPrivate records it reads?
 * Same order of checks: a Combo line whose product is missing first, then
 * every Combo product's resolveComboInvoiceTax. null = no Combo block.
 * Read-only: callers pass what they read; nothing is written.
 */
export function comboConfirmationBlock(
  items: unknown[],
  productDocs: Record<string, unknown | null>,
  taxExists: Record<string, boolean>,
  taxDocs: Record<string, unknown>
): ComboConfirmationBlock | null {
  const missing = [
    ...new Set(
      items
        .filter((it) => (it as { listingType?: unknown } | null)?.listingType === "set")
        .map((it) => lineProductIdOf(it))
        .filter((id) => !id || productDocs[id] == null)
        .map((id) => id || "(no product id)")
    ),
  ];
  if (missing.length > 0) return { code: "COMBO_PRODUCT_MISSING", productIds: missing };
  const unresolved = Object.keys(productDocs)
    .filter((id) => (productDocs[id] as { listingType?: unknown } | null)?.listingType === "set")
    .filter((id) => !resolveComboInvoiceTax(productDocs[id], taxExists[id] === true, taxDocs[id]).ok);
  return unresolved.length > 0 ? { code: "COMBO_TAX_UNRESOLVED", productIds: unresolved } : null;
}

// ---------------- admin actions ----------------

export const HOLD_ACTIONS = ["note", "customer-contacted", "close"] as const;
export type HoldAction = (typeof HOLD_ACTIONS)[number];
export const HOLD_CONTACT_CHANNELS = ["email", "phone", "whatsapp", "other"] as const;
export type HoldContactChannel = (typeof HOLD_CONTACT_CHANNELS)[number];

export const HOLD_NOTE_MAX = 500;
/** Client-generated idempotency key: a repeated or retried request with the same id is recorded once. */
export const HOLD_ACTION_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
/** Entries kept on the hold itself (every action is also in audit_logs). */
export const HOLD_ACTIONS_KEPT = 50;

export type HoldActionInput = { action: HoldAction; actionId: string; note: string; channel: HoldContactChannel | null };

export function parseHoldAction(body: unknown): { ok: true; value: HoldActionInput } | { ok: false; error: string } {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const action = b.action;
  if (typeof action !== "string" || !(HOLD_ACTIONS as readonly string[]).includes(action)) {
    return { ok: false, error: `action must be one of ${HOLD_ACTIONS.join(", ")}.` };
  }
  if (typeof b.actionId !== "string" || !HOLD_ACTION_ID_PATTERN.test(b.actionId)) {
    return { ok: false, error: "A valid actionId is required." };
  }
  const note = b.note === undefined ? "" : b.note;
  if (typeof note !== "string" || note.length > HOLD_NOTE_MAX) {
    return { ok: false, error: `note must be text of at most ${HOLD_NOTE_MAX} characters.` };
  }
  let channel: HoldContactChannel | null = null;
  if (action === "customer-contacted") {
    if (typeof b.channel !== "string" || !(HOLD_CONTACT_CHANNELS as readonly string[]).includes(b.channel)) {
      return { ok: false, error: `channel must be one of ${HOLD_CONTACT_CHANNELS.join(", ")}.` };
    }
    channel = b.channel as HoldContactChannel;
  }
  if (action === "note" && !note.trim()) return { ok: false, error: "A note is required." };
  return { ok: true, value: { action: action as HoldAction, actionId: b.actionId, note: note.trim(), channel } };
}

/** The audit_logs document id for one hold action (the idempotency record). */
export function holdActionAuditId(orderId: string, actionId: string): string {
  return `orderHold_${orderId}_${actionId}`;
}
