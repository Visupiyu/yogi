// Seller Order Settlement Statement — one seller's settlement for ONE order.
//
// Every rupee here comes from lib/vendorPayable.ts's computeVendorEarningsBreakdown
// (the same function behind the seller wallet, payout report, withdrawals and
// admin payouts) run over just this order. There is no second formula: this
// file only decides which orders the engine is asked about and labels the
// result. Commission in the figures is therefore the SETTLED commission (the
// ledger, net of reversals; ₹0 until the sale settles), the seller delivery charge is the
// stored sellerOrders snapshot (or the engine's own legacy fallback), and the
// coupon split and return deductions are exactly the engine's.
//
// The engine only counts Delivered + Paid + !needsReview orders. For an order
// that is not there YET (in transit, COD awaiting verification, on review hold)
// the statement asks the same engine what the order will settle at once it
// is — clearly marked "projected" and never counted as payable. Cancelled /
// returned-to-origin orders settle at nothing and are not projected.
import { fixedForwardCharge } from "@/lib/sellerCharges";
import {
  computeVendorEarningsBreakdown,
  type PayableItemRequest,
  type PayableLegacyReturn,
  type PayableOrder,
  type PayableSellerOrder,
  type PayoutHoldLine,
} from "@/lib/vendorPayable";
import { netSettledCommission, settledCommissionAmount } from "@/lib/vendorPayable";
import { commissionAmount, readCommissionTerms } from "@/lib/commissionPolicy";

export type SellerSettlementStatus =
  | "SETTLEMENT_ELIGIBLE"
  | "PENDING_DELIVERY"
  | "AWAITING_PAYMENT_CONFIRMATION"
  | "ON_HOLD_REVIEW"
  | "NOT_PAYABLE";

export type SellerOrderStatementFigures = {
  grossSales: number;
  /** The discount this seller bears (pre-H3 coupons, seller-borne rewards). */
  discountShare: number;
  /** Reporting only: this seller's share of a YOMICO-funded coupon — NOT deducted. */
  yomicoCouponShare: number;
  commission: number;
  /** GST TCS (0.5% of the basic, pre-GST amount) withheld on this order, net of reversals. */
  tcs: number;
  sellerDeliveryCharges: number;
  returnDeductions: number;
  returnLogisticsCharges: number;
  adjustedEarnings: number;
};

export type SellerOrderStatement = {
  orderId: string;
  orderNumber: string | null;
  orderStatus: string;
  paymentMethod: string | null;
  paymentStatus: string | null;
  orderDate: string | null;
  /** What the CUSTOMER paid for the whole order (all sellers, incl. any customer delivery charge). */
  customerOrderTotal: number;
  /** The order's ONE delivery cost and whether the customer got free delivery. */
  orderDeliveryCost: number;
  freeDeliveryApplied: boolean;
  /** Stamped with the seller-charges policy: fixed ₹49 per courier leg (lib/sellerCharges). */
  fixedCourierCharges: boolean;
  settlementStatus: SellerSettlementStatus;
  /** True only when these figures are already part of the seller's payable. */
  countsTowardPayable: boolean;
  /** "actual" = counted by the engine now; "projected" = the engine's figures once eligible; "none" = settles at nothing. */
  basis: "actual" | "projected" | "none";
  /** Where the seller delivery charge came from. */
  deliveryChargeSource: "snapshot" | "legacy-recalculated" | "none";
  /** This seller's figures only — straight from computeVendorEarningsBreakdown. */
  figures: SellerOrderStatementFigures;
  /**
   * Payout eligibility of THIS seller's products on the order (only when the
   * order counts toward payable; null otherwise). Held amounts are not paid;
   * eligible is what this order contributes to the next payout date, before
   * amounts already paid and order-independent charges.
   */
  payout: null | {
    heldPayoutWindow: number;
    heldForIssues: number;
    heldDeliveryReview: number;
    eligible: number;
    holds: PayoutHoldLine[];
    nextPayoutDate: string;
  };
  /**
   * Commission status, kept apart from the figures so an ESTIMATE is never
   * shown as a deduction: "settled" = figures.commission was charged (net of
   * reversals); "pending" = not charged yet — `estimated` is what the stamped
   * rate would give if the sale succeeds now; "not-charged" = never charged
   * (historical, cancelled, or a 0% sale with nothing to settle).
   */
  commissionInfo: {
    status: "settled" | "pending" | "not-charged";
    /** The rate stamped on the order when it was placed, or null (unstamped / historical). */
    rate: number | null;
    /** ESTIMATE only (status "pending"): never deducted, never in the figures. */
    estimated: number | null;
    /** Commission given back for returns after settlement (status "settled"). */
    reversed: number;
    /**
     * Completed refunds on this order awaiting YOMICO's commission
     * reconciliation (they could not be attributed to a product and seller).
     * Nothing has been deducted or credited for them.
     */
    pendingReconciliation: number;
  };
};

const NOT_PAYABLE_STATUSES = new Set(["Cancelled", "Returned"]);

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function isoDate(v: unknown): string | null {
  const d = (v as { toDate?: () => Date } | null)?.toDate?.();
  if (d instanceof Date && !Number.isNaN(d.getTime())) return d.toISOString();
  if (typeof v === "string") return v;
  return null;
}

export function buildSellerOrderStatement(params: {
  vendorUid: string;
  order: PayableOrder & { id: string };
  sellerOrder?: PayableSellerOrder | null;
  itemRequests?: PayableItemRequest[];
  legacyReturns?: PayableLegacyReturn[];
  /** The instant payout eligibility is judged at (default: the server clock). */
  now?: Date;
}): SellerOrderStatement {
  const { vendorUid, order, sellerOrder } = params;
  const status = typeof order.status === "string" ? order.status : "";
  const paymentStatus = typeof order.paymentStatus === "string" ? order.paymentStatus : null;

  let settlementStatus: SellerSettlementStatus;
  if (NOT_PAYABLE_STATUSES.has(status)) settlementStatus = "NOT_PAYABLE";
  else if (order.needsReview === true) settlementStatus = "ON_HOLD_REVIEW";
  else if (status !== "Delivered") settlementStatus = "PENDING_DELIVERY";
  else if (paymentStatus !== "Paid") settlementStatus = "AWAITING_PAYMENT_CONFIRMATION";
  else settlementStatus = "SETTLEMENT_ELIGIBLE";

  const basis: SellerOrderStatement["basis"] =
    settlementStatus === "SETTLEMENT_ELIGIBLE"
      ? "actual"
      : settlementStatus === "NOT_PAYABLE"
      ? "none"
      : "projected";

  // Only this order's own return requests and this seller's own record.
  const itemRequests = (params.itemRequests || []).filter(
    (ir) => String(ir?.orderId || "") === order.id && ir?.vendorId === vendorUid
  );
  const sellerOrders =
    sellerOrder && sellerOrder.vendorId === vendorUid && String(sellerOrder.orderId || "") === order.id
      ? [sellerOrder]
      : [];

  // The engine, unchanged. "projected" asks it about this order as it will be
  // once Delivered + Paid; "none" and "actual" ask about the order as it is.
  const engineOrder =
    basis === "projected"
      ? { ...order, status: "Delivered", paymentStatus: "Paid", needsReview: false }
      : order;
  const b = computeVendorEarningsBreakdown({
    vendorUid,
    orders: [engineOrder],
    itemRequests,
    legacyReturns: params.legacyReturns || [],
    sellerOrders,
    ...(params.now ? { now: params.now } : {}),
  });

  const snapshot = sellerOrders[0]?.sellerDeliveryCharge;
  const deliveryChargeSource: SellerOrderStatement["deliveryChargeSource"] =
    basis === "none"
      ? "none"
      : typeof snapshot === "number" && Number.isFinite(snapshot) && snapshot >= 0
      ? "snapshot"
      : "legacy-recalculated";

  const terms = readCommissionTerms((order as { commissionTerms?: unknown }).commissionTerms);
  const settledGross = settledCommissionAmount(sellerOrders[0]);
  const pendingReconciliation = Math.max(0, Number((sellerOrders[0] as { commissionReconciliationPending?: unknown } | undefined)?.commissionReconciliationPending) || 0);
  const commissionInfo: SellerOrderStatement["commissionInfo"] =
    settledGross !== null
      ? { status: "settled", rate: terms?.rate ?? null, estimated: null, reversed: settledGross - netSettledCommission(sellerOrders[0]), pendingReconciliation }
      : terms && basis !== "none" && (order as { commissionStatus?: unknown }).commissionStatus === "pending"
      ? {
          status: "pending",
          rate: terms.rate,
          estimated: commissionAmount(Math.max(0, b.grossSales - b.discountShare - b.returnDeductions), terms.rate),
          reversed: 0,
          pendingReconciliation,
        }
      : { status: "not-charged", rate: terms?.rate ?? null, estimated: null, reversed: 0, pendingReconciliation };

  return {
    orderId: order.id,
    orderNumber: typeof order.orderNumber === "string" ? order.orderNumber : null,
    orderStatus: status,
    paymentMethod: typeof order.paymentMethod === "string" ? order.paymentMethod : null,
    paymentStatus,
    orderDate: isoDate(order.createdAt),
    customerOrderTotal: num(order.finalTotal ?? order.total),
    orderDeliveryCost: num(order.deliveryCost),
    freeDeliveryApplied: order.freeDeliveryApplied === true,
    fixedCourierCharges: fixedForwardCharge(order as { sellerChargesPolicy?: unknown }) !== null,
    settlementStatus,
    countsTowardPayable: basis === "actual",
    basis,
    deliveryChargeSource,
    figures: {
      grossSales: b.grossSales,
      discountShare: b.discountShare,
      yomicoCouponShare: b.yomicoCouponShare,
      commission: b.commission,
      tcs: b.tcs,
      sellerDeliveryCharges: b.sellerDeliveryCharges,
      returnDeductions: b.returnDeductions,
      returnLogisticsCharges: b.returnLogisticsCharges,
      adjustedEarnings: b.adjustedEarnings,
    },
    commissionInfo,
    payout: basis === "actual"
      ? {
          heldPayoutWindow: b.heldPayoutWindow,
          heldForIssues: b.heldForIssues,
          heldDeliveryReview: b.heldDeliveryReview,
          eligible: Math.max(0, Math.round(b.eligibleEarnings * 100) / 100),
          holds: b.holds,
          nextPayoutDate: b.nextPayoutDate,
        }
      : null,
  };
}
