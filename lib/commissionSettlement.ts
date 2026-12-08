// WHEN a sale becomes successful, and WHAT commission it then owes.
//
// A sale is charged commission only once it is SUCCESSFUL (approved policy):
//   1. delivered to the customer (orders.status "Delivered"), and paid
//      ("Paid" — the shared success marker for both payment methods, exactly
//      as reward-point crediting uses it);
//   2. the return period has expired — lib/returnEligibility's
//      returnWindowEndsAt (the per-line windows snapshotted on the order),
//      reused, never re-derived; an unknown basis date fails CLOSED (no
//      commission yet, left for an admin) like reward-point crediting;
//   3. not cancelled or returned: no unresolved return of any kind, every
//      completed refund attributable to a product and seller (or resolved by
//      an admin), and the commissionable value excludes the seller-net product
//      value those refunds covered (see REFUND ATTRIBUTION below). A Combo is
//      ONE order line, so a refunded Combo removes the whole line: 0.
//
// The RATE is the one stamped on the order when it was placed
// (orders.commissionTerms, lib/commissionPolicy) — never the current policy.
// An order with no valid stamp (placed before this policy) is never charged.
//
// Dependency-free of Firebase so it is unit-testable; the authority that reads
// the documents and writes the ledger is lib/commissionSettlementServer.

import { commissionAmount, readCommissionTerms, type CommissionTerms } from "./commissionPolicy";
import { returnWindowEndsAt, type ReturnWindowOrder } from "./returnEligibility";
import { computeVendorShare } from "./vendorEarnings";
import {
  INACTIVE_RETURN_STATUSES,
  orderGrandTotal,
  type PayableItemRequest,
  type PayableLegacyReturn,
  type PayableOrder,
} from "./vendorPayable";
import { itemKeyForOrderIndex, refundableForOrderIndex } from "./itemRequests";

/** orders.commissionStatus: "pending" from placement, "settled" once the ledger entries are written. */
export type CommissionStatus = "pending" | "settled";

export const COMMISSION_LEDGER_COLLECTION = "commissionLedger";

/** Deterministic ledger id — one entry per (order, seller), so a retry can never add a second. */
export function commissionLedgerId(orderId: string, vendorId: string): string {
  return `${orderId}_${vendorId}`;
}

export type CommissionOrder = ReturnWindowOrder & {
  status?: unknown;
  paymentStatus?: unknown;
  needsReview?: unknown;
  commissionStatus?: unknown;
  commissionTerms?: unknown;
  items?: unknown;
};

export type CommissionIneligibleReason =
  | "already-settled"
  | "not-stamped"          // placed before this policy (or a malformed stamp): never charged
  | "cancelled"
  | "not-delivered"
  | "payment-not-completed"
  | "needs-review"
  | "return-unresolved"
  | "return-window-unknown"
  | "return-window-open"
  | "refund-needs-reconciliation"; // a completed refund can't be attributed: held for an admin

export type CommissionEligibility =
  | { eligible: true; terms: CommissionTerms }
  | { eligible: false; reason: CommissionIneligibleReason };

/** Return requests still being decided (not rejected / cancelled / refunded). */
function openItemReturns(itemRequests: PayableItemRequest[]): number {
  return (itemRequests || []).filter((r) => {
    if (String(r?.type) !== "return") return false;
    const status = String(r?.status ?? "");
    return !INACTIVE_RETURN_STATUSES.has(status) && status !== "REFUNDED";
  }).length;
}

/** The legacy order-level return: Rejected / absent block nothing, Refunded is a return (deducted), anything else is unresolved. */
function legacyReturnUnresolved(legacyReturn: PayableLegacyReturn | null): boolean {
  const status = typeof legacyReturn?.status === "string" ? legacyReturn.status : "";
  return status !== "" && status !== "Rejected" && status !== "Refunded";
}

/** Whether this order's sale is successful NOW, so its commission may be settled. */
export function evaluateCommissionEligibility(
  order: CommissionOrder,
  now: Date,
  itemRequests: PayableItemRequest[] = [],
  legacyReturn: PayableLegacyReturn | null = null
): CommissionEligibility {
  if (order?.commissionStatus === "settled") return { eligible: false, reason: "already-settled" };
  const terms = readCommissionTerms(order?.commissionTerms);
  if (order?.commissionStatus !== "pending" || !terms) return { eligible: false, reason: "not-stamped" };
  if (order?.status === "Cancelled") return { eligible: false, reason: "cancelled" };
  if (order?.status !== "Delivered") return { eligible: false, reason: "not-delivered" };
  if (order?.paymentStatus !== "Paid") return { eligible: false, reason: "payment-not-completed" };
  if (order?.needsReview === true) return { eligible: false, reason: "needs-review" };
  const endsAt = returnWindowEndsAt(order);
  if (!endsAt) return { eligible: false, reason: "return-window-unknown" };
  if (now.getTime() <= endsAt.getTime()) return { eligible: false, reason: "return-window-open" };
  if (openItemReturns(itemRequests) > 0 || legacyReturnUnresolved(legacyReturn)) {
    return { eligible: false, reason: "return-unresolved" };
  }
  return { eligible: true, terms };
}

// ---------------------------------------------------------------------------
// REFUND ATTRIBUTION (approved policy)
//
// Commission is given back only for a refund that has actually COMPLETED, and
// only for the product value that refund covered, of the seller whose product
// it was:
//   - an item return (itemRequests, type "return") at REFUNDED. Its order line
//     is identified by the request's itemKey (the vendor-scoped line identity
//     every request is created with), and must agree with the request's seller
//     and product. Item returns are whole-line today; a quantity of 1..line qty
//     is supported. The refunded product value, in the seller's own terms, is
//       sellerNetLineValue x (qty / lineQty) x min(1, refund.amount / fullLineRefund)
//     where fullLineRefund is what a complete refund of those units pays
//     (lib/itemRequests refundableForOrderIndex, the figure the request was
//     created with). A complete refund therefore removes the whole line's
//     commission whoever funded the customer's discount; a smaller refund
//     removes only its share.
//   - a legacy order-level return (returns, "Refunded") carries no product,
//     seller or quantity. It is attributable ONLY when the order has a single
//     seller and the refund covers the whole order. Anything else is never
//     guessed: it becomes a RECONCILIATION CASE for an admin.
//   - a REPLACEMENT is never a refund: it is not a return request, so it never
//     reverses commission at any stage. If a replacement is later turned into
//     a return that is refunded, the reversal happens at that refund.
// A refund that cannot be attributed reliably (line not identified, seller or
// product mismatch, invalid quantity or amount, more units refunded than
// sold) is likewise a reconciliation case: no reversal is written for it
// until an admin resolves the case with an explicit allocation, or dismisses
// it. A reconciliation case also holds back settlement of an order that is
// not settled yet.
// ---------------------------------------------------------------------------

export const COMMISSION_RECONCILIATION_COLLECTION = "commissionReconciliation";

/** Stable keys: one per refund source document, never reused. */
export const itemReturnKey = (id: string) => `ir_${id}`;
export const legacyReturnKey = (id: string) => `ret_${id}`;

/** Deterministic id of the reversal for ONE completed refund against ONE seller's settled commission. */
export function commissionReversalId(orderId: string, vendorId: string, refundKey: string): string {
  return `${orderId}_${vendorId}_rev_${refundKey}`;
}
/** Deterministic id of the reconciliation case for ONE unattributable refund. */
export function reconciliationCaseId(orderId: string, refundKey: string): string {
  return `${orderId}_${refundKey}`;
}

export type RefundSource = "itemRequest" | "legacyReturn";
export type RefundLine = { lineIndex: number; productId: string; qty: number };

/** A completed refund attributed to ONE seller, with the product lines and the seller-net value it covered. */
export type AttributedRefund = {
  key: string;
  source: RefundSource;
  sourceId: string;
  vendorId: string;
  lines: RefundLine[];
  /** What the customer actually got back for this refund (whole refund, all sellers). */
  refundAmount: number;
  /** Seller-net product value this refund covered for THIS seller — the commission base removed. */
  refundedValue: number;
  /** "record" = attributed from the refund records; "reconciliation" = an admin's resolved allocation. */
  origin: "record" | "reconciliation";
};

export type UnattributedReason =
  | "line-not-identified"
  | "seller-mismatch"
  | "product-mismatch"
  | "quantity-invalid"
  | "refund-amount-invalid"
  | "line-value-unknown"
  | "legacy-multi-seller"
  | "legacy-partial-refund"
  | "legacy-amount-invalid"
  | "exceeds-quantity-sold";

/** A completed refund that cannot be attributed reliably: never reversed on a guess. */
export type UnattributedRefund = {
  key: string;
  source: RefundSource;
  sourceId: string;
  reason: UnattributedReason;
  refundAmount: number;
  /** Sellers the refund could concern (the request's seller when known, else every seller on the order). */
  candidateVendorIds: string[];
};

export type ReconciliationAllocation = { vendorId: string; lineIndex: number; productId: string; qty: number; refundedValue: number };
export type ReconciliationCase = {
  key: string;
  status: "pending" | "resolved" | "dismissed";
  candidateVendorIds?: string[];
  allocations?: ReconciliationAllocation[];
  /**
   * The key the CURRENT decision attributes under: the refund key for the
   * original decision, `<key>~r<n>` after the n-th audited correction — so a
   * corrected allocation is a NEW attributed refund and the superseded one is
   * compensated, never edited.
   */
  attributionKey?: string;
  /** Attribution keys of earlier decisions this case's corrections superseded. */
  supersededKeys?: string[];
};

/** The attribution key of a case decision: the refund key, or `<key>~r<n>` for correction n. */
export function caseAttributionKey(refundKey: string, revision: number): string {
  return revision > 0 ? `${refundKey}~r${revision}` : refundKey;
}

type Line = { vendorId?: unknown; productId?: unknown; id?: unknown; qty?: unknown; price?: unknown };
const linesOf = (order: PayableOrder): Line[] => (Array.isArray(order?.items) ? (order.items as Line[]) : []);
const lineProductId = (l: Line): string =>
  typeof l?.productId === "string" && l.productId ? l.productId : l?.id === undefined || l?.id === null ? "" : String(l.id);
const vendorsOn = (order: PayableOrder): string[] =>
  [...new Set(linesOf(order).map((l) => l?.vendorId).filter((v): v is string => typeof v === "string" && v.length > 0))].sort();
const posInt = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null);

/** This seller's net (after the discount they bear) value of order line `lineIndex`, or null. */
export function sellerNetLineValue(order: PayableOrder, vendorId: string, lineIndex: number): number | null {
  const line = linesOf(order)[lineIndex];
  if (!line || line.vendorId !== vendorId) return null;
  const share = computeVendorShare(order as never, vendorId);
  const raw = Number(line.price) * Number(line.qty);
  if (!share || !(share.vendorRawSubtotal > 0) || !Number.isFinite(raw) || raw < 0) return null;
  return share.vendorEarning * (raw / share.vendorRawSubtotal);
}

type Classified = { attributed: AttributedRefund[]; unattributed: UnattributedRefund[] };

function classifyItemReturn(order: PayableOrder, id: string, ir: PayableItemRequest & Record<string, unknown>): AttributedRefund | UnattributedRefund {
  const key = itemReturnKey(id);
  const refund = (ir?.refund ?? {}) as { amount?: unknown };
  const refundAmount = Number(refund.amount);
  const reqVendor = typeof ir?.vendorId === "string" ? ir.vendorId : "";
  const fail = (reason: UnattributedReason): UnattributedRefund => ({
    key, source: "itemRequest", sourceId: id, reason, refundAmount: Number.isFinite(refundAmount) ? refundAmount : 0,
    candidateVendorIds: reqVendor && vendorsOn(order).includes(reqVendor) ? [reqVendor] : vendorsOn(order),
  });
  const items = linesOf(order);
  const itemKey = typeof ir?.itemKey === "string" ? ir.itemKey : "";
  const lineIndex = itemKey ? items.findIndex((_, i) => itemKeyForOrderIndex(order as never, i)?.itemKey === itemKey) : -1;
  if (lineIndex < 0) return fail("line-not-identified");
  const identity = itemKeyForOrderIndex(order as never, lineIndex)!;
  if (identity.vendorId !== reqVendor) return fail("seller-mismatch");
  const reqProduct = String(ir?.productId ?? (ir?.item as { productId?: unknown } | undefined)?.productId ?? "");
  if (reqProduct !== identity.productId) return fail("product-mismatch");
  const lineQty = posInt(Number(items[lineIndex]?.qty));
  const qty = posInt(Number((ir?.item as { qty?: unknown } | undefined)?.qty));
  if (!lineQty || !qty || qty > lineQty) return fail("quantity-invalid");
  if (!Number.isFinite(refundAmount) || refundAmount < 0) return fail("refund-amount-invalid");
  const fullRefund = refundableForOrderIndex(order as never, lineIndex) * (qty / lineQty);
  const net = sellerNetLineValue(order, reqVendor, lineIndex);
  if (!(fullRefund > 0) || net === null) return fail("line-value-unknown");
  const fraction = Math.min(1, refundAmount / fullRefund);
  return {
    key, source: "itemRequest", sourceId: id, vendorId: reqVendor,
    lines: [{ lineIndex, productId: lineProductId(items[lineIndex]), qty }],
    refundAmount, refundedValue: net * (qty / lineQty) * fraction, origin: "record",
  };
}

function classifyLegacyReturn(order: PayableOrder, id: string, lr: PayableLegacyReturn): AttributedRefund | UnattributedRefund {
  const key = legacyReturnKey(id);
  const refundAmount = Number(lr?.refundAmount);
  const vendors = vendorsOn(order);
  const fail = (reason: UnattributedReason): UnattributedRefund => ({
    key, source: "legacyReturn", sourceId: id, reason, refundAmount: Number.isFinite(refundAmount) ? refundAmount : 0, candidateVendorIds: vendors,
  });
  if (!Number.isFinite(refundAmount) || refundAmount <= 0) return fail("legacy-amount-invalid");
  if (vendors.length !== 1) return fail("legacy-multi-seller");
  const grand = orderGrandTotal(order);
  if (!(grand > 0) || refundAmount < grand) return fail("legacy-partial-refund");
  // One seller, the whole order refunded: every line of that seller, in full.
  const vendorId = vendors[0];
  const share = computeVendorShare(order as never, vendorId);
  const items = linesOf(order);
  const lines: RefundLine[] = [];
  for (let i = 0; i < items.length; i++) {
    const q = posInt(Number(items[i]?.qty));
    if (!q) return fail("quantity-invalid");
    lines.push({ lineIndex: i, productId: lineProductId(items[i]), qty: q });
  }
  if (!share) return fail("line-value-unknown");
  return { key, source: "legacyReturn", sourceId: id, vendorId, lines, refundAmount, refundedValue: share.vendorEarning, origin: "record" };
}

/**
 * Every COMPLETED refund on an order, attributed or not. Refunds with a
 * resolved reconciliation case are attributed by the admin's allocation; a
 * dismissed case is dropped (the admin decided it changes no commission).
 */
export function classifyCompletedRefunds(
  order: PayableOrder,
  itemRequests: { id: string; data: PayableItemRequest }[],
  legacyReturns: { id: string; data: PayableLegacyReturn }[],
  cases: ReconciliationCase[] = [],
  /** Seller value RESTORED by recorded provider refund reversals, by `<attributedKey>|<vendorId>`. */
  restored: Map<string, number> = new Map()
): Classified {
  const caseByKey = new Map(cases.map((c) => [c.key, c]));
  const out: Classified = { attributed: [], unattributed: [] };
  const consider = (r: AttributedRefund | UnattributedRefund) => {
    const c = caseByKey.get(r.key);
    if (c?.status === "dismissed") return;
    if (c?.status === "resolved") {
      const byVendor = new Map<string, ReconciliationAllocation[]>();
      for (const a of c.allocations || []) byVendor.set(a.vendorId, [...(byVendor.get(a.vendorId) || []), a]);
      for (const [vendorId, allocs] of byVendor) {
        out.attributed.push({
          key: c.attributionKey || r.key, source: r.source, sourceId: r.sourceId, vendorId,
          lines: allocs.map((a) => ({ lineIndex: a.lineIndex, productId: a.productId, qty: a.qty })),
          refundAmount: r.refundAmount, refundedValue: allocs.reduce((s, a) => s + a.refundedValue, 0), origin: "reconciliation",
        });
      }
      return;
    }
    if ("reason" in r) out.unattributed.push(r);
    else out.attributed.push(r);
  };
  for (const { id, data } of itemRequests) {
    if (String(data?.type) !== "return" || String(data?.status) !== "REFUNDED") continue;   // replacements never count
    consider(classifyItemReturn(order, id, data as never));
  }
  for (const { id, data } of legacyReturns) {
    if (String(data?.status) !== "Refunded") continue;
    consider(classifyLegacyReturn(order, id, data));
  }
  // A provider-reversed refund counts only for the value it still refunds.
  out.attributed = out.attributed
    .map((a) => {
      const r = restored.get(`${a.key}|${a.vendorId}`) || 0;
      return r > 0 ? { ...a, refundedValue: Math.max(0, Math.round((a.refundedValue - r) * 100) / 100) } : a;
    })
    .filter((a) => a.refundedValue > 0 || !restored.has(`${a.key}|${a.vendorId}`));
  const byKey = (a: { key: string }, b: { key: string }) => a.key.localeCompare(b.key);
  out.attributed.sort(byKey);
  out.unattributed.sort(byKey);
  return out;
}

// ---------------------------------------------------------------------------
// SETTLEMENT ENTRIES
// ---------------------------------------------------------------------------

export type CommissionEntry = {
  vendorId: string;
  /** This seller's net merchandise value on the order (after the discount they bear). */
  vendorNetSubtotal: number;
  /** Seller-net product value already refunded at settlement (attributed refunds). */
  returnDeduction: number;
  /** vendorNetSubtotal − returnDeduction: what the rate applies to. */
  commissionableValue: number;
  rate: number;
  amount: number;
  /** The refunds reflected in this settlement (never reversed again). */
  refundsAtSettlement: { key: string; refundedValue: number; lines: RefundLine[] }[];
};

/**
 * Per-seller commission for an ELIGIBLE order whose completed refunds are all
 * attributed (call evaluateCommissionEligibility and classifyCompletedRefunds
 * first; any unattributed refund holds settlement back).
 */
export function computeCommissionEntries(order: CommissionOrder & PayableOrder, terms: CommissionTerms, attributed: AttributedRefund[] = []): CommissionEntry[] {
  const out: CommissionEntry[] = [];
  for (const vendorId of vendorsOn(order)) {
    const share = computeVendorShare(order as never, vendorId);
    if (!share) continue;
    const mine = attributed.filter((r) => r.vendorId === vendorId);
    const returnDeduction = Math.min(share.vendorEarning, mine.reduce((s, r) => s + r.refundedValue, 0));
    const commissionableValue = Math.max(0, share.vendorEarning - returnDeduction);
    out.push({
      vendorId,
      vendorNetSubtotal: share.vendorNetSubtotal,
      returnDeduction,
      commissionableValue,
      rate: terms.rate,
      amount: commissionAmount(commissionableValue, terms.rate),
      refundsAtSettlement: mine.map((r) => ({ key: r.key, refundedValue: r.refundedValue, lines: r.lines })),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// POST-SETTLEMENT REFUNDS — compensating REVERSAL entries.
//
// A settlement entry is never edited or deleted. Each completed, attributed
// refund after settlement adds its own reversal entry for its seller:
//
//   V        = value refunded at settlement + Σ refundedValue of reversals so far
//   V'       = V + this refund's refundedValue
//   target   = commissionAmount(vendorNet − V', original rate)
//   reversal = (original − target) − Σ reversals so far, clamped to
//              [0, original − Σ reversals so far]
//
// Running on cumulative value keeps the whole-rupee rounding exact, and the
// total reversed can never exceed the original commission. A refund only ever
// touches its own seller's entry. A refund whose lines would take a line past
// the quantity sold is not reversed but becomes a reconciliation case.
// ---------------------------------------------------------------------------

export type SettlementRecord = {
  amount: number;
  rate: number;
  vendorNetSubtotal: number;
  /** Value already refunded at settlement (settlement entry returnDeduction). */
  valueAtSettlement: number;
  refundsAtSettlement: { key: string; refundedValue?: number; lines?: RefundLine[] }[];
};
export type ExistingReversal = { refundKey: string; amount: number; refundedValue: number; lines?: RefundLine[] };

export type PlannedReversal = {
  refundKey: string;
  source: RefundSource;
  sourceId: string;
  origin: AttributedRefund["origin"];
  lines: RefundLine[];
  refundAmount: number;
  /** Seller-net product value this refund covered. */
  refundedValue: number;
  /** Seller-net value refunded in total once this refund is included. */
  cumulativeRefundedValue: number;
  /** Commission the sale should carry once this refund is included. */
  targetCommission: number;
  /** Commission given back by THIS entry (≥ 0). */
  amount: number;
  /** Σ reversals for this seller on this order including this entry (≤ original). */
  cumulativeReversed: number;
};

/** The reversal entries still to write for one seller, and refunds that must go to reconciliation instead. Pure. */
export function planCommissionReversals(params: {
  order: PayableOrder;
  vendorId: string;
  settlement: SettlementRecord;
  existing: ExistingReversal[];
  /** Attributed completed refunds on the order (any seller; filtered here). */
  attributed: AttributedRefund[];
}): { planned: PlannedReversal[]; overRefunded: AttributedRefund[] } {
  const { vendorId, settlement } = params;
  const items = linesOf(params.order);
  const soldQty = (lineIndex: number) => posInt(Number(items[lineIndex]?.qty)) ?? 0;
  const reflected = new Set([...settlement.refundsAtSettlement.map((r) => r.key), ...params.existing.map((e) => e.refundKey)]);
  const qtyUsed = new Map<number, number>();
  const countUsed = (lines: RefundLine[] = []) => lines.forEach((l) => qtyUsed.set(l.lineIndex, (qtyUsed.get(l.lineIndex) || 0) + l.qty));
  settlement.refundsAtSettlement.forEach((r) => countUsed(r.lines));
  params.existing.forEach((e) => countUsed(e.lines));

  let value = settlement.valueAtSettlement + params.existing.reduce((s, e) => s + (Number(e.refundedValue) || 0), 0);
  let running = params.existing.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const planned: PlannedReversal[] = [];
  const overRefunded: AttributedRefund[] = [];
  for (const r of params.attributed) {
    if (r.vendorId !== vendorId || reflected.has(r.key)) continue;
    reflected.add(r.key);
    // More units refunded than were sold on a line (e.g. a legacy whole-order
    // refund on top of an item refund): never reversed twice — reconciliation.
    if (r.lines.some((l) => (qtyUsed.get(l.lineIndex) || 0) + l.qty > soldQty(l.lineIndex))) {
      overRefunded.push(r);
      continue;
    }
    countUsed(r.lines);
    value += r.refundedValue;
    const target = commissionAmount(Math.max(0, settlement.vendorNetSubtotal - value), settlement.rate);
    const headroom = Math.max(0, settlement.amount - running);
    const amount = Math.min(headroom, Math.max(0, settlement.amount - target - running));
    running += amount;
    planned.push({
      refundKey: r.key, source: r.source, sourceId: r.sourceId, origin: r.origin, lines: r.lines,
      refundAmount: r.refundAmount, refundedValue: r.refundedValue, cumulativeRefundedValue: value,
      targetCommission: target, amount, cumulativeReversed: running,
    });
  }
  return { planned, overRefunded };
}
/** Pending reconciliation cases per seller (each candidate seller of a pending case counts it once). */
export function pendingReconciliationByVendor(cases: ReconciliationCase[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const c of cases) {
    if (c.status !== "pending") continue;
    for (const v of c.candidateVendorIds || []) m.set(v, (m.get(v) || 0) + 1);
  }
  return m;
}

// ---------------------------------------------------------------------------
// COMPENSATIONS — a commission reversal (or a refund reflected at settlement)
// that must be partly or wholly UNDONE, as a NEW immutable ledger entry that
// re-charges the commission. Only two explicit, audited events produce one:
//   - "reconciliation-corrected": an admin's audited correction superseded an
//     earlier reconciliation decision (its attribution key is withdrawn);
//   - "provider-refund-reversed": a recorded payment-provider reversal of a
//     completed refund restored some seller value (refundReversals).
// A status edit never does: nothing here reacts to a refund's status.
// ---------------------------------------------------------------------------

export type ReversalLedgerEntry = ExistingReversal & { ledgerId: string };
export type CompensationLedgerEntry = { compensatesLedgerId: string; refundKey: string; amount: number; valueRestored: number };
export type CompensationSource = "reconciliation-corrected" | "provider-refund-reversed";
export type CommissionAdjustment = {
  /** The attributed refund key whose value is withdrawn / restored. */
  key: string;
  vendorId: string;
  /** "all" withdraws the attribution; a number is the cumulative seller value restored for this key and seller. */
  restore: "all" | number;
  source: CompensationSource;
  /** Deterministic tag of the event (case revision, refund-reversal id) — part of the entry id. */
  sourceTag: string;
};
export type PlannedCompensation = {
  refundKey: string;
  compensatesLedgerId: string;
  /** "reversal" re-charges part of a reversal entry; "settlement" re-charges a refund reflected at settlement. */
  target: "reversal" | "settlement";
  valueRestored: number;
  /** Commission re-charged by THIS entry (≥ 0). */
  amount: number;
  source: CompensationSource;
  sourceTag: string;
};

export function commissionCompensationId(orderId: string, vendorId: string, refundKey: string, sourceTag: string): string {
  return `${orderId}_${vendorId}_comp_${refundKey}_${sourceTag}`.replace(/[^A-Za-z0-9_~-]/g, "-");
}

/**
 * The compensations still to write for one seller, and the settlement / reversals
 * as they stand once every compensation (written and planned) is applied — what
 * planCommissionReversals must then read. Pure.
 */
export function planCommissionCompensations(params: {
  vendorId: string;
  settlementId: string;
  settlement: SettlementRecord;
  reversals: ReversalLedgerEntry[];
  compensations: CompensationLedgerEntry[];
  adjustments: CommissionAdjustment[];
}): { planned: PlannedCompensation[]; settlement: SettlementRecord; existing: ExistingReversal[] } {
  const { vendorId, settlementId, settlement } = params;
  const compOf = (ledgerId: string, key: string) =>
    params.compensations.filter((c) => c.compensatesLedgerId === ledgerId && c.refundKey === key)
      .reduce((a, c) => ({ amount: a.amount + (Number(c.amount) || 0), value: a.value + (Number(c.valueRestored) || 0) }), { amount: 0, value: 0 });
  const adjFor = (key: string) => params.adjustments.filter((a) => a.vendorId === vendorId && a.key === key);
  const planned: PlannedCompensation[] = [];
  const r2 = (n: number) => Math.round(n * 100) / 100;

  // Desired remaining refunded value for a key, given its ORIGINAL value.
  const desired = (key: string, original: number): { value: number; adj: CommissionAdjustment } | null => {
    const adjs = adjFor(key);
    if (adjs.length === 0) return null;
    const all = adjs.find((a) => a.restore === "all");
    if (all) return { value: 0, adj: all };
    const last = adjs[adjs.length - 1];
    const restored = Math.max(...adjs.map((a) => (typeof a.restore === "number" ? a.restore : 0)));
    return { value: Math.max(0, r2(original - restored)), adj: last };
  };

  // ---- reversal entries ----
  const existing: ExistingReversal[] = [];
  for (const rev of params.reversals) {
    const done = compOf(rev.ledgerId, rev.refundKey);
    let netAmount = Math.max(0, (Number(rev.amount) || 0) - done.amount);
    let netValue = Math.max(0, r2((Number(rev.refundedValue) || 0) - done.value));
    const want = desired(rev.refundKey, Number(rev.refundedValue) || 0);
    if (want && want.value < netValue - 0.005) {
      const restore = r2(netValue - want.value);
      const amount = want.value <= 0.005 ? netAmount : Math.min(netAmount, netValue > 0 ? Math.round((netAmount * restore) / netValue) : 0);
      planned.push({ refundKey: rev.refundKey, compensatesLedgerId: rev.ledgerId, target: "reversal", valueRestored: restore, amount,
        source: want.adj.source, sourceTag: want.adj.sourceTag });
      netAmount -= amount;
      netValue = r2(netValue - restore);
    }
    existing.push({ refundKey: rev.refundKey, amount: netAmount, refundedValue: netValue, lines: netValue > 0.005 ? rev.lines : [] });
  }

  // ---- refunds reflected AT settlement ----
  let valueAt = settlement.valueAtSettlement;
  let amountEff = settlement.amount;
  const keptAtSettlement: SettlementRecord["refundsAtSettlement"] = [];
  for (const a of settlement.refundsAtSettlement) {
    const done = compOf(settlementId, a.key);
    valueAt -= done.value;
    amountEff += done.amount;
  }
  for (const a of settlement.refundsAtSettlement) {
    const original = Number(a.refundedValue);
    const done = compOf(settlementId, a.key);
    let netValue = Number.isFinite(original) ? Math.max(0, r2(original - done.value)) : NaN;
    const want = Number.isFinite(original) ? desired(a.key, original) : null;
    if (want && want.value < netValue - 0.005) {
      const restore = r2(netValue - want.value);
      const before = commissionAmount(Math.max(0, settlement.vendorNetSubtotal - valueAt), settlement.rate);
      const after = commissionAmount(Math.max(0, settlement.vendorNetSubtotal - (valueAt - restore)), settlement.rate);
      const amount = Math.max(0, after - before);
      planned.push({ refundKey: a.key, compensatesLedgerId: settlementId, target: "settlement", valueRestored: restore, amount,
        source: want.adj.source, sourceTag: want.adj.sourceTag });
      valueAt -= restore;
      amountEff += amount;
      netValue = r2(netValue - restore);
    }
    keptAtSettlement.push(!Number.isFinite(netValue) || netValue > 0.005 ? a : { key: a.key, refundedValue: 0, lines: [] });
  }
  return {
    planned,
    settlement: { ...settlement, amount: amountEff, valueAtSettlement: Math.max(0, r2(valueAt)), refundsAtSettlement: keptAtSettlement },
    existing,
  };
}
