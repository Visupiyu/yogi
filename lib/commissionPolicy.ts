// YOMICO's seller commission policy.
//
//   - Before the introductory period (orders placed before 2026-12-08 IST):
//     0% — YOMICO's earlier, permanent zero-commission policy, under which
//     every order was charged ₹0 (verified: this file fixed the rate at 0 and
//     lib/vendorEarnings derived ₹0 for every order). Historical orders carry
//     no commission stamp at all and are never charged (lib/commissionSettlement).
//   - INTRODUCTORY period, 2026-12-08 00:00 IST through 2027-04-01 00:00:59 IST: 0%.
//   - From 2027-04-01 00:01:00 IST: 5% (STANDARD_COMMISSION_RATE). The standard
//     rate "begins on 1 April 2027 at 12:01 AM IST"; the minute 00:00–00:01
//     stays 0% (confirmed business decision, 2026-12-08).
//   - The instant that decides it is the server's ACCEPTANCE of the order: for
//     an online order, the finalize transaction that creates it after Razorpay
//     confirmed the payment CAPTURED (lib/onlineOrder, lib/mobileOnlineOrder —
//     never checkout start, redirect or authorization); for COD, the
//     place-order transaction. Stamped once, in that transaction.
//   - Only a SUCCESSFUL sale is ever charged: delivered, paid, the return
//     window closed, and not cancelled or returned (lib/commissionSettlement).
//     A failed, cancelled or returned sale is charged 0; a return after
//     settlement is compensated by a separate reversal ledger entry.
//
// The RATE is decided by the order's ACCEPTANCE instant — one server
// Timestamp, the same one written as the order's createdAt, in the
// transaction that creates the order (online: only after Razorpay confirmed
// the payment captured; COD: when the server accepts it) — compared with the
// period's boundaries as absolute instants in IST (Asia/Kolkata, UTC+05:30,
// no daylight saving), never a UTC calendar date. A client clock, checkout
// start, redirect or payment authorization never decides it. It is stamped on the order
// once (commissionTerms) and never re-applied: changing this policy never
// re-prices an existing order, earning or payout.
//
// The period is a reviewed code constant: changing it is a code change with a
// git history and a deploy, which is its audit trail. It is NOT the
// seller-registration period, and no admin setting can change it
// (settings/global's legacy commissionEnabled / commissionRate fields remain
// ignored). FAIL-CLOSED: if any field below is missing, not an explicit
// instant (start at IST midnight, end on a whole minute), or inconsistent,
// every order is stamped 0% — 5% is
// never applied unexpectedly.
//
// The approval reference is recorded exactly as supplied. The approval
// document itself has NOT been inspected (approvalRecordInspected: false).
//
// The only other seller-side charge is the delivery cost on free-delivery
// orders (lib/deliveryRules.ts), a separate concept and never a commission.
// GST on YOMICO's commission and GST TCS on the seller's sales are SEPARATE
// accounting concepts. Owner-confirmed (2026-12-09): the 5% commission is
// INCLUSIVE of 18% GST, which YOMICO pays on its own commission income —
// nothing is added on top, so the seller is charged exactly the commission
// amount. commissionGstSplit() only SEPARATES that amount into its taxable
// value and GST for YOMICO's records. TCS lives in lib/sellerCharges.
//
// Dependency-free so the browser, server routes and payout maths can all
// import it.

/** YOMICO's business time zone: India Standard Time, UTC+05:30, no DST. */
export const BUSINESS_TIME_ZONE = "Asia/Kolkata";
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** Rate before and during the introductory period (and whenever the period is not configured). */
export const INTRODUCTORY_COMMISSION_RATE = 0;
/** Rate for orders placed at or after the end of the introductory period. */
export const STANDARD_COMMISSION_RATE = 0.05;
/** Identifies the rule set an order's terms were stamped under. */
export const COMMISSION_POLICY_VERSION = "commission-v2";

/**
 * The introductory rate, kept for the legacy `commissionRate` field stamped on
 * orders. Displays use commissionRateNow() instead; payout maths never derives
 * commission from either.
 */
export const YOMICO_COMMISSION_RATE = INTRODUCTORY_COMMISSION_RATE;
export const YOMICO_COMMISSION_AMOUNT = 0;

export type IntroductoryCommissionPeriod = {
  /** IST midnight the introductory period starts, as an ISO-8601 instant with an explicit offset. */
  startsAt: string | null;
  /** The instant it ends (exclusive), on a whole IST minute: orders accepted from this instant are charged STANDARD_COMMISSION_RATE. */
  endsAt: string | null;
  /** Who approved these dates, as supplied. */
  approvedBy: string | null;
  /** The approval record, exactly as supplied. */
  approvalReference: string | null;
  /** Whether the approval document itself was available and inspected. Informational; not a switch. */
  approvalRecordInspected?: boolean;
};

/**
 * APPROVED BUSINESS DECISION (as supplied to engineering):
 *   introductory from 2026-12-08 at 0%; 5% from 2027-04-01 12:01 AM IST.
 * The approval reference was SUPPLIED, not inspected (approvalRecordInspected).
 */
export const INTRODUCTORY_COMMISSION_PERIOD: IntroductoryCommissionPeriod = {
  startsAt: "2026-12-08T00:00:00+05:30",
  endsAt: "2027-04-01T00:01:00+05:30",
  approvedBy: "Managing Director, YOMICO E-COMMERCE PRIVATE LIMITED",
  approvalReference: "Board Resolution 2026/03",
  approvalRecordInspected: false,
};

/** Only a full instant with an explicit offset (Z or ±hh:mm) — never a bare date, never local time. */
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const toInstant = (v: unknown): Date | null => {
  if (typeof v !== "string" || !INSTANT_PATTERN.test(v)) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};
const filled = (v: unknown) => typeof v === "string" && v.trim().length > 0;

/** The IST calendar date (YYYY-MM-DD) of an instant. */
export function istDateOf(instant: Date): string {
  return new Date(instant.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}
/** Whether an instant falls exactly on a whole minute (no seconds). */
export function isWholeMinute(instant: Date): boolean {
  return instant.getTime() % 60_000 === 0;
}
/** Whether an instant is exactly midnight in IST. */
export function isIstMidnight(instant: Date): boolean {
  return (instant.getTime() + IST_OFFSET_MS) % 86_400_000 === 0;
}

export type IntroductoryPeriodStatus =
  | { configured: true; startsAt: Date; endsAt: Date }
  | { configured: false; missing: string[] };

/** Whether the period is fully and consistently configured, and if not, what is missing or wrong. */
export function introductoryPeriodStatus(
  period: IntroductoryCommissionPeriod = INTRODUCTORY_COMMISSION_PERIOD
): IntroductoryPeriodStatus {
  const missing: string[] = [];
  const startsAt = toInstant(period?.startsAt);
  const endsAt = toInstant(period?.endsAt);
  if (!startsAt) missing.push("startsAt");
  else if (!isIstMidnight(startsAt)) missing.push("startsAt at IST midnight");
  if (!endsAt) missing.push("endsAt");
  else if (!isWholeMinute(endsAt)) missing.push("endsAt on a whole minute");
  if (!filled(period?.approvedBy)) missing.push("approvedBy");
  if (!filled(period?.approvalReference)) missing.push("approvalReference");
  if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) missing.push("endsAt after startsAt");
  if (missing.length > 0 || !startsAt || !endsAt) return { configured: false, missing };
  return { configured: true, startsAt, endsAt };
}

export type CommissionBasis = "pre-introductory" | "introductory" | "standard" | "introductory-unconfigured";
const BASES: readonly CommissionBasis[] = ["pre-introductory", "introductory", "standard", "introductory-unconfigured"];

/** The terms an order is stamped with when it is placed (orders.commissionTerms). */
export type CommissionTerms = {
  rate: number;
  basis: CommissionBasis;
  policyVersion: string;
  /** The configured end of the introductory period at stamping time, or null when unconfigured. */
  introductoryEndsAt: string | null;
  /**
   * The trusted server instant the rate was decided from (ISO, UTC) and its
   * IST calendar date. Since commission-v2 this is the order's ACCEPTANCE
   * instant (= its createdAt), see stampEvent.
   */
  placedAt?: string;
  placedOnIst?: string;
  /** Which server event that instant is. Absent on stamps written before it was recorded. */
  stampEvent?: CommissionStampEvent;
};

/** The server events an order's commission rate may be stamped at. */
export type CommissionStampEvent = "online-payment-captured" | "cod-order-accepted";
const STAMP_EVENTS: readonly CommissionStampEvent[] = ["online-payment-captured", "cod-order-accepted"];

/**
 * The commission terms for an order placed at `placedAt`: 0% before and
 * during the introductory period, 5% from its end — and 0% whenever the
 * period is not fully and consistently configured.
 */
export function commissionTermsAt(
  placedAt: Date,
  period: IntroductoryCommissionPeriod = INTRODUCTORY_COMMISSION_PERIOD
): CommissionTerms {
  const status = introductoryPeriodStatus(period);
  const when = { placedAt: placedAt.toISOString(), placedOnIst: istDateOf(placedAt) };
  if (!status.configured) {
    return { rate: INTRODUCTORY_COMMISSION_RATE, basis: "introductory-unconfigured", policyVersion: COMMISSION_POLICY_VERSION, introductoryEndsAt: null, ...when };
  }
  const t = placedAt.getTime();
  const basis: CommissionBasis =
    t >= status.endsAt.getTime() ? "standard" : t >= status.startsAt.getTime() ? "introductory" : "pre-introductory";
  return {
    rate: basis === "standard" ? STANDARD_COMMISSION_RATE : INTRODUCTORY_COMMISSION_RATE,
    basis,
    policyVersion: COMMISSION_POLICY_VERSION,
    introductoryEndsAt: status.endsAt.toISOString(),
    ...when,
  };
}

/** The rate a sale placed NOW would be stamped with — for ESTIMATES and displays only. */
export function commissionRateNow(now: Date = new Date()): { rate: number; basis: CommissionBasis } {
  const t = commissionTermsAt(now);
  return { rate: t.rate, basis: t.basis };
}

/** The two rates this policy can stamp. Anything else on an order is not a valid stamp. */
export function isPolicyCommissionRate(rate: unknown): rate is number {
  return rate === INTRODUCTORY_COMMISSION_RATE || rate === STANDARD_COMMISSION_RATE;
}

/** A well-formed stamped terms object, or null (an unstamped / historical order). */
export function readCommissionTerms(value: unknown): CommissionTerms | null {
  const t = value as Partial<CommissionTerms> | null | undefined;
  if (!t || typeof t !== "object") return null;
  if (!isPolicyCommissionRate(t.rate)) return null;
  if (typeof t.basis !== "string" || !(BASES as readonly string[]).includes(t.basis)) return null;
  if ((t.basis === "standard") !== (t.rate === STANDARD_COMMISSION_RATE)) return null;
  if (typeof t.policyVersion !== "string") return null;
  return {
    rate: t.rate,
    basis: t.basis as CommissionBasis,
    policyVersion: t.policyVersion,
    introductoryEndsAt: typeof t.introductoryEndsAt === "string" ? t.introductoryEndsAt : null,
    ...(typeof t.placedAt === "string" ? { placedAt: t.placedAt } : {}),
    ...(typeof t.placedOnIst === "string" ? { placedOnIst: t.placedOnIst } : {}),
    ...(typeof t.stampEvent === "string" && (STAMP_EVENTS as readonly string[]).includes(t.stampEvent) ? { stampEvent: t.stampEvent } : {}),
  };
}

/**
 * The commission on a successful sale's commissionable value (the seller's
 * net product value after seller-funded discounts, delivery excluded): whole
 * rupees, half up.
 */
/** GST rate inside YOMICO's (GST-inclusive) commission. */
export const COMMISSION_GST_RATE = 0.18;

export type CommissionGstSplit = { rate: number; inclusive: true; taxableValue: number; gst: number };

/**
 * Splits a GST-INCLUSIVE commission amount into its taxable value and 18% GST
 * (paise): taxable = amount × 100 / 118, GST = amount − taxable, so the two
 * always add back to the amount charged — nothing is added on top. A
 * negative amount (none is written today) splits symmetrically.
 */
export function commissionGstSplit(amount: number): CommissionGstSplit {
  const a = Number.isFinite(amount) ? amount : 0;
  const taxableValue = Math.round((a * 100) / (100 + COMMISSION_GST_RATE * 100) * 100) / 100;
  const gst = Math.round((a - taxableValue) * 100) / 100;
  return { rate: COMMISSION_GST_RATE, inclusive: true, taxableValue, gst };
}

export function commissionAmount(base: number, rate: number): number {
  if (!Number.isFinite(base) || base <= 0 || !isPolicyCommissionRate(rate)) return 0;
  return Math.round(base * rate);
}

/**
 * The fields EVERY newly placed order is stamped with (server-side, in the
 * transaction that creates it): the rate it will be charged if — and only
 * when — the sale becomes successful, and "pending" settlement. Orders without
 * them (placed before this policy) are never charged.
 */
export function commissionOrderStamp(acceptedAt: Date, event: CommissionStampEvent): {
  commissionTerms: CommissionTerms;
  commissionStatus: "pending";
} {
  return { commissionTerms: { ...commissionTermsAt(acceptedAt), stampEvent: event }, commissionStatus: "pending" };
}
