// GST TCS COLLECTION REGISTER — pure rules (no Firestore). The server side is
// recordTcsRegister in lib/commissionSettlementServer.
//
// Why this exists (PR #24 TCS timing review): CBIC guidance is that an
// e-commerce operator collects TCS in the month in which it COLLECTS THE
// CONSIDERATION from the customer, and deposits it by the 10th of the next
// month (GSTR-8). The commission settlement ledger records TCS only when the
// return window has closed — often in a later month. So TCS is ACCOUNTED here,
// per order and seller, dated by the payment event, independent of payout
// eligibility, return windows and commission settlement:
//
//   collection        +TCS on the seller's pre-GST value, period = the IST
//                     month YOMICO received the customer's payment
//   return            −TCS on a refunded line's pre-GST value (original heads),
//                     period = the IST month the refund was recorded
//   return-reversal   +TCS when a recorded refund is undone (provider reversal)
//
// GSTR-8 per month and seller GSTIN = Σ collections − Σ returns (+ reversals),
// each head separately. A month whose returns exceed its supplies shows a
// NEGATIVE net (flagged) — how that is carried is for the GST practitioner.
//
// The register is ACCOUNTING ONLY: lib/vendorPayable never reads it, so it
// cannot deduct anything from a seller (the seller deduction is unchanged:
// tcsSettlement on the seller record, written once at commission settlement).
//
// THREE DIFFERENT THINGS — never labelled as one another:
//   LIABILITY  this register: TCS YOMICO owes for the month the payment was
//              collected (status "liability-accrued"; basis "liability").
//   WITHHELD   the seller ledger: TCS actually taken from the seller's
//              earnings (tcsSettlement status "recorded", at settlement,
//              net of reversals) — lib/vendorPayable netTcs.
//   DEPOSITED  paid to the Government (GSTR-8 / challan): NOT TRACKED by this
//              system at all — reports say "not-tracked", never "deposited".
// reconcileSellerTcs below compares LIABILITY with WITHHELD per order.

import { netTcs, type PayableSellerOrder } from "@/lib/vendorPayable";

import type { TcsComponentAmounts, TcsHead } from "@/lib/tax/tcsClassification";

/** A register entry's status: valued liability, or why it could not be valued. */
export type TcsLiabilityStatus = "liability-accrued" | "pending-review" | "base-unavailable";

export const TCS_REGISTER_COLLECTION = "tcsRegister";

const TCS_HEADS: TcsHead[] = ["cgst", "sgst", "utgst", "igst"];
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** "YYYY-MM" of an instant in India Standard Time (UTC+5:30, no DST). */
export function istPeriod(at: Date): string {
  const ist = new Date(at.getTime() + 330 * 60_000);
  return `${ist.getUTCFullYear()}-${String(ist.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** When GSTR-8 for a period is due: the 10th of the following month (IST date). */
export function tcsDepositDueDate(period: string): string {
  const [y, m] = period.split("-").map(Number);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, "0")}-10`;
}

type Doc = Record<string, unknown>;

function toDate(v: unknown): Date | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (v && typeof v === "object" && typeof (v as { toDate?: unknown }).toDate === "function") {
    const d = (v as { toDate: () => Date }).toDate();
    return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
  }
  if (typeof v === "string" && v) {
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export type TcsCollectionEvent =
  | {
      collected: true;
      method: "ONLINE" | "PAY_ON_DELIVERY_UPI";
      /** When YOMICO received the customer's money (the event TCS is dated by). */
      collectedAt: Date;
      /** Which recorded field that instant comes from. */
      evidence: "online-payment-captured" | "order-finalized" | "pod-payment-submitted" | "pod-payment-verified";
    }
  | { collected: false; reason: "not-paid" | "payment-unverified" | "unsupported-method" | "no-payment-time" | "duplicate-payment-record" };

/**
 * When — and whether — YOMICO has received the customer's consideration for
 * an order, from SERVER-RECORDED facts only:
 *
 *  - ONLINE (Razorpay, web and mobile): the payment is captured into YOMICO's
 *    Razorpay account before the order exists; the order is written by the
 *    server finaliser (verify route or webhook) with paymentStatus "Paid" and
 *    the capture instant stamped as commissionTerms.placedAt (stampEvent
 *    "online-payment-captured"). Older orders fall back to createdAt, which is
 *    the same finalisation instant.
 *  - PAY_ON_DELIVERY_UPI (YOMICO's COD): the customer pays YOMICO's UPI at the
 *    doorstep; the delivery partner records the reference (AwaitingVerification,
 *    paymentSubmittedAt) and an admin verifies it in YOMICO's account (Paid,
 *    paymentVerifiedAt). Collected only once VERIFIED, dated when the payment
 *    was made (paymentSubmittedAt), else when verified.
 *
 * Nothing else (unpaid, awaiting verification, a duplicate-capture record that
 * is to be refunded) is a collection.
 */
export function tcsCollectionEvent(order: Doc | null | undefined): TcsCollectionEvent {
  if (!order || order.paymentStatus !== "Paid") {
    return { collected: false, reason: order?.paymentStatus === "AwaitingVerification" ? "payment-unverified" : "not-paid" };
  }
  if (order.duplicateIntentPayment) return { collected: false, reason: "duplicate-payment-record" };
  if (order.paymentMethod === "ONLINE") {
    const terms = order.commissionTerms as Doc | undefined;
    const captured = terms?.stampEvent === "online-payment-captured" ? toDate(terms.placedAt) : null;
    if (captured) return { collected: true, method: "ONLINE", collectedAt: captured, evidence: "online-payment-captured" };
    const created = toDate(order.createdAt);
    return created
      ? { collected: true, method: "ONLINE", collectedAt: created, evidence: "order-finalized" }
      : { collected: false, reason: "no-payment-time" };
  }
  if (order.paymentMethod === "PAY_ON_DELIVERY_UPI") {
    const verified = toDate(order.paymentVerifiedAt);
    if (!verified) return { collected: false, reason: "payment-unverified" };
    const submitted = toDate(order.paymentSubmittedAt);
    return submitted && submitted.getTime() <= verified.getTime()
      ? { collected: true, method: "PAY_ON_DELIVERY_UPI", collectedAt: submitted, evidence: "pod-payment-submitted" }
      : { collected: true, method: "PAY_ON_DELIVERY_UPI", collectedAt: verified, evidence: "pod-payment-verified" };
  }
  return { collected: false, reason: "unsupported-method" };
}

export type TcsRegisterKind = "collection" | "return" | "return-reversal";

/** One register entry as stored (amounts always ≥ 0; the kind gives the sign). */
export type TcsRegisterEntry = {
  kind: TcsRegisterKind;
  orderId: string;
  vendorId: string;
  period: string;
  status: TcsLiabilityStatus;
  basicAmount: number | null;
  amount: number;
  components: TcsComponentAmounts | null;
  sellerGstin?: string;
  reason?: string | null;
  recordedAfterDueDate?: boolean;
};

export type TcsMonthlySellerSummary = {
  period: string;
  vendorId: string;
  sellerGstin: string;
  /** Pre-GST value of supplies whose consideration was collected this month. */
  grossSupplies: number;
  /** Pre-GST value returned / refunded this month (net of reversed refunds). */
  returns: number;
  /** grossSupplies − returns — may be NEGATIVE (returns of earlier months' sales). */
  netTaxableValue: number;
  /** Net TCS LIABILITY per head and in total (collections − returns + reversals) — NOT what was withheld or deposited. */
  liabilityComponents: TcsComponentAmounts;
  tcsLiability: number;
  /** Deposit with the Government is not recorded anywhere in this system. */
  depositStatus: "not-tracked";
  /** Entries for this month recorded AFTER its GSTR-8 due date — need an amendment. */
  recordedAfterDueDate: { orderId: string; kind: TcsRegisterKind }[];
  negativeNet: boolean;
  /** Entries that could not be valued (pending review / base unavailable): not in the totals. */
  unresolved: { orderId: string; kind: TcsRegisterKind; status: string; reason: string | null; basicAmount: number | null }[];
  depositDueBy: string;
};

/**
 * GSTR-8-style monthly view: per period and seller, net taxable value and net
 * TCS LIABILITY per head. Only "liability-accrued" entries are in the totals; everything else is
 * listed as unresolved so nothing is silently dropped or guessed.
 */
export function summariseTcsRegister(entries: TcsRegisterEntry[], period?: string): TcsMonthlySellerSummary[] {
  const by = new Map<string, TcsMonthlySellerSummary>();
  for (const e of entries) {
    if (period && e.period !== period) continue;
    const key = `${e.period}|${e.vendorId}`;
    let s = by.get(key);
    if (!s) {
      s = { period: e.period, vendorId: e.vendorId, sellerGstin: "", grossSupplies: 0, returns: 0, netTaxableValue: 0,
        liabilityComponents: {}, tcsLiability: 0, depositStatus: "not-tracked", recordedAfterDueDate: [],
        negativeNet: false, unresolved: [], depositDueBy: tcsDepositDueDate(e.period) };
      by.set(key, s);
    }
    if (!s.sellerGstin && e.sellerGstin) s.sellerGstin = e.sellerGstin;
    if (e.recordedAfterDueDate) s.recordedAfterDueDate.push({ orderId: e.orderId, kind: e.kind });
    if (e.status !== "liability-accrued" || e.basicAmount === null) {
      s.unresolved.push({ orderId: e.orderId, kind: e.kind, status: e.status, reason: e.reason ?? null, basicAmount: e.basicAmount });
      continue;
    }
    const sign = e.kind === "return" ? -1 : 1;
    if (e.kind === "collection") s.grossSupplies = r2(s.grossSupplies + e.basicAmount);
    else s.returns = r2(s.returns - sign * e.basicAmount);
    for (const h of TCS_HEADS) {
      const v = e.components?.[h];
      if (typeof v === "number") s.liabilityComponents[h] = r2((s.liabilityComponents[h] ?? 0) + sign * v);
    }
    s.tcsLiability = r2(s.tcsLiability + sign * e.amount);
  }
  for (const s of by.values()) {
    s.netTaxableValue = r2(s.grossSupplies - s.returns);
    s.negativeNet = s.netTaxableValue < 0;
  }
  return [...by.values()].sort((a, b) => (a.period + a.vendorId).localeCompare(b.period + b.vendorId));
}

export type TcsOrderReconciliation = {
  orderId: string;
  vendorId: string;
  /** Net TCS liability in the register (collections − returns + reversals). */
  liability: number;
  /** Net TCS actually withheld from the seller (seller ledger, lib/vendorPayable netTcs). */
  withheld: number;
  /** liability − withheld: > 0 = YOMICO owes TCS it has not yet recovered from the seller. */
  notYetWithheld: number;
  state:
    | "matched"
    | "awaiting-settlement"     // liability recorded; the seller is charged when commission settles
    | "differs-after-settlement" // settled, but liability ≠ withheld (e.g. mixed-rate rounding) — review
    | "withheld-without-liability" // charged the seller with no register liability — review
    | "unvalued";               // pending-review / base-unavailable: nothing valued, nothing withheld
};

/**
 * Per order and seller: the TCS LIABILITY in the register against the TCS
 * WITHHELD from the seller. Never claims anything about deposits. Every gap is
 * visible: a liability not yet recovered from the seller (YOMICO funds the
 * deposit until settlement) and any withholding the register cannot explain.
 */
export function reconcileSellerTcs(
  entries: TcsRegisterEntry[],
  sellerRecords: (PayableSellerOrder & { orderId?: unknown; vendorId?: unknown; commissionSettlement?: unknown })[]
): TcsOrderReconciliation[] {
  const key = (o: string, v: string) => `${o}|${v}`;
  const rows = new Map<string, TcsOrderReconciliation & { valued: boolean; unvalued: boolean; settled: boolean }>();
  const row = (orderId: string, vendorId: string) => {
    let r = rows.get(key(orderId, vendorId));
    if (!r) {
      r = { orderId, vendorId, liability: 0, withheld: 0, notYetWithheld: 0, state: "matched", valued: false, unvalued: false, settled: false };
      rows.set(key(orderId, vendorId), r);
    }
    return r;
  };
  for (const e of entries) {
    const r = row(e.orderId, e.vendorId);
    if (e.status !== "liability-accrued") { r.unvalued = true; continue; }
    r.valued = true;
    r.liability = r2(r.liability + (e.kind === "return" ? -1 : 1) * e.amount);
  }
  for (const so of sellerRecords) {
    if (typeof so.orderId !== "string" || typeof so.vendorId !== "string") continue;
    const settled = !!so.commissionSettlement;
    const withheld = netTcs(so);
    if (!settled && withheld === 0 && !rows.has(key(so.orderId, so.vendorId))) continue;
    const r = row(so.orderId, so.vendorId);
    r.withheld = withheld;
    r.settled = settled;
  }
  const out: TcsOrderReconciliation[] = [];
  for (const r of rows.values()) {
    r.notYetWithheld = r2(r.liability - r.withheld);
    r.state =
      !r.valued && r.unvalued && r.withheld === 0 ? "unvalued"
      : Math.abs(r.notYetWithheld) < 0.005 ? "matched"
      : !r.valued && r.withheld > 0 ? "withheld-without-liability"
      : !r.settled ? "awaiting-settlement"
      : "differs-after-settlement";
    const { valued: _v, unvalued: _u, settled: _s, ...rest } = r;
    void _v; void _u; void _s;
    out.push(rest);
  }
  return out.sort((a, b) => key(a.orderId, a.vendorId).localeCompare(key(b.orderId, b.vendorId)));
}
