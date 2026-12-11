import { computeVendorShare, orderItemsSubtotalBasis } from "@/lib/vendorEarnings";
import { sellerForwardDeliveryForOrder } from "@/lib/deliveryRules";
import { fixedForwardCharge, requestCourierCharges } from "@/lib/sellerCharges";
import { classifyVendorLines, holdBucket, nextScheduledPayoutDate, payoutNow } from "@/lib/payoutEligibility";

// ---------------------------------------------------------------------------
// The SINGLE authoritative "how much may this vendor be paid right now" calc.
//
// Used by the seller withdrawal request route, the admin Mark-Paid settlement
// route, the admin payouts screen and the seller wallet display, so there is
// one formula rather than several hand-kept copies that drift.
//
//   payable = adjustedEarnings - commitments
//
//   adjustedEarnings = Σ over the vendor's Delivered + Paid + !needsReview
//                      orders of (vendorEarning - returnDeduction
//                                 - settledCommission)
//                      - sellerDeliveryDeduction
//
// COMMISSION is subtracted only once it has been SETTLED — charged once, when
// the sale became successful (lib/commissionSettlement), and recorded on the
// immutable commission ledger and mirrored on this seller's sellerOrders record
// (commissionSettlement). Nothing is re-derived from a current rate, so a
// policy change never alters a past order, earning or payout; an order not yet
// successful (or never stamped) carries no commission. A return completed
// after settlement adds a separate REVERSAL ledger entry; the seller record
// mirrors their total (commissionReversedTotal), so the commission subtracted
// is always settlement − reversals, exactly the ledger's net.
//   commitments      = admin direct settlements (vendor_payouts)
//                      + every Paid/Pending/Approved withdrawal
//
// SELLER DELIVERY COST reduces payable alongside returns (see lib/deliveryRules
// for the A–E concept split). Two distinct legs, never double-counted:
//   - FORWARD: on an order that shipped FREE (order.freeDeliveryApplied), the
//     seller bears order.deliveryCost, allocated by the value of that seller's
//     products in the order (rule 8). Below the free-delivery threshold the
//     CUSTOMER paid delivery, so the seller bears nothing. Read from the per-
//     order snapshot, so a later ₹499/₹49 change never rewrites history; orders
//     placed before the feature carry no snapshot and deduct 0 (no migration).
//   - RETURN / REPLACEMENT: the seller bears the return/replacement logistics
//     cost recorded on the itemRequest (itemRequest.deliveryCost). This is the
//     accounting seam only — until a real courier cost is recorded the field is
//     absent and deducts 0 (no invented rate). Rejected/cancelled requests are
//     excluded (no shipment happened). A forward leg and a return leg are
//     different shipments, so summing both is correct, not double-counting.
//
// RETURNS reduce a seller's earning for the merchandise that came back, even
// when the customer was refunded in reward points rather than cash — a seller
// must not keep earnings for goods that were returned. Deductions are per item
// wherever the data allows it:
//
//   - itemRequests (the per-item Return/Replace system): each active (non
//     rejected/cancelled) RETURN removes exactly that item's proportional share
//     of the vendor's earning for its order. Replacements are NOT deducted — the
//     seller reships goods, they are not refunded.
//   - legacy order-level `returns`: a FULL refund (refundAmount >= the order
//     grand total) removes the whole vendor earning for that order. A PARTIAL
//     legacy refund is only attributable on a SINGLE-vendor order (the refund is
//     unambiguously that vendor's) — there it is deducted proportionally. On a
//     MULTI-vendor order a partial legacy refund carries no item/vendor
//     breakdown, so it is left un-deducted rather than clawing back from a
//     vendor whose goods were never returned (see the audit note / residual
//     risk). Migrating remaining legacy returns to itemRequests, or adding an
//     item breakdown to legacy returns, would close that gap.
//
// DOUBLE-COUNTING is prevented per order: if an order has any item-level return
// (itemRequests), ONLY the item-level deductions apply for that order and the
// legacy return doc is ignored — the same return is never counted from both
// sources — and every order's total deduction is capped at its own
// vendorEarning.
//
// PAYOUT ELIGIBILITY (lib/payoutEligibility): earnings count only once each
// PRODUCT line's own hold has passed — the later of 7 days and its return
// window after ITS trusted delivery time — and while nothing about it is
// unresolved (replacement, complaint/dispute hold, unattributed request, open
// legacy return, pending commission reconciliation). Held amounts are
// reported by reason and are NOT payable; only the affected line / seller is
// held.
//
//   payable = max(0, eligibleEarnings − commitments)     — NEVER negative
//
// POST-PAYOUT RECOVERY: when refunds completed after a payout leave the
// seller's TOTAL earnings below what was already paid / reserved, the
// shortfall is NOT shown as a negative payable and nothing is debited from
// the seller. It is reported separately as recoveryOutstanding (internal to
// YOMICO; snapshotted by the daily cron into sellerPayoutRecoveries) and is
// absorbed automatically by the seller's future eligible earnings before
// anything new becomes payable. Historical payouts and ledger entries are
// never changed.
//
// Firestore rules cannot express any of this (it sums across four collections),
// which is why the amount is settled by a server route, not by a rule.
// ---------------------------------------------------------------------------

export type PayableOrder = {
  id?: string;
  /** The seller-charges policy stamped at acceptance (lib/sellerCharges): fixed ₹49 courier legs, TCS. */
  sellerChargesPolicy?: unknown;
  status?: unknown;
  paymentStatus?: unknown;
  needsReview?: unknown;
  items?: unknown;
  total?: unknown;
  finalTotal?: unknown;
  // Delivery-cost snapshot written at order creation (absent on pre-feature
  // orders -> 0 seller delivery deduction).
  deliveryCost?: unknown;
  freeDeliveryApplied?: unknown;
  [key: string]: unknown;
};

export type PayableWithdrawal = {
  id?: string;
  vendorId?: unknown;
  amount?: unknown;
  status?: unknown;
};

export type PayablePayout = {
  vendorId?: unknown;
  amount?: unknown;
};

// One per-item Return/Replace request (the itemRequests collection).
export type PayableItemRequest = {
  orderId?: unknown;
  vendorId?: unknown;
  /** Line identity (lib/itemRequests) — which order line the request is about. */
  itemKey?: unknown;
  productId?: unknown;
  type?: unknown; // "return" | "replace"
  status?: unknown;
  item?: { unitPrice?: unknown; qty?: unknown };
  // Seller-borne return/replacement logistics cost, recorded when a real
  // courier cost becomes known. Absent today -> deducts 0 (no invented rate).
  deliveryCost?: unknown;
};

// One legacy order-level return (the returns collection).
export type PayableLegacyReturn = {
  orderId?: unknown;
  status?: unknown; // "Refunded" deducts; "Pending" / "Approved" (open) holds
  refundAmount?: unknown;
};

/**
 * The legacy order-level return states the payable read set loads: Refunded
 * (deducted, existing rule) and the OPEN ones, which hold the amount they
 * could concern (they name no product or seller).
 */
export const PAYABLE_LEGACY_RETURN_STATUSES = ["Refunded", "Pending", "Approved"];
const OPEN_LEGACY_RETURN_STATUSES = new Set(["Pending", "Approved"]);

/** Withdrawal states that have already reserved or spent money. */
const COMMITTED_STATUSES = ["Paid", "Pending", "Approved"];

/** Return states that DON'T reduce earnings — the goods stayed with the buyer. */
export const INACTIVE_RETURN_STATUSES = new Set(["REJECTED", "CANCELLED"]);

function toNum(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

export function orderGrandTotal(order: PayableOrder): number {
  const ft = toNum(order?.finalTotal);
  return ft > 0 ? ft : toNum(order?.total);
}

/**
 * The vendor-earning deduction for ONE order, given the returns that concern
 * it. Item-level returns take precedence over the legacy order-level return so
 * the same return is never counted twice; the result is capped at the order's
 * own vendorEarning.
 */
export function returnDeductionForOrder(params: {
  order: PayableOrder;
  vendorUid: string;
  vendorEarning: number;
  vendorRawSubtotal: number;
  itemReqs: PayableItemRequest[];
  legacyReturn: PayableLegacyReturn | null;
}): number {
  const { order, vendorUid, vendorEarning, vendorRawSubtotal, itemReqs, legacyReturn } =
    params;
  if (vendorEarning <= 0) return 0;

  // --- Item-level returns win for this order (dedup vs legacy). ---
  if (itemReqs.length > 0) {
    let deduction = 0;
    for (const ir of itemReqs) {
      const line = toNum(ir?.item?.unitPrice) * toNum(ir?.item?.qty);
      deduction +=
        vendorRawSubtotal > 0 ? vendorEarning * (line / vendorRawSubtotal) : 0;
    }
    return Math.min(vendorEarning, Math.round(deduction));
  }

  // --- Legacy order-level return (only when no item-level return exists). ---
  if (legacyReturn && String(legacyReturn.status) === "Refunded") {
    const refundAmount = toNum(legacyReturn.refundAmount);
    const grand = orderGrandTotal(order);
    if (refundAmount > 0 && grand > 0) {
      if (refundAmount >= grand) {
        // Whole order refunded -> the vendor keeps nothing for it.
        return vendorEarning;
      }
      // Partial refund. Attributable only when this vendor is the ONLY vendor
      // on the order; otherwise the legacy doc can't tell us whose item came
      // back, so we do not deduct (documented residual risk).
      const items = Array.isArray(order?.items)
        ? (order.items as { vendorId?: unknown }[])
        : [];
      const singleVendor =
        items.length > 0 && items.every((it) => it?.vendorId === vendorUid);
      if (singleVendor) {
        return Math.min(
          vendorEarning,
          Math.round(vendorEarning * (refundAmount / grand))
        );
      }
      return 0;
    }
  }

  return 0;
}

/** A seller's per-order record (sellerOrders/{orderId}_{vendorId}), as far as payouts need it. */
export type PayableSellerOrder = {
  orderId?: unknown;
  vendorId?: unknown;
  // Written by the server at confirmation (lib/sellerOrderRecord.ts): this
  // seller's share of the ONE order-level delivery cost. Absent on records
  // confirmed before the snapshot existed -> recalculated from the order,
  // exactly as before (legacy fallback).
  sellerDeliveryCharge?: unknown;
  // Written ONCE by lib/commissionSettlementServer when the sale became
  // successful: { amount, rate, ... } — the same figures as this seller's
  // commissionLedger entry. Absent = no commission charged (yet).
  commissionSettlement?: unknown;
  // Σ of this seller's reversal ledger entries on the order (returns completed
  // after settlement). Absent = none.
  commissionReversedTotal?: unknown;
  // Σ of this seller's COMPENSATION entries (commission re-charged when a
  // reconciliation decision was corrected or a refund was reversed by the
  // payment provider). Absent = none.
  commissionCompensatedTotal?: unknown;
  // Pending commission reconciliation cases that may concern this seller on
  // the order (a completed refund that could not be attributed). Absent = 0.
  commissionReconciliationPending?: unknown;
  /** Σ customer refund amounts of those pending cases (the amount that cannot be attributed yet). */
  commissionReconciliationPendingAmount?: unknown;
  /** Per-line fulfilment, incl. the server-stamped per-item deliveredAt. */
  itemFulfilment?: unknown;
  /** Admin complaint / dispute / delivery holds per line (server-only). */
  payoutHolds?: unknown;
  /** Admin-confirmed delivery times for lines that had none (server-only). */
  payoutDeliveryConfirmations?: unknown;
  /**
   * Seller value restored by a recorded PAYMENT-PROVIDER reversal of a refund on
   * this order (lib/commissionSettlementServer recordProviderRefundReversal):
   * added back to the order's kept merchandise, never above the refund deduction.
   */
  refundRestoredValue?: unknown;
  /**
   * Running total of seller-borne LOGISTICS charges on this order — return pickup,
   * replacement delivery and RTO legs at their courier-invoiced amounts
   * (lib/sellerLogisticsServer; the immutable entries live in sellerLogisticsCharges).
   */
  logisticsChargesTotal?: unknown;
  /** GST TCS recorded with this seller's commission settlement (lib/commissionSettlementServer). */
  tcsSettlement?: unknown;
  /** Σ TCS given back by reversal entries / re-recorded by compensating entries. */
  tcsReversedTotal?: unknown;
  tcsCompensatedTotal?: unknown;
  /** The forward ₹49 of an RTO shipment, charged by the RTO ledger entry instead (never twice). */
  rtoForwardCharged?: unknown;
};

/** One held line (or order-level hold) in the breakdown. */
export type PayoutHoldLine = {
  orderId: string;
  /** null for an order-level hold (open legacy return, pending reconciliation). */
  lineIndex: number | null;
  productId: string | null;
  bucket: "payout-window" | "delivery-review" | "issue";
  reasons: string[];
  amount: number;
  /** When the payout-window hold ends (eligible strictly after), if that is the reason. */
  holdEndsAt: string | null;
};

/**
 * Every figure behind a seller's payable, from the ONE calculation below — the
 * seller API (wallet, payout report, dashboard, analytics), the withdrawal
 * request, admin settlement and the admin payouts screen all read these.
 */
export type VendorEarningsBreakdown = {
  /** Delivered + Paid + !needsReview orders carrying this seller's items. */
  eligibleOrders: number;
  /** Σ this seller's line price × qty on eligible orders. */
  grossSales: number;
  /**
   * The discount this seller BEARS: their proportional share of a coupon on
   * orders placed before H3 (no couponFundedBy stamp) and of any seller-borne
   * reward value. 0 for YOMICO-funded coupons and points.
   */
  discountShare: number;
  /**
   * Reporting only, NOT deducted: this seller's share of YOMICO-funded coupons
   * (orders stamped couponFundedBy "yomico", H3) — the promotion cost YOMICO
   * absorbed on this seller's items.
   */
  yomicoCouponShare: number;
  /** Commission SETTLED on successful sales, NET of reversals for refunds after settlement — what is deducted. */
  commission: number;
  /** Reporting: commission as originally settled (before reversals). commission = this − commissionReversed. */
  commissionSettledGross: number;
  /** Reporting: commission given back by reversal entries for refunds completed after settlement. */
  commissionReversed: number;
  /**
   * Reporting only, NOTHING deducted or credited: orders with a completed
   * refund awaiting YOMICO's commission reconciliation (it could not be
   * attributed to a product and seller).
   */
  commissionReconciliationPendingOrders: number;
  /** GST TCS (0.5% of the basic, pre-GST amount) recorded at settlement, net of reversals. */
  tcs: number;
  /** Forward delivery: this seller's share of each free-delivery order's ONE delivery cost. */
  sellerDeliveryCharges: number;
  /** Merchandise earning removed for returned items (existing rule). */
  returnDeductions: number;
  /** Return/replacement logistics recorded on item requests (existing rule; 0 today). */
  returnLogisticsCharges: number;
  /** grossSales − discountShare − commission − returnDeductions − delivery − logistics: ALL earnings, held or not. */
  adjustedEarnings: number;
  /** Held inside each product's own post-delivery hold period (7 days or its longer return window). */
  heldPayoutWindow: number;
  /** Held for an unresolved replacement, complaint/dispute, unattributed request, open legacy return or pending reconciliation. */
  heldForIssues: number;
  /** Held because a product has no trusted delivery time — awaiting admin confirmation. */
  heldDeliveryReview: number;
  /** heldPayoutWindow + heldForIssues + heldDeliveryReview. */
  heldTotal: number;
  /** Reporting: earnings already removed for returns still open (refund not completed; restored if rejected). */
  openRefunds: number;
  /** adjustedEarnings − heldTotal: what payouts are measured against. */
  eligibleEarnings: number;
  /** Every held line / order-level hold, with its reason and amount. */
  holds: PayoutHoldLine[];
  /** Earliest end of a payout-window hold (eligible after it), or null. */
  nextHoldEndsAt: string | null;
  /** The next YOMICO payout date (10th / 20th / 30th, IST; Feb: last day). */
  nextPayoutDate: string;
};

export type VendorPayableBreakdown = VendorEarningsBreakdown & {
  /** Admin direct settlements + Paid withdrawals. */
  paidOut: number;
  /** Pending + Approved withdrawals (reserved, not yet paid). */
  reserved: number;
  committed: number;
  /** max(0, eligibleEarnings − committed) — NEVER negative. What may be paid at the next payout date. */
  payable: number;
  /** = payable (kept for existing callers). */
  available: number;
  /**
   * INTERNAL to YOMICO, never a seller debt figure: how far what was already
   * paid / reserved exceeds the seller's total earnings after later refunds,
   * Money ALREADY PAID OUT / reserved that the seller's earnings no longer
   * cover: min(committed, max(0, committed − adjustedEarnings)). Zero when
   * nothing was paid. Absorbed by future earnings first; never debited.
   */
  recoveryOutstanding: number;
  /**
   * The seller's NET earnings below zero (e.g. their delivery share on an order
   * that was fully refunded): max(0, −adjustedEarnings). Not a payout recovery
   * — it is carried forward and offset against future earnings. Together:
   * recoveryOutstanding + negativeEarningsCarried = max(0, committed − adjustedEarnings).
   */
  negativeEarningsCarried: number;
};

/** A settled commission amount on a seller record, or null when none / malformed. */
export function settledCommissionAmount(so: PayableSellerOrder | null | undefined): number | null {
  const c = so?.commissionSettlement as { amount?: unknown } | null | undefined;
  if (!c || typeof c !== "object") return null;
  const amount = c.amount;
  return typeof amount === "number" && Number.isInteger(amount) && amount >= 0 ? amount : null;
}

/**
 * The commission a seller record currently carries: settlement − reversals +
 * compensations (the ledger's net), never below 0. 0 when nothing was settled.
 */
export function netSettledCommission(so: PayableSellerOrder | null | undefined): number {
  const settled = settledCommissionAmount(so);
  if (settled === null) return 0;
  const whole = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
  return Math.max(0, settled - whole(so?.commissionReversedTotal) + whole(so?.commissionCompensatedTotal));
}

/** This seller's net settled commission, keyed by orderId. */
function settledCommissions(vendorUid: string, sellerOrders: PayableSellerOrder[]): Map<string, number> {
  const byOrder = new Map<string, number>();
  for (const so of sellerOrders || []) {
    if (so?.vendorId !== vendorUid) continue;
    const oid = String(so?.orderId || "");
    if (oid && settledCommissionAmount(so) !== null) byOrder.set(oid, netSettledCommission(so));
  }
  return byOrder;
}

/** Net GST TCS on one seller record: settled − reversed + compensated (paise, never negative). */
export function netTcs(so: PayableSellerOrder | null | undefined): number {
  const settled = toNum((so?.tcsSettlement as { amount?: unknown } | null | undefined)?.amount);
  if (settled <= 0) return 0;
  const net = settled - Math.max(0, toNum(so?.tcsReversedTotal)) + Math.max(0, toNum(so?.tcsCompensatedTotal));
  return Math.round(Math.max(0, net) * 100) / 100;
}

/** One item request's seller-borne logistics: fixed legs on a stamped order, else the legacy recorded cost. */
function requestLogistics(order: PayableOrder | undefined, ir: PayableItemRequest): number {
  if (INACTIVE_RETURN_STATUSES.has(String(ir?.status))) return 0;
  if (fixedForwardCharge(order) !== null) return requestCourierCharges(order, ir as { type?: unknown; status?: unknown }).total;
  return toNum(ir?.deliveryCost);
}

/** This seller's stored delivery-charge snapshots, keyed by orderId. */
function deliverySnapshots(
  vendorUid: string,
  sellerOrders: PayableSellerOrder[]
): Map<string, number> {
  const byOrder = new Map<string, number>();
  for (const so of sellerOrders || []) {
    if (so?.vendorId !== vendorUid) continue;
    const oid = String(so?.orderId || "");
    const charge = so?.sellerDeliveryCharge;
    if (!oid || typeof charge !== "number" || !Number.isFinite(charge) || charge < 0) continue;
    byOrder.set(oid, charge);
  }
  return byOrder;
}

/**
 * The vendor's refund-adjusted earnings, itemised — the earnings half of
 * `payable`, before commitments.
 */
export function computeVendorEarningsBreakdown(params: {
  vendorUid: string;
  orders: PayableOrder[];
  itemRequests?: PayableItemRequest[];
  legacyReturns?: PayableLegacyReturn[];
  sellerOrders?: PayableSellerOrder[];
  /** The instant eligibility is judged at; defaults to the server clock (payoutNow). */
  now?: Date;
}): VendorEarningsBreakdown {
  const { vendorUid, orders, itemRequests = [], legacyReturns = [], sellerOrders = [] } = params;
  const now = params.now ?? payoutNow();
  const empty: VendorEarningsBreakdown = {
    eligibleOrders: 0,
    grossSales: 0,
    discountShare: 0,
    yomicoCouponShare: 0,
    commission: 0,
    commissionSettledGross: 0,
    commissionReversed: 0,
    commissionReconciliationPendingOrders: 0,
    tcs: 0,
    sellerDeliveryCharges: 0,
    returnDeductions: 0,
    returnLogisticsCharges: 0,
    adjustedEarnings: 0,
    heldPayoutWindow: 0,
    heldForIssues: 0,
    heldDeliveryReview: 0,
    heldTotal: 0,
    openRefunds: 0,
    eligibleEarnings: 0,
    holds: [],
    nextHoldEndsAt: null,
    nextPayoutDate: nextScheduledPayoutDate(now),
  };
  if (!vendorUid) return empty;

  // Index active RETURN item-requests for this vendor by orderId.
  const irByOrder = new Map<string, PayableItemRequest[]>();
  for (const ir of itemRequests) {
    if (ir?.vendorId !== vendorUid) continue;
    if (String(ir?.type) !== "return") continue;
    if (INACTIVE_RETURN_STATUSES.has(String(ir?.status))) continue;
    const oid = String(ir?.orderId || "");
    if (!oid) continue;
    const list = irByOrder.get(oid) || [];
    list.push(ir);
    irByOrder.set(oid, list);
  }

  // Index legacy Refunded returns by orderId (deterministic id => one per order).
  const legacyByOrder = new Map<string, PayableLegacyReturn>();
  const legacyOpenByOrder = new Map<string, PayableLegacyReturn>();
  for (const lr of legacyReturns) {
    const oid = String(lr?.orderId || "");
    if (!oid) continue;
    if (String(lr?.status) === "Refunded") legacyByOrder.set(oid, lr);
    else if (OPEN_LEGACY_RETURN_STATUSES.has(String(lr?.status))) legacyOpenByOrder.set(oid, lr);
  }
  // ALL this seller's requests by order (eligibility needs replacements too).
  const allIrByOrder = new Map<string, PayableItemRequest[]>();
  for (const ir of itemRequests) {
    if (ir?.vendorId !== vendorUid) continue;
    const oid = String(ir?.orderId || "");
    if (!oid) continue;
    const list = allIrByOrder.get(oid) || [];
    list.push(ir);
    allIrByOrder.set(oid, list);
  }

  const snapshots = deliverySnapshots(vendorUid, sellerOrders);
  const commissions = settledCommissions(vendorUid, sellerOrders);
  const ownRecords = new Map<string, PayableSellerOrder>();
  for (const so of sellerOrders || []) {
    if (so?.vendorId !== vendorUid) continue;
    const oid = String(so?.orderId || "");
    if (oid) ownRecords.set(oid, so);
  }
  const b: VendorEarningsBreakdown = { ...empty, holds: [] };
  // A flag needing attention wherever the order stands (nothing is deducted for it).
  for (const so of ownRecords.values()) {
    if ((Number(so.commissionReconciliationPending) || 0) > 0) b.commissionReconciliationPendingOrders += 1;
    // Seller-borne logistics legs (return pickup / replacement delivery / RTO),
    // charged wherever the order stands — an RTO shipment was never delivered.
    b.returnLogisticsCharges += Math.max(0, toNum(so.logisticsChargesTotal));
  }
  let merchandise = 0;

  for (const order of orders || []) {
    if (
      order?.status !== "Delivered" ||
      order?.paymentStatus !== "Paid" ||
      order?.needsReview === true
    ) {
      continue;
    }

    const share = computeVendorShare(order as never, vendorUid);
    if (!share) continue;

    b.eligibleOrders += 1;
    b.grossSales += share.vendorRawSubtotal;
    b.discountShare += share.vendorRawSubtotal - share.vendorNetSubtotal;
    b.yomicoCouponShare += share.yomicoCouponShare;
    const oid = String(order?.id || "");

    // FORWARD delivery — the stored server snapshot (this seller's share of the
    // ONE order-level cost) when the record has one; otherwise the previous
    // recalculation from the order's own delivery snapshot (legacy records).
    // Charged whenever the seller is on an eligible order (the goods shipped),
    // independent of the per-order merchandise earning below.
    const snapshot = oid ? snapshots.get(oid) : undefined;
    const ownRecord = oid ? ownRecords.get(oid) : undefined;
    const orderDelivery =
      // Already charged by an RTO ledger entry (lib/sellerLogisticsServer).
      ownRecord?.rtoForwardCharged === true
        ? 0
        : snapshot !== undefined
        ? snapshot
        // Fixed ₹49 per seller shipment on a stamped order (lib/sellerCharges).
        : fixedForwardCharge(order) ?? sellerForwardDeliveryForOrder(
            order,
            share.vendorRawSubtotal,
            // The order's merchandise subtotal — `total` on web and historical
            // orders (unchanged), the explicit itemsSubtotal on new mobile orders
            // whose `total` is the grand total.
            orderItemsSubtotalBasis(order)
          );
    b.sellerDeliveryCharges += orderDelivery;

    // Net settled commission (settlement − reversals), exactly the ledger's.
    // Subtracted in full — not capped at what the order still earns — so the
    // payout figures always equal the ledger. While a return opened after
    // settlement is still undecided the order can contribute a small negative
    // (the existing recoverable-adjustment rule below); its refund adds the
    // reversal that removes it.
    const commission = oid ? commissions.get(oid) ?? 0 : 0;
    b.commission += commission;
    merchandise -= commission;
    const own = oid ? ownRecords.get(oid) : undefined;
    const gross = settledCommissionAmount(own) ?? 0;
    b.commissionSettledGross += gross;
    b.commissionReversed += gross - commission;
    // GST TCS withheld on this order (settled − reversed + re-recorded), separate from commission.
    const tcs = netTcs(own);
    b.tcs += tcs;
    merchandise -= tcs;

    const vendorEarning = share.vendorEarning;
    if (vendorEarning <= 0) continue;

    const deduction = returnDeductionForOrder({
      order,
      vendorUid,
      vendorEarning,
      vendorRawSubtotal: share.vendorRawSubtotal,
      itemReqs: irByOrder.get(oid) || [],
      legacyReturn: legacyByOrder.get(oid) || null,
    });

    // A refund the payment provider later reversed gives the seller back the
    // restored value — never more than the refunds deducted from this order.
    const restoredBack = Math.min(deduction, Math.max(0, toNum(own?.refundRestoredValue)));
    const kept = Math.max(0, vendorEarning - (deduction - restoredBack));
    b.returnDeductions += vendorEarning - kept;
    merchandise += kept;

    // ---- PAYOUT ELIGIBILITY: hold only the affected lines of THIS seller ----
    const lines = classifyVendorLines({
      order: order as never,
      vendorUid,
      sellerOrder: own as never,
      itemRequests: (allIrByOrder.get(oid) || []) as never,
      now,
    });
    const items = Array.isArray(order?.items) ? (order.items as { price?: unknown; qty?: unknown }[]) : [];
    const lineNet = (i: number) =>
      share.vendorRawSubtotal > 0 ? (vendorEarning * toNum(items[i]?.price) * toNum(items[i]?.qty)) / share.vendorRawSubtotal : 0;
    const wanted: PayoutHoldLine[] = [];
    for (const l of lines) {
      if (l.openReturn) b.openRefunds += lineNet(l.lineIndex);
      const bucket = holdBucket(l.holds);
      // An open return already removed this line's earning: never hold it twice.
      if (!bucket || l.openReturn) continue;
      wanted.push({ orderId: oid, lineIndex: l.lineIndex, productId: l.productId, bucket, reasons: [...l.holds],
        amount: lineNet(l.lineIndex), holdEndsAt: l.holds.includes("payout-window") ? l.holdEndsAt : null });
    }
    const openLegacy = legacyOpenByOrder.get(oid);
    if (openLegacy) {
      const amt = toNum(openLegacy.refundAmount);
      wanted.push({ orderId: oid, lineIndex: null, productId: null, bucket: "issue", reasons: ["legacy-return-open"],
        amount: amt > 0 ? amt : kept, holdEndsAt: null });
    }
    if ((Number(own?.commissionReconciliationPending) || 0) > 0) {
      const amt = toNum(own?.commissionReconciliationPendingAmount);
      wanted.push({ orderId: oid, lineIndex: null, productId: null, bucket: "issue", reasons: ["commission-reconciliation"],
        amount: amt > 0 ? amt : kept, holdEndsAt: null });
    }
    // Never hold more than this order still NETS this seller: its kept
    // merchandise less commission, this order's delivery share and any return /
    // replacement logistics recorded on its requests (the same items the
    // seller's adjusted earnings subtract) — a held figure is never larger
    // than the money it holds back.
    const orderLogistics = (allIrByOrder.get(oid) || []).reduce((a, ir) =>
      a + (ir?.vendorId === vendorUid ? requestLogistics(order, ir) : 0), 0);
    const cap = Math.max(0, kept - commission - tcs - orderDelivery - orderLogistics - Math.max(0, toNum(own?.logisticsChargesTotal)));
    const want = wanted.reduce((a, h) => a + h.amount, 0);
    const scale = want > cap ? (want > 0 ? cap / want : 0) : 1;
    for (const h of wanted) {
      h.amount = round2(h.amount * scale);
      if (h.amount <= 0) continue;
      b.holds.push(h);
      if (h.bucket === "issue") b.heldForIssues += h.amount;
      else if (h.bucket === "delivery-review") b.heldDeliveryReview += h.amount;
      else b.heldPayoutWindow += h.amount;
      if (h.holdEndsAt && (!b.nextHoldEndsAt || h.holdEndsAt < b.nextHoldEndsAt)) b.nextHoldEndsAt = h.holdEndsAt;
    }
  }

  // RETURN / REPLACEMENT logistics recorded on item requests (both types). An
  // active (non rejected/cancelled) request whose deliveryCost has been set
  // adds that seller cost; absent cost -> 0. This is a different shipment leg
  // from the forward cost above, so the two never double-count.
  // On an order stamped with the seller-charges policy the request's legs are
  // the FIXED ₹49 charges, derived from its status (lib/sellerCharges); the
  // legacy deliveryCost field is then ignored so nothing is charged twice.
  const ordersById = new Map<string, PayableOrder>();
  for (const o of orders || []) if (o?.id) ordersById.set(String(o.id), o);
  for (const ir of itemRequests) {
    if (ir?.vendorId !== vendorUid) continue;
    b.returnLogisticsCharges += requestLogistics(ordersById.get(String(ir?.orderId || "")), ir);
  }

  // May go slightly negative when delivery costs outrun net merchandise
  // earnings; computeVendorPayable already documents and handles a negative
  // (recoverable-adjustment) result, and display callers clamp with max(0, …).
  b.adjustedEarnings = merchandise - b.sellerDeliveryCharges - b.returnLogisticsCharges;
  b.heldPayoutWindow = round2(b.heldPayoutWindow);
  b.heldForIssues = round2(b.heldForIssues);
  b.heldDeliveryReview = round2(b.heldDeliveryReview);
  b.heldTotal = round2(b.heldPayoutWindow + b.heldForIssues + b.heldDeliveryReview);
  b.openRefunds = round2(b.openRefunds);
  b.eligibleEarnings = b.adjustedEarnings - b.heldTotal;
  return b;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * The vendor's refund-adjusted earnings — the earnings half of `payable`,
 * before commitments. Exported so display screens can show a consistent
 * "earned" figure without re-deriving the deduction logic.
 */
export function computeVendorAdjustedEarnings(params: {
  vendorUid: string;
  orders: PayableOrder[];
  itemRequests?: PayableItemRequest[];
  legacyReturns?: PayableLegacyReturn[];
  sellerOrders?: PayableSellerOrder[];
}): number {
  return computeVendorEarningsBreakdown(params).adjustedEarnings;
}

/**
 * earnings − commitments for one vendor, itemised. `payable` may be NEGATIVE
 * — the negative part is the recoverable post-payout adjustment (see file
 * header).
 *
 * `excludeWithdrawalId` omits the request being settled or re-priced, so it is
 * not subtracted from the balance it is being checked against.
 */
export function computeVendorPayableBreakdown(params: {
  vendorUid: string;
  orders: PayableOrder[];
  payouts: PayablePayout[];
  withdrawals: PayableWithdrawal[];
  itemRequests?: PayableItemRequest[];
  legacyReturns?: PayableLegacyReturn[];
  sellerOrders?: PayableSellerOrder[];
  excludeWithdrawalId?: string | null;
  now?: Date;
}): VendorPayableBreakdown {
  const { vendorUid, payouts, withdrawals, excludeWithdrawalId } = params;
  const earnings = computeVendorEarningsBreakdown(params);
  let paidOut = 0;
  let reserved = 0;

  if (vendorUid) {
    // Direct admin settlements.
    for (const payout of payouts || []) {
      if (payout?.vendorId === vendorUid) {
        paidOut += toNum(payout?.amount);
      }
    }

    // Every other withdrawal already settled or reserved.
    for (const withdrawal of withdrawals || []) {
      if (excludeWithdrawalId && withdrawal?.id === excludeWithdrawalId) continue;
      if (!COMMITTED_STATUSES.includes(String(withdrawal?.status))) continue;
      if (withdrawal?.vendorId !== vendorUid) continue;
      if (String(withdrawal?.status) === "Paid") paidOut += toNum(withdrawal?.amount);
      else reserved += toNum(withdrawal?.amount);
    }
  }

  const committed = paidOut + reserved;
  // NEVER negative: held amounts are simply not payable yet, and a post-payout
  // shortfall is an internal recovery figure, not a seller balance.
  const payable = Math.max(0, earnings.eligibleEarnings - committed);
  const shortfall = Math.max(0, committed - earnings.adjustedEarnings);
  const recoveryOutstanding = round2(Math.min(committed, shortfall));
  const negativeEarningsCarried = round2(Math.max(0, -earnings.adjustedEarnings));
  return { ...earnings, paidOut, reserved, committed, payable, available: payable, recoveryOutstanding, negativeEarningsCarried };
}

/**
 * max(0, eligible earnings − commitments), for one vendor. Never negative (see
 * file header: holds, recoveryOutstanding).
 */
export function computeVendorPayable(params: {
  vendorUid: string;
  orders: PayableOrder[];
  payouts: PayablePayout[];
  withdrawals: PayableWithdrawal[];
  itemRequests?: PayableItemRequest[];
  legacyReturns?: PayableLegacyReturn[];
  sellerOrders?: PayableSellerOrder[];
  excludeWithdrawalId?: string | null;
  now?: Date;
}): number {
  return computeVendorPayableBreakdown(params).payable;
}

/** Whether a requested amount fits in what is left, with the reason if not. */
export function evaluateWithdrawalRequest(params: {
  amount: unknown;
  payable: number;
}):
  | { ok: true; amount: number }
  | { ok: false; reason: "invalid-amount" | "exceeds-payable"; payable: number } {
  // Strictly a number, not something that coerces to one. The Firestore rule
  // this replaces required `amount is number`, and silently accepting "500"
  // would quietly widen what the API takes compared with what it guaranteed
  // before.
  if (typeof params.amount !== "number") {
    return { ok: false, reason: "invalid-amount", payable: params.payable };
  }

  const amount = params.amount;

  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, reason: "invalid-amount", payable: params.payable };
  }

  // Whole rupees only — a fractional request cannot be paid out cleanly and is
  // a common way to probe rounding behaviour.
  if (Math.floor(amount) !== amount) {
    return { ok: false, reason: "invalid-amount", payable: params.payable };
  }

  if (amount > params.payable) {
    return { ok: false, reason: "exceeds-payable", payable: params.payable };
  }

  return { ok: true, amount };
}


/**
 * computeVendorEarningsBreakdown for every seller that appears on `orders`
 * (by vendorIds or line items) — a convenience loop over the ONE shared
 * calculation above, not a second formula. For marketplace-wide admin views.
 */
export function computeEarningsBreakdownByVendor(params: {
  orders: PayableOrder[];
  itemRequests?: PayableItemRequest[];
  legacyReturns?: PayableLegacyReturn[];
  sellerOrders?: PayableSellerOrder[];
}): Record<string, VendorEarningsBreakdown> {
  const vendorIds = new Set<string>();
  for (const order of params.orders || []) {
    const declared = Array.isArray(order?.vendorIds) ? (order.vendorIds as unknown[]) : [];
    const items = Array.isArray(order?.items) ? (order.items as { vendorId?: unknown }[]) : [];
    for (const v of [...declared, ...items.map((i) => i?.vendorId)]) {
      if (typeof v === "string" && v) vendorIds.add(v);
    }
  }
  const out: Record<string, VendorEarningsBreakdown> = {};
  for (const vendorUid of [...vendorIds].sort()) {
    out[vendorUid] = computeVendorEarningsBreakdown({ ...params, vendorUid });
  }
  return out;
}
