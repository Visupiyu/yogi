// ---------------------------------------------------------------------------
// SELLER PAYOUT ELIGIBILITY — per PRODUCT (order line), pure, dependency-free
// apart from the existing return-window and line-identity rules it reuses.
//
// The approved YOMICO rule (confirmed 2026-12-08):
//   - Each line's hold starts from ITS OWN trusted successful-delivery time —
//     never order creation, payment, dispatch or shipment.
//   - It is held for the LATER of 7 days and that line's own seller-set return
//     window (lib/returnEligibility lineReturnDays, 1–30 days, snapshotted on
//     the line), so money is never released while the customer may still ask
//     for a return. Eligible only AFTER the window's last instant (the return
//     window accepts a request AT its end, lib/returnEligibility).
//   - It stays held while a replacement, an admin-placed complaint/dispute
//     hold, an unattributable request, an open legacy order-level return or a
//     pending commission reconciliation is unresolved.
//   - A missing, invalid or future delivery time is NEVER guessed (no
//     updatedAt fallback): the line is held for admin review until an admin
//     confirms its delivery time (app/api/admin/payout-holds).
//   - An open RETURN already removes the line's earning (lib/vendorPayable's
//     existing returnDeductionForOrder), so it is not held a second time; it
//     is reported as "open refunds" instead.
//   - Only the affected line / seller is held. Other lines of the same seller
//     and other sellers on the order are evaluated on their own.
//
// Paid on YOMICO's payout dates only: the 10th, 20th and 30th of each month
// (IST); in February, whose month has no 30th, the last day of the month.
// ---------------------------------------------------------------------------

import { addReturnDays, lineReturnDays } from "@/lib/returnEligibility";
import { itemKeyForOrderIndex } from "@/lib/itemRequests";

export const MIN_PAYOUT_HOLD_DAYS = 7;
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;
/** A delivery time this far in the server's future is not a real delivery time. */
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

/** Days a delivered line is held before its payout can be released. */
export function lineHoldDays(line: { returnDays?: unknown } | null | undefined): number {
  return Math.max(MIN_PAYOUT_HOLD_DAYS, lineReturnDays(line));
}

// ---- payout dates ----------------------------------------------------------

function istParts(at: Date): { y: number; m: number; d: number } {
  const s = new Date(at.getTime() + IST_OFFSET_MS);
  return { y: s.getUTCFullYear(), m: s.getUTCMonth(), d: s.getUTCDate() };
}
function lastDayOfMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
}
/** The payout days of one IST month: 10, 20 and 30 — or the last day in February. */
export function payoutDaysOfMonth(y: number, m: number): number[] {
  return [10, 20, Math.min(30, lastDayOfMonth(y, m))];
}
/** Whether `at` falls on a YOMICO payout date (IST calendar day). */
export function isScheduledPayoutDay(at: Date): boolean {
  const { y, m, d } = istParts(at);
  return payoutDaysOfMonth(y, m).includes(d);
}
/** The IST calendar date (YYYY-MM-DD) of the next payout date on or after `at`. */
export function nextScheduledPayoutDate(at: Date): string {
  let { y, m } = istParts(at);
  const { d } = istParts(at);
  let day = payoutDaysOfMonth(y, m).find((x) => x >= d);
  if (day === undefined) {
    m += 1;
    if (m > 11) { m = 0; y += 1; }
    day = payoutDaysOfMonth(y, m)[0];
  }
  return `${y}-${String(m + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// ---- line classification ---------------------------------------------------

export type LineHoldReason =
  | "payout-window"       // inside its own hold period after delivery
  | "delivery-review"     // no trusted delivery time: admin must confirm it
  | "replacement-open"    // a replacement for this line is unresolved
  | "admin-hold"          // an admin placed a complaint / dispute hold on this line
  | "issue-unattributed"; // an open request of this seller's on the order names no line

/** Request states that are finished: nothing about the line is still open. */
const RESOLVED_REQUEST_STATES = new Set(["REJECTED", "CANCELLED", "REFUNDED", "DELIVERED"]);

export type EligibilityItemRequest = {
  orderId?: unknown;
  vendorId?: unknown;
  itemKey?: unknown;
  productId?: unknown;
  type?: unknown;
  status?: unknown;
};

/** Admin-placed hold on one line (sellerOrders.payoutHolds[itemKey]). Active until releasedAt. */
export type PayoutHoldEntry = {
  reason?: unknown;
  note?: unknown;
  placedAt?: unknown;
  releasedAt?: unknown;
};
/** Admin-confirmed delivery time for a line that had none (sellerOrders.payoutDeliveryConfirmations[itemKey]). */
export type DeliveryConfirmationEntry = { deliveredAt?: unknown };

export type EligibilitySellerOrder = {
  itemFulfilment?: unknown;
  payoutHolds?: unknown;
  payoutDeliveryConfirmations?: unknown;
};

export type LineEligibility = {
  lineIndex: number;
  itemKey: string | null;
  productId: string;
  qty: number;
  /** The trusted delivery time used, or null. */
  deliveredAt: string | null;
  deliverySource: "item" | "admin-confirmed" | "order" | null;
  /** When the hold period ends (eligible strictly after it), or null when undeliverable/unknown. */
  holdEndsAt: string | null;
  holdDays: number;
  /** Every reason this line is held now; empty = eligible. */
  holds: LineHoldReason[];
  /** An open (not yet refunded) RETURN already removes this line's earning. */
  openReturn: boolean;
};

/** Firestore Timestamp | Date | ISO | {seconds} | millis -> Date | null. */
export function toDateOrNull(value: unknown): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const v = value as { toDate?: () => Date; seconds?: unknown };
  if (typeof v.toDate === "function") {
    try {
      const d = v.toDate();
      return Number.isNaN(d.getTime()) ? null : d;
    } catch {
      return null;
    }
  }
  if (typeof v.seconds === "number") return new Date(v.seconds * 1000);
  if (typeof value === "number" || typeof value === "string") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

const asMap = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

/** Whether an admin hold entry is still active. */
export function isActivePayoutHold(entry: unknown): boolean {
  const e = entry as PayoutHoldEntry | null | undefined;
  return !!e && typeof e === "object" && !e.releasedAt;
}

/**
 * Every one of `vendorUid`'s lines on `order`, classified at `now`. Reads only
 * server-written fields: the line's own itemFulfilment delivery time (set by
 * the server / accepted by the rules only at request.time), an admin delivery
 * confirmation, else the order's server-stamped deliveredAt.
 */
export function classifyVendorLines(params: {
  order: { items?: unknown; deliveredAt?: unknown };
  vendorUid: string;
  sellerOrder: EligibilitySellerOrder | null | undefined;
  itemRequests: EligibilityItemRequest[];
  now: Date;
}): LineEligibility[] {
  const { order, vendorUid, sellerOrder, now } = params;
  const items = Array.isArray(order?.items) ? (order.items as Record<string, unknown>[]) : [];
  const fulfilment = asMap(sellerOrder?.itemFulfilment);
  const holds = asMap(sellerOrder?.payoutHolds);
  const confirmations = asMap(sellerOrder?.payoutDeliveryConfirmations);
  const orderDelivered = toDateOrNull(order?.deliveredAt);
  const lines: LineEligibility[] = [];
  const keyOf = new Map<number, { itemKey: string; productId: string }>();

  items.forEach((line, i) => {
    if (line?.vendorId !== vendorUid) return;
    const k = itemKeyForOrderIndex(order as never, i);
    keyOf.set(i, { itemKey: k?.itemKey ?? "", productId: k?.productId ?? String(line?.productId ?? line?.id ?? "") });
  });

  // This seller's open requests on the order, matched to a line by its
  // line identity (itemKey), else by product (older requests); unmatched -> unattributed.
  const openByLine = new Map<number, { replace: boolean; ret: boolean }>();
  let unattributedOpen = false;
  for (const ir of params.itemRequests) {
    if (ir?.vendorId !== vendorUid) continue;
    const status = String(ir?.status ?? "");
    const type = String(ir?.type ?? "");
    if (type === "return" && (status === "REJECTED" || status === "CANCELLED")) continue;
    if (type === "replace" && RESOLVED_REQUEST_STATES.has(status)) continue;
    if (type === "return" && status === "REFUNDED") continue;
    if (type !== "return" && type !== "replace") continue;
    let idx = -1;
    for (const [i, k] of keyOf) {
      if (typeof ir?.itemKey === "string" && ir.itemKey ? ir.itemKey === k.itemKey : String(ir?.productId ?? "") === k.productId) {
        idx = i;
        break;
      }
    }
    if (idx < 0) {
      unattributedOpen = true;
      continue;
    }
    const cur = openByLine.get(idx) || { replace: false, ret: false };
    if (type === "replace") cur.replace = true;
    else cur.ret = true;
    openByLine.set(idx, cur);
  }

  for (const [i, k] of keyOf) {
    const line = items[i];
    const holdDays = lineHoldDays(line as never);
    const entry = asMap(fulfilment[k.itemKey]);
    const itemDelivered = entry.status === "Delivered" ? toDateOrNull(entry.deliveredAt) : null;
    const confirmed = toDateOrNull(asMap(confirmations[k.itemKey]).deliveredAt);
    let deliveredAt: Date | null = null;
    let source: LineEligibility["deliverySource"] = null;
    if (itemDelivered) { deliveredAt = itemDelivered; source = "item"; }
    else if (confirmed) { deliveredAt = confirmed; source = "admin-confirmed"; }
    else if (orderDelivered) { deliveredAt = orderDelivered; source = "order"; }
    if (deliveredAt && deliveredAt.getTime() > now.getTime() + FUTURE_TOLERANCE_MS) { deliveredAt = null; source = null; }

    const reasons: LineHoldReason[] = [];
    let holdEndsAt: Date | null = null;
    if (!deliveredAt) reasons.push("delivery-review");
    else {
      holdEndsAt = addReturnDays(deliveredAt, holdDays);
      if (now.getTime() <= holdEndsAt.getTime()) reasons.push("payout-window");
    }
    const open = openByLine.get(i);
    if (open?.replace) reasons.push("replacement-open");
    if (isActivePayoutHold(holds[k.itemKey])) reasons.push("admin-hold");
    if (unattributedOpen) reasons.push("issue-unattributed");
    lines.push({
      lineIndex: i,
      itemKey: k.itemKey || null,
      productId: k.productId,
      qty: Number(line?.qty) || 0,
      deliveredAt: deliveredAt ? deliveredAt.toISOString() : null,
      deliverySource: source,
      holdEndsAt: holdEndsAt ? holdEndsAt.toISOString() : null,
      holdDays,
      holds: reasons,
      openReturn: !!open?.ret,
    });
  }
  return lines;
}

/** Which held bucket a line's reasons put it in (issue beats review beats window). */
export function holdBucket(reasons: LineHoldReason[]): "issue" | "delivery-review" | "payout-window" | null {
  if (reasons.some((r) => r === "replacement-open" || r === "admin-hold" || r === "issue-unattributed")) return "issue";
  if (reasons.includes("delivery-review")) return "delivery-review";
  if (reasons.includes("payout-window")) return "payout-window";
  return null;
}

/**
 * The instant payout eligibility and payout dates are judged at: the server
 * clock. TESTS ONLY may pin it with YOMICO_TEST_NOW, honoured solely against
 * the local Firestore EMULATOR with a demo-* project and never on Vercel — so
 * it can never move a real seller's payout. (In a browser bundle none of
 * these variables exist and this is always the real clock.)
 */
export function payoutNow(): Date {
  const env = typeof process !== "undefined" ? process.env : undefined;
  const pinned = env?.YOMICO_TEST_NOW;
  const project = env?.GCLOUD_PROJECT || env?.NEXT_PUBLIC_FIREBASE_PROJECT_ID || "";
  if (pinned && env?.FIRESTORE_EMULATOR_HOST && project.startsWith("demo-") && !env?.VERCEL) {
    const d = new Date(pinned);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}
