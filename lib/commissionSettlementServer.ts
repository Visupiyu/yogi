import crypto from "crypto";
import { FieldPath, FieldValue, Timestamp, type Firestore, type Transaction } from "firebase-admin/firestore";
import { computeVendorShare } from "@/lib/vendorEarnings";
import { istPeriod, reconcileSellerTcs, tcsCollectionEvent, tcsDepositDueDate, TCS_REGISTER_COLLECTION, type TcsCollectionEvent, type TcsRegisterEntry } from "@/lib/tax/tcsRegister";
import { preGstFactor, readSellerChargesPolicy, TCS_RATE } from "@/lib/sellerCharges";
import { readTcsClassification, tcsComponentsOn, TCS_CGST_RATE, TCS_IGST_RATE, TCS_SGST_RATE, type TcsComponentAmounts, type TcsComponentRates, type TcsHead, type TcsReviewReason } from "@/lib/tax/tcsClassification";
import { commissionGstSplit } from "@/lib/commissionPolicy";
import { sellerOrderRecordId } from "@/lib/sellerOrderRecord";
import { returnWindowEndsAt } from "@/lib/returnEligibility";
import {
  COMMISSION_LEDGER_COLLECTION,
  COMMISSION_RECONCILIATION_COLLECTION,
  classifyCompletedRefunds,
  commissionLedgerId,
  commissionReversalId,
  computeCommissionEntries,
  evaluateCommissionEligibility,
  pendingReconciliationByVendor,
  planCommissionReversals,
  reconciliationCaseId,
  sellerNetLineValue,
  type CommissionEntry,
  type CommissionIneligibleReason,
  type ExistingReversal,
  type PlannedReversal,
  type ReconciliationAllocation,
  type ReconciliationCase,
  type RefundLine,
  type UnattributedRefund,
  caseAttributionKey,
  commissionCompensationId,
  planCommissionCompensations,
  type CommissionAdjustment,
  type CompensationLedgerEntry,
  type PlannedCompensation,
  type ReversalLedgerEntry,
} from "@/lib/commissionSettlement";
import type { PayableItemRequest, PayableLegacyReturn, PayableOrder } from "@/lib/vendorPayable";

// ---------------------------------------------------------------------------
// Commission settlement, post-settlement reversals and refund reconciliation —
// every write in one transaction per order, with deterministic ids (tx.create),
// so retries, repeated admin actions, concurrent calls and the cron can never
// write anything twice.
//
//   commissionLedger/{orderId}_{vendorId}            kind "commission" — the
//       immutable SETTLEMENT entry (never edited or deleted)
//   commissionLedger/{orderId}_{vendorId}_rev_{key}  kind "reversal" — one per
//       completed, attributed refund after settlement, for that seller only
//   commissionReconciliation/{orderId}_{key}         a completed refund that
//       cannot be attributed to a product and seller: PENDING until an admin
//       resolves it (explicit allocation) or dismisses it. No reversal is
//       written for it meanwhile, and it holds back settlement of an order
//       not yet settled.
//   sellerOrders/{orderId}_{vendorId}                mirrors read by the payout
//       maths and the seller's views: commissionSettlement (settled),
//       commissionReversedTotal (Σ reversals), commissionReconciliationPending
//       (pending cases that may concern this seller)
//
// Nothing here moves money, touches payments, refunds, GST, invoices or
// payouts.
//
// TAX (owner-confirmed 2026-12-09), recorded on the SAME immutable entries:
//   gstOnCommission — the 5% commission is GST-INCLUSIVE: each entry's amount
//     is split into taxable value + 18% GST (lib/commissionPolicy
//     commissionGstSplit). Nothing is added on top; YOMICO pays that GST.
//   tcs — 0.5% GST TCS on the seller's basic (pre-GST) amount, split into
//     CGST 0.25% + SGST/UTGST 0.25% (intra-state) or IGST 0.5% (inter-state)
//     by the classification frozen in the order's taxSnapshot at
//     confirmation (lib/tax/tcsClassification); unclassified -> status
//     "pending-review", nothing deducted. For orders
//     stamped with the seller-charges policy (lib/sellerCharges): recorded on
//     the settlement entry, reversed on a later refund's reversal entry and
//     re-recorded on a compensating entry — never more than was recorded. The
//     pre-GST share comes from the order's frozen per-line tax snapshot; when
//     it cannot be read, TCS is NOT guessed (status "base-unavailable").
//   Mirrored on the seller record (tcsSettlement / tcsReversedTotal /
//   tcsCompensatedTotal) for the payout maths. Income-tax TDS: not implemented.
// ---------------------------------------------------------------------------

type Doc = Record<string, unknown>;
type RefundState = {
  exists: boolean;
  order: Doc & PayableOrder;
  irDocs: { id: string; data: PayableItemRequest }[];
  legacyDocs: { id: string; data: PayableLegacyReturn }[];
  ledger: { id: string; data: Doc }[];
  cases: { id: string; data: Doc }[];
  /** Recorded payment-provider reversals of completed refunds on this order. */
  refundReversals?: { id: string; data: Doc }[];
};

/** Recorded payment-provider reversals of completed refunds (admin-recorded, with evidence). */
export const REFUND_REVERSAL_COLLECTION = "refundReversals";

/** Reads everything one order's commission depends on, inside the transaction (reads only). */
async function readRefundState(tx: Transaction, db: Firestore, orderId: string): Promise<RefundState> {
  const [orderSnap, irSnap, legacySnap, ledgerSnap, caseSnap, rrSnap] = await Promise.all([
    tx.get(db.collection("orders").doc(orderId)),
    tx.get(db.collection("itemRequests").where("orderId", "==", orderId)),
    tx.get(db.collection("returns").where("orderId", "==", orderId)),
    tx.get(db.collection(COMMISSION_LEDGER_COLLECTION).where("orderId", "==", orderId)),
    tx.get(db.collection(COMMISSION_RECONCILIATION_COLLECTION).where("orderId", "==", orderId)),
    tx.get(db.collection(REFUND_REVERSAL_COLLECTION).where("orderId", "==", orderId)),
  ]);
  return {
    exists: orderSnap.exists,
    order: { id: orderId, ...(orderSnap.data() || {}) } as Doc & PayableOrder,
    irDocs: irSnap.docs.map((d) => ({ id: d.id, data: d.data() as PayableItemRequest })),
    legacyDocs: legacySnap.docs.map((d) => ({ id: d.id, data: d.data() as PayableLegacyReturn })),
    ledger: ledgerSnap.docs.map((d) => ({ id: d.id, data: d.data() })),
    cases: caseSnap.docs.map((d) => ({ id: d.id, data: d.data() })),
    refundReversals: rrSnap.docs.map((d) => ({ id: d.id, data: d.data() })),
  };
}

/**
 * A case as classification reads it. The ORIGINAL decision (resolution) is
 * never edited; each audited correction is appended to `corrections` and the
 * LATEST decision is the one in force, under its own attribution key.
 */
const asCase = (c: { data: Doc }): ReconciliationCase & { refundAmount: number; revision: number } => {
  const key = String(c.data.refundKey || "");
  const corrections = Array.isArray(c.data.corrections) ? (c.data.corrections as Doc[]) : [];
  const revision = corrections.length;
  const latest = (revision > 0 ? corrections[revision - 1] : (c.data.resolution as Doc | undefined)) || {};
  return {
    key,
    status: c.data.status === "resolved" ? "resolved" : c.data.status === "dismissed" ? "dismissed" : "pending",
    candidateVendorIds: Array.isArray(c.data.candidateVendorIds) ? (c.data.candidateVendorIds as string[]) : [],
    allocations: Array.isArray(latest.allocations) ? (latest.allocations as ReconciliationAllocation[]) : [],
    attributionKey: caseAttributionKey(key, revision),
    supersededKeys: Array.from({ length: revision }, (_, r) => caseAttributionKey(key, r)),
    refundAmount: Number(c.data.refundAmount) || 0,
    revision,
  };
};

/**
 * The explicit, audited events that undo part of an attributed refund:
 * superseded reconciliation decisions, and recorded provider refund reversals
 * (cumulative seller value restored per attributed key and seller). Pure.
 */
export function refundAdjustments(state: Pick<RefundState, "order" | "cases" | "refundReversals">): {
  adjustments: CommissionAdjustment[];
  restored: Map<string, number>;
} {
  const adjustments: CommissionAdjustment[] = [];
  const vendors = vendorsOf(state.order);
  for (const c of state.cases.map(asCase)) {
    for (const key of c.supersededKeys || []) {
      for (const vendorId of vendors) {
        adjustments.push({ key, vendorId, restore: "all", source: "reconciliation-corrected", sourceTag: `r${c.revision}` });
      }
    }
  }
  const restored = new Map<string, number>();
  const lastTag = new Map<string, string>();
  const millis = (d: { data: Doc }) => (d.data.createdAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? 0;
  const docs = [...(state.refundReversals || [])].sort((a, b) => millis(a) - millis(b) || a.id.localeCompare(b.id));
  for (const d of docs) {
    for (const r of (Array.isArray(d.data.restoredBy) ? d.data.restoredBy : []) as { vendorId?: unknown; key?: unknown; value?: unknown }[]) {
      if (typeof r?.vendorId !== "string" || typeof r?.key !== "string" || typeof r?.value !== "number") continue;
      const k = `${r.key}|${r.vendorId}`;
      restored.set(k, Math.round(((restored.get(k) || 0) + r.value) * 100) / 100);
      lastTag.set(k, d.id);
    }
  }
  for (const [k, value] of restored) {
    const [key, vendorId] = k.split("|");
    adjustments.push({ key, vendorId, restore: value, source: "provider-refund-reversed", sourceTag: lastTag.get(k) || "rr" });
  }
  return { adjustments, restored };
}

const vendorsOf = (order: PayableOrder): string[] =>
  [...new Set((Array.isArray(order.items) ? (order.items as { vendorId?: unknown }[]) : [])
    .map((i) => i?.vendorId).filter((v): v is string => typeof v === "string" && !!v))].sort();

/** The order's lines, for an admin deciding a case: who sold what, and each line's seller-net value. */
function caseLineOptions(order: PayableOrder) {
  const items = Array.isArray(order.items) ? (order.items as Doc[]) : [];
  return items.map((l, lineIndex) => {
    const vendorId = typeof l.vendorId === "string" ? l.vendorId : "";
    const net = vendorId ? sellerNetLineValue(order, vendorId, lineIndex) : null;
    return {
      lineIndex,
      vendorId,
      productId: typeof l.productId === "string" && l.productId ? l.productId : String(l.id ?? ""),
      name: typeof l.name === "string" ? l.name : "",
      qty: Number(l.qty) || 0,
      sellerNetValue: net === null ? null : Math.round(net * 100) / 100,
    };
  });
}

function syncPendingMirrors(
  tx: Transaction,
  cases: (ReconciliationCase & { refundAmount?: number })[],
  sellerSnaps: Map<string, FirebaseFirestore.DocumentSnapshot>
) {
  const pending = pendingReconciliationByVendor(cases);
  const amounts = new Map<string, number>();
  for (const c of cases) {
    if (c.status !== "pending") continue;
    for (const v of c.candidateVendorIds || []) amounts.set(v, (amounts.get(v) || 0) + (Number(c.refundAmount) || 0));
  }
  for (const [vendorId, snap] of sellerSnaps) {
    if (!snap.exists) continue;
    const want = pending.get(vendorId) || 0;
    const wantAmount = Math.round((amounts.get(vendorId) || 0) * 100) / 100;
    const have = Number(snap.get("commissionReconciliationPending")) || 0;
    const haveAmount = Number(snap.get("commissionReconciliationPendingAmount")) || 0;
    if (want !== have || wantAmount !== haveAmount) {
      tx.update(snap.ref, { commissionReconciliationPending: want, commissionReconciliationPendingAmount: wantAmount });
    }
  }
}

/** A seller notification about THEIR own order only — never another seller's details. */
function notifySeller(tx: Transaction, db: Firestore, vendorId: string, title: string, message: string, at: Timestamp) {
  tx.set(db.collection("notifications").doc(), { userId: vendorId, role: "seller", type: "payout", read: false, title, message, createdAt: at });
}

/**
 * Writes reconciliation cases that do not exist yet, and brings every seller's
 * commissionReconciliationPending mirror up to date. Call after all reads.
 */
function writeCases(
  tx: Transaction,
  db: Firestore,
  state: RefundState,
  toOpen: UnattributedRefund[],
  sellerSnaps: Map<string, FirebaseFirestore.DocumentSnapshot>,
  ctx: { trigger: string; actorUid: string | null; phase: "before-settlement" | "after-settlement" },
  at: Timestamp
): string[] {
  const orderId = String(state.order.id);
  const existing = new Set(state.cases.map((c) => c.id));
  const opened: string[] = [];
  const all: (ReconciliationCase & { refundAmount?: number })[] = state.cases.map(asCase);
  for (const u of toOpen) {
    const id = reconciliationCaseId(orderId, u.key);
    if (existing.has(id) || opened.includes(id)) continue;
    tx.create(db.collection(COMMISSION_RECONCILIATION_COLLECTION).doc(id), {
      orderId,
      refundKey: u.key,
      source: u.source,
      sourceId: u.sourceId,
      reason: u.reason,
      refundAmount: u.refundAmount,
      candidateVendorIds: u.candidateVendorIds,
      lines: caseLineOptions(state.order),
      phase: ctx.phase,
      status: "pending",
      trigger: ctx.trigger,
      actorUid: ctx.actorUid,
      createdAt: at,
    });
    opened.push(id);
    all.push({ key: u.key, status: "pending", candidateVendorIds: u.candidateVendorIds, refundAmount: u.refundAmount });
    for (const v of u.candidateVendorIds) {
      notifySeller(tx, db, v, "A refund on your order is under review",
        `A refund on order ${orderId} is being reviewed by YOMICO. Up to ₹${u.refundAmount} of your payout on this order is held until the review is complete.`, at);
    }
  }
  syncPendingMirrors(tx, all, sellerSnaps);
  return opened;
}

async function readSellerRecords(tx: Transaction, db: Firestore, orderId: string, vendorIds: string[]) {
  const snaps = await Promise.all(vendorIds.map((v) => tx.get(db.collection("sellerOrders").doc(sellerOrderRecordId(orderId, v)))));
  return new Map(vendorIds.map((v, i) => [v, snaps[i]]));
}

// ---------------------------------------------------------------------------
// SETTLEMENT
// ---------------------------------------------------------------------------

export type SettleResult =
  | { settled: true; entries: CommissionEntry[] }
  | {
      settled: false;
      reason: CommissionIneligibleReason | "not-found" | "seller-record-missing" | "ledger-exists";
      casesOpened?: string[];
    };

export async function settleOrderCommission(db: Firestore, orderId: string, now: Date = new Date()): Promise<SettleResult> {
  const orderRef = db.collection("orders").doc(orderId);
  return db.runTransaction(async (tx): Promise<SettleResult> => {
    const state = await readRefundState(tx, db, orderId);
    if (!state.exists) return { settled: false, reason: "not-found" };
    const { order } = state;
    const itemRequests = state.irDocs.map((d) => d.data);
    // Legacy order-level return docs: one per order (deterministic id). A
    // Refunded one is a return; a Pending / Approved one is unresolved.
    const legacy = state.legacyDocs.map((d) => d.data);
    const legacyReturn = legacy.find((r) => r?.status === "Refunded") ?? legacy.find((r) => r?.status !== "Rejected") ?? null;

    const verdict = evaluateCommissionEligibility(order, now, itemRequests, legacyReturn);
    if (!verdict.eligible) return { settled: false, reason: verdict.reason };

    const refunds = classifyCompletedRefunds(order, state.irDocs, state.legacyDocs, state.cases.map(asCase), refundAdjustments(state).restored);
    const sellerSnaps = await readSellerRecords(tx, db, orderId, vendorsOf(order));
    const at = Timestamp.fromDate(now);

    // A completed refund that can't be attributed holds settlement back until
    // an admin resolves its case — the seller is never charged on a guess.
    if (refunds.unattributed.length > 0) {
      const casesOpened = writeCases(tx, db, state, refunds.unattributed, sellerSnaps,
        { trigger: "settlement", actorUid: null, phase: "before-settlement" }, at);
      return { settled: false, reason: "refund-needs-reconciliation", casesOpened };
    }

    const entries = computeCommissionEntries(order, verdict.terms, refunds.attributed);
    const ledgerRefs = entries.map((e) => db.collection(COMMISSION_LEDGER_COLLECTION).doc(commissionLedgerId(orderId, e.vendorId)));
    const ledgerSnaps = await Promise.all(ledgerRefs.map((r) => tx.get(r)));
    // An entry already exists while the order says pending: never write a
    // second one. Left for an admin to reconcile.
    if (ledgerSnaps.some((s) => s.exists)) return { settled: false, reason: "ledger-exists" };
    // Without the seller record the payout maths could not see the charge:
    // settle nothing rather than let the ledger and payouts disagree.
    if (entries.some((e) => !sellerSnaps.get(e.vendorId)?.exists)) return { settled: false, reason: "seller-record-missing" };

    const terms = verdict.terms;
    const windowEnd = returnWindowEndsAt(order);
    entries.forEach((e, i) => {
      const tcs = tcsAtSettlement(order, e.vendorId, e.commissionableValue);
      tx.create(ledgerRefs[i], {
        orderId,
        vendorId: e.vendorId,
        kind: "commission",
        rate: e.rate,
        amount: e.amount,
        vendorNetSubtotal: e.vendorNetSubtotal,
        returnDeduction: e.returnDeduction,
        commissionableValue: e.commissionableValue,
        // Refunds already completed (and so already excluded) at settlement:
        // a later reversal never gives their commission back a second time.
        refundsAtSettlement: e.refundsAtSettlement,
        returnKeysAtSettlement: e.refundsAtSettlement.map((r) => r.key),
        basis: terms.basis,
        policyVersion: terms.policyVersion,
        introductoryEndsAt: terms.introductoryEndsAt,
        placedAt: terms.placedAt ?? null,
        placedOnIst: terms.placedOnIst ?? null,
        returnWindowEndedAt: windowEnd ? Timestamp.fromDate(windowEnd) : null,
        gstOnCommission: commissionGstSplit(e.amount),
        tcs,
        settledAt: at,
      });
      tx.update(sellerSnaps.get(e.vendorId)!.ref, {
        commissionSettlement: { amount: e.amount, rate: e.rate, ledgerId: ledgerRefs[i].id, settledAt: at },
        ...(tcs ? { tcsSettlement: { amount: tcs.amount, basicAmount: tcs.basicAmount, rate: tcs.rate, status: tcs.status,
          supplyType: tcs.supplyType ?? null, components: tcs.components ?? null, reason: tcs.reason ?? null, ledgerId: ledgerRefs[i].id, settledAt: at } } : {}),
      });
    });
    tx.update(orderRef, { commissionStatus: "settled", commissionSettledAt: at });
    return { settled: true, entries };
  });
}

// ---------------------------------------------------------------------------
// REVERSAL — refunds completed after settlement.
//
// Callers: the admin item-refund route and the admin legacy-return route
// (after their own commit), the admin reconciliation endpoints and the
// settlement cron — all server-side; there is no client path. No payment
// webhook completes an item refund (Razorpay refunds only apply to cancelled,
// never-settled orders), so none calls this.
// ---------------------------------------------------------------------------

export type ReversalTrigger =
  | "item-return-refunded"
  | "legacy-return-refunded"
  | "admin-reconcile"
  | "reconciliation-resolved"
  | "reconciliation-corrected"
  | "provider-refund-reversed"
  | "cron-reconcile";

export type WrittenReversal = PlannedReversal & { vendorId: string; ledgerId: string };
export type WrittenCompensation = PlannedCompensation & { vendorId: string; ledgerId: string };
export type ReverseResult = {
  reversed: boolean;
  entries: WrittenReversal[];
  /** Compensating entries that re-charged commission (corrections, provider refund reversals). */
  compensations: WrittenCompensation[];
  casesOpened: string[];
  reason?: "not-found" | "not-settled" | "settlement-missing" | "nothing-to-reverse";
};

/**
 * One ledger entry's GST TCS. `amount` is the combined TCS and always equals
 * the sum of `components` (CGST + SGST/UTGST, or IGST). "pending-review":
 * the order's frozen classification could not decide the tax heads (missing,
 * unapproved or inconsistent GST / delivery evidence) — nothing is deducted
 * and the base is kept for the review. "base-unavailable": the pre-GST base
 * could not be read from the tax snapshot.
 */
type TcsEntry = {
  rate: number;
  basicAmount: number | null;
  amount: number;
  status: "recorded" | "base-unavailable" | "pending-review";
  supplyType?: "intra-state" | "inter-state" | null;
  components?: TcsComponentAmounts | null;
  reason?: TcsReviewReason | "classification-missing" | null;
};
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const TCS_HEADS: TcsHead[] = ["cgst", "sgst", "utgst", "igst"];

/** The order's frozen TCS classification for one seller (validated), or a review reason. */
function classificationFor(order: Doc, vendorId: string) {
  const sellers = (order.taxSnapshot as Doc | undefined)?.sellers as Record<string, Doc> | undefined;
  const c = readTcsClassification(sellers?.[vendorId]?.tcs);
  return c ?? null;
}

/** TCS for a settlement entry; null for an order not stamped with the seller-charges policy. */
function tcsAtSettlement(order: Doc, vendorId: string, commissionableValue: number): TcsEntry | null {
  if (!readSellerChargesPolicy(order)) return null;
  const factor = preGstFactor(order, vendorId);
  const basicAmount = factor === null ? null : r2(Math.max(0, commissionableValue) * factor);
  const c = classificationFor(order, vendorId);
  if (!c || c.status !== "classified") {
    return { rate: TCS_RATE, basicAmount, amount: 0, status: "pending-review", supplyType: null, components: null,
      reason: c ? c.reason : "classification-missing" };
  }
  if (basicAmount === null) return { rate: TCS_RATE, basicAmount: null, amount: 0, status: "base-unavailable", supplyType: c.supplyType, components: null, reason: null };
  const t = tcsComponentsOn(basicAmount, c.components as TcsComponentRates);
  return { rate: TCS_RATE, basicAmount, amount: t.amount, status: "recorded", supplyType: c.supplyType, components: t.components, reason: null };
}

/** Per-head sum over entries. */
function sumComponents(entries: (TcsEntry | null | undefined)[]): TcsComponentAmounts {
  const out: TcsComponentAmounts = {};
  for (const e of entries) {
    for (const h of TCS_HEADS) {
      const v = Number(e?.components?.[h]);
      if (Number.isFinite(v) && v !== 0) out[h] = r2((out[h] ?? 0) + v);
    }
  }
  return out;
}

/**
 * One seller's TCS on an order across its ledger entries, for writing the next
 * reversal / compensation: a reversal gives back TCS on the refunded value's
 * pre-GST part (its own lines' snapshot), capped at what is still recorded; a
 * compensation re-records what the compensated reversal gave back, scaled to
 * the value restored, capped at what was reversed.
 */
function tcsBookFor(state: Pick<RefundState, "order" | "ledger">, vendorId: string) {
  const mine = state.ledger.filter((l) => l.data.vendorId === vendorId);
  const settlement = mine.find((l) => l.data.kind === "commission");
  const settledTcs = settlement?.data.tcs as TcsEntry | null | undefined;
  const recorded = !!settledTcs && settledTcs.status === "recorded" && settledTcs.amount > 0;
  // The settled split. An entry recorded before components existed has none:
  // its whole amount is then one unsplit pool (reversed as a total only).
  const settledParts: TcsComponentAmounts = recorded && settledTcs!.components ? { ...settledTcs!.components } : {};
  const split = Object.keys(settledParts).length > 0;
  const entriesOf = (kind: string) => mine.filter((l) => l.data.kind === kind).map((l) => l.data.tcs as TcsEntry | null | undefined);
  let reversed = entriesOf("reversal").reduce((a, t) => a + (Number(t?.amount) || 0), 0);
  let compensated = entriesOf("reversal-compensation").reduce((a, t) => a + (Number(t?.amount) || 0), 0);
  const reversedParts = sumComponents(entriesOf("reversal"));
  const compensatedParts = sumComponents(entriesOf("reversal-compensation"));
  const byId = new Map(mine.map((l) => [l.id, l.data]));
  const fresh = new Map<string, TcsEntry>();
  const heads = () => TCS_HEADS.filter((h) => settledParts[h] !== undefined);
  return {
    recorded,
    reversedTotal: () => r2(reversed),
    compensatedTotal: () => r2(compensated),
    /**
     * TCS given back on a refund: the refunded lines' pre-GST value from the
     * ORIGINAL snapshot, at the ORIGINAL heads and rates (never the seller's
     * current profile), each head capped at what is still recorded under it.
     */
    reverse(lines: { lineIndex: number; qty: number }[], refundedValue: number): TcsEntry | null {
      if (!recorded) return null;
      const order = state.order as Doc;
      const factor = preGstFactor(order, vendorId, lines) ?? preGstFactor(order, vendorId);
      if (factor === null) return { rate: TCS_RATE, basicAmount: null, amount: 0, status: "base-unavailable", supplyType: settledTcs!.supplyType ?? null, components: null, reason: null };
      const basicAmount = r2(Math.max(0, refundedValue) * factor);
      if (!split) {
        const room = r2(settledTcs!.amount - reversed + compensated);
        const amount = r2(Math.min(r2(basicAmount * TCS_RATE), Math.max(0, room)));
        reversed += amount;
        return { rate: TCS_RATE, basicAmount, amount, status: "recorded", supplyType: null, components: null, reason: null };
      }
      const rates: TcsComponentRates = {};
      for (const h of heads()) rates[h] = h === "igst" ? TCS_IGST_RATE : h === "cgst" ? TCS_CGST_RATE : TCS_SGST_RATE;
      const want = tcsComponentsOn(basicAmount, rates).components;
      const components: TcsComponentAmounts = {};
      let amount = 0;
      for (const h of heads()) {
        const room = r2((settledParts[h] ?? 0) - (reversedParts[h] ?? 0) + (compensatedParts[h] ?? 0));
        const v = r2(Math.min(want[h] ?? 0, Math.max(0, room)));
        components[h] = v;
        reversedParts[h] = r2((reversedParts[h] ?? 0) + v);
        amount += v;
      }
      amount = r2(amount);
      reversed += amount;
      return { rate: TCS_RATE, basicAmount, amount, status: "recorded", supplyType: settledTcs!.supplyType ?? null, components, reason: null };
    },
    compensate(compensatesLedgerId: string, valueRestored: number): TcsEntry | null {
      if (!recorded) return null;
      const target = (fresh.get(compensatesLedgerId) ?? byId.get(compensatesLedgerId)?.tcs) as TcsEntry | null | undefined;
      const refunded = Number(byId.get(compensatesLedgerId)?.refundedValue) || 0;
      const zero: TcsEntry = { rate: TCS_RATE, basicAmount: 0, amount: 0, status: "recorded", supplyType: settledTcs!.supplyType ?? null, components: split ? {} : null, reason: null };
      if (!target || target.status !== "recorded" || !(target.amount > 0) || refunded <= 0) return zero;
      const share = Math.min(1, Math.max(0, valueRestored) / refunded);
      const basicAmount = r2((target.basicAmount ?? 0) * share);
      if (!split || !target.components) {
        const room = r2(reversed - compensated);
        const amount = r2(Math.min(r2(target.amount * share), Math.max(0, room)));
        compensated += amount;
        return { ...zero, basicAmount, amount, components: split ? {} : null };
      }
      const components: TcsComponentAmounts = {};
      let amount = 0;
      for (const h of heads()) {
        const room = r2((reversedParts[h] ?? 0) - (compensatedParts[h] ?? 0));
        const v = r2(Math.min(r2((target.components[h] ?? 0) * share), Math.max(0, room)));
        components[h] = v;
        compensatedParts[h] = r2((compensatedParts[h] ?? 0) + v);
        amount += v;
      }
      amount = r2(amount);
      compensated += amount;
      return { ...zero, basicAmount, amount, components };
    },
  };
}

/** Settlement entries of an order, as the planner reads them. */
function settlementsOf(ledger: RefundState["ledger"]) {
  return ledger.filter((l) => l.data.kind === "commission").map((s) => {
    const refundsAtSettlement = Array.isArray(s.data.refundsAtSettlement)
      ? (s.data.refundsAtSettlement as { key: string; refundedValue?: number; lines?: RefundLine[] }[])
      : (Array.isArray(s.data.returnKeysAtSettlement) ? (s.data.returnKeysAtSettlement as string[]) : []).map((key) => ({ key }));
    return {
      id: s.id,
      vendorId: String(s.data.vendorId || ""),
      record: {
        amount: Number(s.data.amount) || 0,
        rate: Number(s.data.rate) || 0,
        vendorNetSubtotal: Number(s.data.vendorNetSubtotal) || 0,
        valueAtSettlement: Number(s.data.returnDeduction) || 0,
        refundsAtSettlement,
      },
    };
  });
}

/** Pure: what a reverse run would do for this state (used by the transaction and by the cron to find work). */
export function reversalWork(state: Pick<RefundState, "order" | "irDocs" | "legacyDocs" | "ledger" | "cases" | "refundReversals">) {
  const cases = state.cases.map(asCase);
  const { adjustments, restored } = refundAdjustments(state);
  const refunds = classifyCompletedRefunds(state.order, state.irDocs, state.legacyDocs, cases, restored);
  const caseKeys = new Set(cases.map((c) => c.key));
  const plans: { vendorId: string; settlementId: string; original: number; rate: number; planned: PlannedReversal[]; compensations: PlannedCompensation[] }[] = [];
  const toOpen: UnattributedRefund[] = refunds.unattributed.filter((u) => !caseKeys.has(u.key));
  for (const s of settlementsOf(state.ledger)) {
    const reversals: ReversalLedgerEntry[] = state.ledger
      .filter((l) => l.data.kind === "reversal" && l.data.vendorId === s.vendorId)
      .map((l) => ({
        ledgerId: l.id,
        refundKey: String(l.data.refundKey ?? ""),
        amount: Number(l.data.amount) || 0,
        refundedValue: Number(l.data.refundedValue) || 0,
        lines: Array.isArray(l.data.lines) ? (l.data.lines as RefundLine[]) : [],
      }));
    const compensations: CompensationLedgerEntry[] = state.ledger
      .filter((l) => l.data.kind === "reversal-compensation" && l.data.vendorId === s.vendorId)
      .map((l) => ({
        compensatesLedgerId: String(l.data.compensatesLedgerId ?? ""),
        refundKey: String(l.data.refundKey ?? ""),
        amount: Number(l.data.amount) || 0,
        valueRestored: Number(l.data.valueRestored) || 0,
      }));
    // Undo first (corrections / provider reversals), then reverse against the
    // settlement and reversals as they stand after that.
    const comp = planCommissionCompensations({ vendorId: s.vendorId, settlementId: s.id, settlement: s.record, reversals, compensations, adjustments });
    const existing: ExistingReversal[] = comp.existing;
    const { planned, overRefunded } = planCommissionReversals({ order: state.order, vendorId: s.vendorId, settlement: comp.settlement, existing, attributed: refunds.attributed });
    if (planned.length || comp.planned.length) {
      plans.push({ vendorId: s.vendorId, settlementId: s.id, original: s.record.amount, rate: s.record.rate, planned, compensations: comp.planned });
    }
    for (const r of overRefunded) {
      if (caseKeys.has(r.key) || toOpen.some((u) => u.key === r.key)) continue;
      toOpen.push({ key: r.key, source: r.source, sourceId: r.sourceId, reason: "exceeds-quantity-sold", refundAmount: r.refundAmount, candidateVendorIds: [r.vendorId] });
    }
  }
  return { plans, toOpen };
}

/**
 * Every refund path calls this after its own commit (before settlement it is a
 * no-op for commission). It also records the refund in the GST TCS register
 * in the month it happens — best-effort: a failure is logged and the daily
 * sweep records it; it never affects the commission result.
 */
export async function reverseOrderCommission(
  db: Firestore,
  orderId: string,
  ctx: { trigger: ReversalTrigger; actorUid: string | null },
  now: Date = new Date()
): Promise<ReverseResult> {
  const result = await reverseOrderCommissionInTx(db, orderId, ctx, now);
  try {
    await recordTcsRegister(db, orderId, now);
  } catch (error) {
    console.error("tcs register after refund failed:", orderId, error);
  }
  return result;
}

async function reverseOrderCommissionInTx(
  db: Firestore,
  orderId: string,
  ctx: { trigger: ReversalTrigger; actorUid: string | null },
  now: Date
): Promise<ReverseResult> {
  const ledger = db.collection(COMMISSION_LEDGER_COLLECTION);
  return db.runTransaction(async (tx): Promise<ReverseResult> => {
    const state = await readRefundState(tx, db, orderId);
    if (!state.exists) return { reversed: false, entries: [], compensations: [], casesOpened: [], reason: "not-found" };
    // Before settlement a completed refund is simply reflected by settlement.
    if (state.order.commissionStatus !== "settled") return { reversed: false, entries: [], compensations: [], casesOpened: [], reason: "not-settled" };
    if (!state.ledger.some((l) => l.data.kind === "commission")) return { reversed: false, entries: [], compensations: [], casesOpened: [], reason: "settlement-missing" };

    const { plans, toOpen } = reversalWork(state);
    const sellerSnaps = await readSellerRecords(tx, db, orderId, vendorsOf(state.order));
    const at = Timestamp.fromDate(now);

    const written: WrittenReversal[] = [];
    const compensated: WrittenCompensation[] = [];
    for (const p of plans) {
      const tcsBook = tcsBookFor(state, p.vendorId);
      for (const c of p.compensations) {
        const ref = ledger.doc(commissionCompensationId(orderId, p.vendorId, c.refundKey, c.sourceTag));
        tx.create(ref, {
          orderId,
          vendorId: p.vendorId,
          kind: "reversal-compensation",
          compensatesLedgerId: c.compensatesLedgerId,
          target: c.target,
          rate: p.rate,
          amount: c.amount,
          refundKey: c.refundKey,
          valueRestored: c.valueRestored,
          source: c.source,
          sourceTag: c.sourceTag,
          trigger: ctx.trigger,
          actorUid: ctx.actorUid,
          gstOnCommission: commissionGstSplit(c.amount),
          tcs: tcsBook.compensate(c.compensatesLedgerId, c.valueRestored),
          createdAt: at,
        });
        compensated.push({ ...c, vendorId: p.vendorId, ledgerId: ref.id });
      }
      for (const r of p.planned) {
        const ref = ledger.doc(commissionReversalId(orderId, p.vendorId, r.refundKey));
        tx.create(ref, {
          orderId,
          vendorId: p.vendorId,
          kind: "reversal",
          reversesLedgerId: p.settlementId,
          originalAmount: p.original,
          rate: p.rate,
          amount: r.amount,
          refundKey: r.refundKey,
          source: r.source,
          sourceId: r.sourceId,
          attribution: r.origin,
          lines: r.lines,
          productIds: r.lines.map((l) => l.productId),
          refundAmount: r.refundAmount,
          refundedValue: r.refundedValue,
          cumulativeRefundedValue: r.cumulativeRefundedValue,
          targetCommission: r.targetCommission,
          cumulativeReversed: r.cumulativeReversed,
          trigger: ctx.trigger,
          actorUid: ctx.actorUid,
          gstOnCommission: commissionGstSplit(r.amount),
          tcs: tcsBook.reverse(r.lines, r.refundedValue),
          createdAt: at,
        });
        written.push({ ...r, vendorId: p.vendorId, ledgerId: ref.id });
      }
      const snap = sellerSnaps.get(p.vendorId);
      // The seller record held the settlement; if it is gone the ledger still
      // records the reversal for an admin to reconcile. Mirrors are GROSS
      // totals of this seller's entries: net commission = settled − reversed + compensated.
      if (snap?.exists) {
        const mine = state.ledger.filter((l) => l.data.vendorId === p.vendorId);
        const reversedTotal = mine.filter((l) => l.data.kind === "reversal").reduce((a, l) => a + (Number(l.data.amount) || 0), 0)
          + p.planned.reduce((a, r) => a + r.amount, 0);
        const compensatedTotal = mine.filter((l) => l.data.kind === "reversal-compensation").reduce((a, l) => a + (Number(l.data.amount) || 0), 0)
          + p.compensations.reduce((a, c) => a + c.amount, 0);
        tx.update(snap.ref, {
          commissionReversedTotal: reversedTotal,
          commissionReversedAt: at,
          ...(compensatedTotal > 0 ? { commissionCompensatedTotal: compensatedTotal } : {}),
          ...(tcsBook.recorded ? { tcsReversedTotal: tcsBook.reversedTotal(), tcsCompensatedTotal: tcsBook.compensatedTotal() } : {}),
        });
      }
    }
    const casesOpened = writeCases(tx, db, state, toOpen, sellerSnaps,
      { trigger: ctx.trigger, actorUid: ctx.actorUid, phase: "after-settlement" }, at);
    return {
      reversed: written.length > 0,
      entries: written,
      compensations: compensated,
      casesOpened,
      ...(written.length === 0 && compensated.length === 0 && casesOpened.length === 0 ? { reason: "nothing-to-reverse" as const } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// ADMIN RESOLUTION of a reconciliation case.
//   resolve: an explicit allocation — which seller's line(s), how many units,
//            and the seller-net product value refunded — validated against the
//            order; a reversal then follows from it (or settlement uses it).
//   dismiss: the refund changes no seller's commission (e.g. a delivery-only
//            refund); recorded with the admin's reason.
// A decided case is final: a second decision is refused.
// ---------------------------------------------------------------------------

export type ResolveInput =
  | { action: "resolve"; allocations: { vendorId: unknown; lineIndex: unknown; qty: unknown; refundedValue: unknown }[]; note: string }
  | { action: "dismiss"; note: string }
  /**
   * A CONTROLLED CORRECTION of a decided case: a new decision appended (the
   * original and every earlier one are kept), audit-logged; the superseded
   * attribution is compensated and the new one reversed as new entries.
   */
  | { action: "correct"; decision: "resolve" | "dismiss"; allocations?: { vendorId: unknown; lineIndex: unknown; qty: unknown; refundedValue: unknown }[]; note: string };

export type ResolveResult =
  | { ok: true; orderId: string; status: "resolved" | "dismissed"; revision: number; reversal: ReverseResult | null }
  | { ok: false; status: number; error: string };

/** Validates an admin's allocation against the order. Pure. */
export function validateAllocations(
  order: PayableOrder,
  candidateVendorIds: string[],
  raw: { allocations: { vendorId: unknown; lineIndex: unknown; qty: unknown; refundedValue: unknown }[] }
): { ok: true; allocations: ReconciliationAllocation[] } | { ok: false; error: string } {
  if (!Array.isArray(raw.allocations) || raw.allocations.length === 0 || raw.allocations.length > 50) {
    return { ok: false, error: "Give at least one allocation (seller line, quantity and refunded value)." };
  }
  const items = Array.isArray(order.items) ? (order.items as Doc[]) : [];
  const used = new Map<number, number>();
  const out: ReconciliationAllocation[] = [];
  for (const a of raw.allocations) {
    const vendorId = typeof a?.vendorId === "string" ? a.vendorId : "";
    const lineIndex = typeof a?.lineIndex === "number" && Number.isInteger(a.lineIndex) ? a.lineIndex : -1;
    const qty = typeof a?.qty === "number" && Number.isInteger(a.qty) ? a.qty : 0;
    const value = typeof a?.refundedValue === "number" ? a.refundedValue : NaN;
    if (!candidateVendorIds.includes(vendorId)) return { ok: false, error: "An allocation names a seller this refund cannot concern." };
    const line = items[lineIndex];
    if (!line || line.vendorId !== vendorId) return { ok: false, error: "An allocation names a line that is not that seller's." };
    const lineQty = Number(line.qty);
    if (qty < 1 || qty > lineQty || (used.get(lineIndex) || 0) + qty > lineQty) {
      return { ok: false, error: "An allocation's quantity is more than was sold on that line." };
    }
    used.set(lineIndex, (used.get(lineIndex) || 0) + qty);
    const net = sellerNetLineValue(order, vendorId, lineIndex);
    const max = net === null ? 0 : (net * qty) / lineQty;
    if (!Number.isFinite(value) || value < 0 || value > max + 0.005) {
      return { ok: false, error: `An allocation's refunded value must be between 0 and the line's seller value for those units (${Math.round(max * 100) / 100}).` };
    }
    out.push({
      vendorId, lineIndex, qty, refundedValue: Math.round(value * 100) / 100,
      productId: typeof line.productId === "string" && line.productId ? line.productId : String(line.id ?? ""),
    });
  }
  return { ok: true, allocations: out };
}

export async function resolveReconciliationCase(
  db: Firestore,
  caseId: string,
  input: ResolveInput,
  actor: { uid: string; email: string },
  now: Date = new Date()
): Promise<ResolveResult> {
  const caseRef = db.collection(COMMISSION_RECONCILIATION_COLLECTION).doc(caseId);
  const decided = await db.runTransaction(async (tx): Promise<ResolveResult> => {
    const caseSnap = await tx.get(caseRef);
    if (!caseSnap.exists) return { ok: false, status: 404, error: "Reconciliation case not found." };
    const c = caseSnap.data() as Doc;
    const correcting = input.action === "correct";
    if (!correcting && c.status !== "pending") {
      return { ok: false, status: 409, error: `This case was already ${String(c.status)}. Use a correction to change it. Nothing was changed.` };
    }
    if (correcting && c.status === "pending") return { ok: false, status: 409, error: "This case has no decision to correct yet." };
    const orderId = String(c.orderId || "");
    const state = await readRefundState(tx, db, orderId);
    if (!state.exists) return { ok: false, status: 409, error: "The order for this case no longer exists. Nothing was changed." };
    const candidates = Array.isArray(c.candidateVendorIds) ? (c.candidateVendorIds as string[]) : [];
    const decision = input.action === "correct" ? input.decision : input.action;
    let allocations: ReconciliationAllocation[] = [];
    if (decision === "resolve") {
      const v = validateAllocations(state.order, candidates, { allocations: (input as { allocations?: never[] }).allocations || [] });
      if (!v.ok) return { ok: false, status: 400, error: v.error };
      allocations = v.allocations;
    }
    const sellerSnaps = await readSellerRecords(tx, db, orderId, vendorsOf(state.order));
    const at = Timestamp.fromDate(now);
    const status = decision === "resolve" ? "resolved" : "dismissed";
    const prior = Array.isArray(c.corrections) ? (c.corrections as Doc[]) : [];
    const revision = correcting ? prior.length + 1 : 0;
    const record = { decision: status, allocations, note: input.note, actorUid: actor.uid, actorEmail: actor.email, decidedAt: at };
    if (correcting) {
      // Append-only: the original resolution and earlier corrections stay.
      tx.update(caseRef, { status, corrections: [...prior, { revision, ...record }] });
    } else {
      tx.update(caseRef, { status, resolution: record });
    }
    tx.create(db.collection("audit_logs").doc(correcting ? `commissionCase_${caseId}_r${revision}` : `commissionCase_${caseId}`), {
      actorUid: actor.uid, actorEmail: actor.email,
      action: correcting ? `commission_reconciliation_corrected_${status}` : `commission_reconciliation_${status}`, targetId: caseId,
      details: { orderId, refundKey: c.refundKey, revision, allocations, note: input.note,
        ...(correcting ? { supersedes: prior.length > 0 ? `r${prior.length}` : "original" } : {}) },
      createdAt: at,
    });
    const after = state.cases.map((x) => (x.id === caseId ? { ...asCase(x), status: status as ReconciliationCase["status"] } : asCase(x)));
    syncPendingMirrors(tx, after, sellerSnaps);
    for (const v of candidates) {
      notifySeller(tx, db, v, correcting ? "A refund review on your order was corrected" : "A refund review on your order is complete",
        `YOMICO ${correcting ? "corrected its decision on" : "completed its review of"} a refund on order ${orderId}. Your statement shows any commission change; your payout follows the normal schedule.`, at);
    }
    return { ok: true, orderId, status, revision, reversal: null };
  });
  if (!decided.ok) return decided;
  // A settled order gets its reversal / compensation now (its own idempotent
  // transaction; the cron catches it if this call fails). An unsettled order
  // is settled later by the cron, using the decision in force.
  const reversal = await reverseOrderCommission(db, decided.orderId,
    { trigger: decided.revision > 0 ? "reconciliation-corrected" : "reconciliation-resolved", actorUid: actor.uid }, now);
  return { ...decided, reversal };
}

const PAGE_SIZE = 100;

/** Settles every pending Delivered order whose sale has become successful. Safe to repeat. */
export async function settleDueCommissions(
  db: Firestore,
  now: Date = new Date(),
  opts: { maxOrders?: number; timeBudgetMs?: number } = {}
) {
  const maxOrders = opts.maxOrders ?? 1000;
  const budget = opts.timeBudgetMs ?? 240_000;
  const startedAt = Date.now();
  let examined = 0;
  let settled = 0;
  let amount = 0;
  let failed = 0;
  const skipped: Record<string, number> = {};
  let cursor: string | null = null;
  let exhausted = false;
  while (examined < maxOrders && Date.now() - startedAt < budget) {
    let q = db.collection("orders")
      .where("commissionStatus", "==", "pending")
      .where("status", "==", "Delivered")
      .orderBy(FieldPath.documentId())
      .limit(PAGE_SIZE);
    if (cursor) q = q.startAfter(cursor);
    const page = await q.get();
    if (page.empty) { exhausted = true; break; }
    for (const doc of page.docs) {
      examined++;
      try {
        const r = await settleOrderCommission(db, doc.id, now);
        if (r.settled) {
          settled++;
          amount += r.entries.reduce((s, e) => s + e.amount, 0);
        } else {
          skipped[r.reason] = (skipped[r.reason] || 0) + 1;
        }
      } catch (error) {
        failed++;
        console.error("commission settlement: order failed:", doc.id, error);
      }
    }
    cursor = page.docs[page.docs.length - 1].id;
    if (page.size < PAGE_SIZE) { exhausted = true; break; }
  }
  return { examined, settled, amount, failed, skipped, exhausted, durationMs: Date.now() - startedAt };
}

/**
 * Safety net (run by the settlement cron): finds every settled order whose
 * completed refunds still need a reversal entry or a reconciliation case —
 * e.g. a refund route's post-commit call failed, or an admin resolved a case
 * and the follow-up failed — and runs reverseOrderCommission for it.
 *
 * Cheap reads narrow the work (completed refunds and cases -> their settled
 * orders -> the pure reversalWork check); only orders with work count
 * against `maxOrders`, so reconciled history never crowds out a new miss.
 * Every write happens in reverseOrderCommission's own transaction, which
 * re-checks everything.
 */
export async function reconcileCommissionReversals(db: Firestore, now: Date = new Date(), opts: { maxOrders?: number } = {}) {
  const maxOrders = opts.maxOrders ?? 500;
  const [irSnap, legacySnap, caseSnap, rrSnap] = await Promise.all([
    db.collection("itemRequests").where("type", "==", "return").where("status", "==", "REFUNDED").get(),
    db.collection("returns").where("status", "==", "Refunded").get(),
    db.collection(COMMISSION_RECONCILIATION_COLLECTION).get(),
    db.collection(REFUND_REVERSAL_COLLECTION).get(),
  ]);
  const group = <T>(docs: FirebaseFirestore.QueryDocumentSnapshot[], map: (d: FirebaseFirestore.QueryDocumentSnapshot) => T) => {
    const m = new Map<string, T[]>();
    for (const d of docs) {
      const oid = typeof d.get("orderId") === "string" ? (d.get("orderId") as string) : "";
      if (oid) m.set(oid, [...(m.get(oid) || []), map(d)]);
    }
    return m;
  };
  const irs = group(irSnap.docs, (d) => ({ id: d.id, data: d.data() as PayableItemRequest }));
  const legacy = group(legacySnap.docs, (d) => ({ id: d.id, data: d.data() as PayableLegacyReturn }));
  const cases = group(caseSnap.docs, (d) => ({ id: d.id, data: d.data() as Doc }));
  const reversalsOfRefunds = group(rrSnap.docs, (d) => ({ id: d.id, data: d.data() as Doc }));
  const orderIds = [...new Set([...irs.keys(), ...legacy.keys(), ...cases.keys(), ...reversalsOfRefunds.keys()])].sort();

  let candidates = 0;
  let examined = 0;
  let reversedOrders = 0;
  let reversedAmount = 0;
  let casesOpened = 0;
  let failed = 0;
  let capped = false;
  for (let i = 0; i < orderIds.length; i += 100) {
    const chunk = orderIds.slice(i, i + 100);
    const snaps = await db.getAll(...chunk.map((id) => db.collection("orders").doc(id)));
    for (const snap of snaps) {
      if (!snap.exists || snap.get("commissionStatus") !== "settled") continue;
      const ledgerSnap = await db.collection(COMMISSION_LEDGER_COLLECTION).where("orderId", "==", snap.id).get();
      const work = reversalWork({
        order: { id: snap.id, ...snap.data() } as Doc & PayableOrder,
        irDocs: irs.get(snap.id) || [],
        legacyDocs: legacy.get(snap.id) || [],
        ledger: ledgerSnap.docs.map((d) => ({ id: d.id, data: d.data() })),
        cases: cases.get(snap.id) || [],
        refundReversals: reversalsOfRefunds.get(snap.id) || [],
      });
      if (work.plans.length === 0 && work.toOpen.length === 0) continue;
      candidates++;
      if (examined >= maxOrders) { capped = true; continue; }
      examined++;
      try {
        const r = await reverseOrderCommission(db, snap.id, { trigger: "cron-reconcile", actorUid: null }, now);
        if (r.reversed) reversedOrders++;
        reversedAmount += r.entries.reduce((sum, e) => sum + e.amount, 0);
        casesOpened += r.casesOpened.length;
      } catch (error) {
        failed++;
        console.error("commission reversal reconcile: order failed:", snap.id, error);
      }
    }
  }
  return { candidates, examined, reversedOrders, reversedAmount, casesOpened, failed, capped };
}

// ---------------------------------------------------------------------------
// PAYMENT-PROVIDER REVERSAL OF A COMPLETED REFUND
//
// Recorded by an admin from the provider's evidence (its reference is
// required) — a provider event, NOT a status edit: nothing here is triggered
// by an order or refund status changing. The money actually recovered, less
// the applicable recoveries (delivery, return-to-origin, other authorised
// charges), gives the SELLER VALUE RESTORED, split over the sellers the
// refund was attributed to in proportion to their refunded value. The
// original refund, its reversal entry and every other record stay unchanged;
// the commission that value carries is re-charged by a NEW compensation entry
// (reverseOrderCommission) — or, on an order not yet settled, settlement
// simply counts the refund at its reduced value. Idempotent per provider
// reference: recording the same reversal twice is refused.
// ---------------------------------------------------------------------------

export type ProviderRefundReversalInput = {
  orderId: string;
  /** The completed refund: "ir_<itemRequestId>" or "ret_<returnId>". */
  refundKey: string;
  /** The payment provider's own reference for the reversal (required evidence). */
  providerReference: string;
  /** Rupees actually recovered from the customer by the provider. */
  recoveredAmount: number;
  deductions: { delivery: number; rto: number; other: number };
  note: string;
};

export type ProviderRefundReversalResult =
  | { ok: true; id: string; sellerValueRestored: number; restoredBy: { vendorId: string; key: string; value: number }[]; reversal: ReverseResult | null }
  | { ok: false; status: number; error: string; code?: string };

/**
 * How a completed refund reached the customer. Today EVERY item-return and
 * legacy-return refund is credited as YOMICO reward points
 * (app/api/item-request/transition, app/api/admin/returns/[id]/status): no
 * payment provider is involved, so there is no provider event that could
 * reverse it. Only a refund whose record explicitly says it was paid through
 * the provider (refund.method / refundMethod === "razorpay") can be reversed
 * by the provider. Nothing writes that marker yet.
 */
export function refundPaidViaProvider(state: Pick<RefundState, "irDocs" | "legacyDocs">, refundKey: string): boolean {
  if (refundKey.startsWith("ir_")) {
    const d = state.irDocs.find((x) => `ir_${x.id}` === refundKey)?.data as { refund?: { method?: unknown } } | undefined;
    return d?.refund?.method === "razorpay";
  }
  if (refundKey.startsWith("ret_")) {
    const d = state.legacyDocs.find((x) => `ret_${x.id}` === refundKey)?.data as { refundMethod?: unknown } | undefined;
    return d?.refundMethod === "razorpay";
  }
  return false;
}

export async function recordProviderRefundReversal(
  db: Firestore,
  input: ProviderRefundReversalInput,
  actor: { uid: string; email: string },
  now: Date = new Date()
): Promise<ProviderRefundReversalResult> {
  const money = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (!money(input.recoveredAmount) || input.recoveredAmount <= 0) return { ok: false, status: 400, error: "Enter the amount actually recovered." };
  if (![input.deductions?.delivery, input.deductions?.rto, input.deductions?.other].every(money)) {
    return { ok: false, status: 400, error: "Deductions must be zero or more." };
  }
  const ref = input.providerReference.trim();
  if (!/^[A-Za-z0-9_\-:.]{4,100}$/.test(ref)) return { ok: false, status: 400, error: "Enter the payment provider's reversal reference." };
  const id = `${input.orderId}_${input.refundKey}_${ref}`.replace(/[^A-Za-z0-9_~-]/g, "-");
  const docRef = db.collection(REFUND_REVERSAL_COLLECTION).doc(id);

  const recorded = await db.runTransaction(async (tx): Promise<ProviderRefundReversalResult> => {
    const [existing, state] = await Promise.all([tx.get(docRef), readRefundState(tx, db, input.orderId)]);
    if (existing.exists) return { ok: false, status: 409, error: "This provider reversal is already recorded. Nothing was changed." };
    if (!state.exists) return { ok: false, status: 404, error: "Order not found." };
    if (!refundPaidViaProvider(state, input.refundKey)) {
      return { ok: false, status: 409, code: "REFUND_NOT_PROVIDER_PAID", error:
        "This refund was credited to the customer as YOMICO reward points, not paid through the payment provider, so no provider reversal applies. Nothing was changed." };
    }
    const cases = state.cases.map(asCase);
    const { restored } = refundAdjustments(state);
    const refunds = classifyCompletedRefunds(state.order, state.irDocs, state.legacyDocs, cases, restored);
    const mine = refunds.attributed.filter((a) => a.key === input.refundKey || a.key.startsWith(`${input.refundKey}~r`));
    if (mine.length === 0) {
      const pending = refunds.unattributed.some((u) => u.key === input.refundKey);
      return { ok: false, status: 409, error: pending
        ? "This refund is awaiting commission reconciliation. Decide its case first."
        : "No completed, attributed refund with this reference on the order (or its value is already fully restored)." };
    }
    const refundAmount = mine[0].refundAmount;
    if (input.recoveredAmount > refundAmount + 0.005) return { ok: false, status: 400, error: `Recovered amount is more than the refund (₹${refundAmount}).` };
    // Across ALL recorded reversals of this refund (different provider
    // references), never more than the refund itself — a second record of the
    // same real reversal cannot restore anything twice.
    const recoveredBefore = (state.refundReversals || [])
      .filter((r) => r.data.refundKey === input.refundKey)
      .reduce((sum, r) => sum + (Number(r.data.recoveredAmount) || 0), 0);
    if (recoveredBefore + input.recoveredAmount > refundAmount + 0.005) {
      return { ok: false, status: 409, error: `Reversals already recorded for this refund total ₹${recoveredBefore}; together with this one they would exceed the refund (₹${refundAmount}). Nothing was changed.` };
    }
    const netRecovered = Math.max(0, input.recoveredAmount - input.deductions.delivery - input.deductions.rto - input.deductions.other);
    // Seller value per rupee refunded, from the refund's ORIGINAL attribution.
    const original = classifyCompletedRefunds(state.order, state.irDocs, state.legacyDocs, cases).attributed
      .filter((a) => a.key === input.refundKey || a.key.startsWith(`${input.refundKey}~r`))
      .reduce((s, a) => s + a.refundedValue, 0);
    const remaining = mine.reduce((s, a) => s + a.refundedValue, 0);
    const ratio = refundAmount > 0 ? original / refundAmount : 0;
    const sellerValueRestored = Math.min(remaining, Math.round(netRecovered * ratio * 100) / 100);
    const restoredBy = mine.map((a) => ({
      vendorId: a.vendorId, key: a.key,
      value: remaining > 0 ? Math.round(((sellerValueRestored * a.refundedValue) / remaining) * 100) / 100 : 0,
    })).filter((r) => r.value > 0);
    const at = Timestamp.fromDate(now);
    tx.create(docRef, {
      orderId: input.orderId, refundKey: input.refundKey, kind: "provider-refund-reversal", providerReference: ref,
      recoveredAmount: input.recoveredAmount, deductions: input.deductions, netRecovered, refundAmount,
      sellerValueRestored, restoredBy, note: input.note, recordedBy: actor.uid, recordedByEmail: actor.email, createdAt: at,
    });
    // Restore the seller's EARNINGS (lib/vendorPayable adds this back to the
    // order's kept merchandise, never above what the refund deducted). An
    // increment on the seller's own record: the original refund, its
    // deduction and its commission reversal are never edited.
    const perVendor = new Map<string, number>();
    for (const r of restoredBy) perVendor.set(r.vendorId, (perVendor.get(r.vendorId) || 0) + r.value);
    for (const [vendorId, value] of perVendor) {
      tx.set(db.collection("sellerOrders").doc(`${input.orderId}_${vendorId}`),
        { refundRestoredValue: FieldValue.increment(Math.round(value * 100) / 100), updatedAt: at }, { merge: true });
    }
    tx.create(db.collection("audit_logs").doc(`refundReversal_${id}`), {
      actorUid: actor.uid, actorEmail: actor.email, action: "provider_refund_reversal_recorded", targetId: id,
      details: { orderId: input.orderId, refundKey: input.refundKey, providerReference: ref, recoveredAmount: input.recoveredAmount,
        deductions: input.deductions, netRecovered, sellerValueRestored, restoredBy, note: input.note },
      createdAt: at,
    });
    return { ok: true, id, sellerValueRestored, restoredBy, reversal: null };
  });
  if (!recorded.ok) return recorded;
  const reversal = await reverseOrderCommission(db, input.orderId, { trigger: "provider-refund-reversed", actorUid: actor.uid }, now);
  return { ...recorded, reversal };
}

// ---------------------------------------------------------------------------
// GST TCS COLLECTION REGISTER (lib/tax/tcsRegister) — TCS ACCOUNTED in the
// month YOMICO collected the customer's payment, independent of payout
// eligibility, the return window and commission settlement. Accounting only:
// nothing here is read by the payout maths, so it never deducts from a seller
// (the seller deduction stays the settlement's tcsSettlement — unchanged).
//
// One transaction per order; deterministic ids (tx.create), so retries,
// concurrent calls and the daily sweep never record anything twice. Entries are
// append-only: a later change (a refund, a reversed refund, a cancellation) is
// a NEW entry in the month it is recorded; nothing already recorded is edited.
// Classification, rates and heads come ONLY from the frozen order snapshot.
// ---------------------------------------------------------------------------

export type TcsRegisterResult = {
  recorded: number;
  reason?: "not-found" | "not-stamped" | "not-collected" | "not-confirmed" | "nothing-new";
  collection?: TcsCollectionEvent;
  /** Completed refunds not yet attributed to a seller: recorded once an admin resolves them. */
  unattributedRefunds?: number;
};

/** The register records a LIABILITY: never the ledger's "recorded" (= withheld from the seller). */
const liabilityStatus = (s: TcsEntry["status"]) => (s === "recorded" ? "liability-accrued" : s);

const regKey = (key: string) => crypto.createHash("sha256").update(key).digest("hex").slice(0, 16);

export async function recordTcsRegister(db: Firestore, orderId: string, now: Date = new Date()): Promise<TcsRegisterResult> {
  const reg = db.collection(TCS_REGISTER_COLLECTION);
  return db.runTransaction(async (tx): Promise<TcsRegisterResult> => {
    const [state, regSnap] = await Promise.all([
      readRefundState(tx, db, orderId),
      tx.get(reg.where("orderId", "==", orderId)),
    ]);
    if (!state.exists) return { recorded: 0, reason: "not-found" };
    const order = state.order as Doc & PayableOrder;
    // Historical orders (no seller-charges stamp) carry no TCS — as settlement.
    if (!readSellerChargesPolicy(order)) return { recorded: 0, reason: "not-stamped" };
    const collection = tcsCollectionEvent(order);
    if (!collection.collected) return { recorded: 0, reason: "not-collected", collection };
    // The supply's tax facts exist only once the order is confirmed (snapshot).
    if (!order.taxSnapshot) return { recorded: 0, reason: "not-confirmed", collection };

    const existing = regSnap.docs.map((d) => ({ id: d.id, data: d.data() as Doc }));
    const ids = new Set(existing.map((e) => e.id));
    const refunds = classifyCompletedRefunds(order, state.irDocs, state.legacyDocs, state.cases.map(asCase), refundAdjustments(state).restored);
    const at = Timestamp.fromDate(now);
    const nowPeriod = istPeriod(now);
    const cancelled = order.status === "Cancelled";
    const sellers = (order.taxSnapshot as Doc | undefined)?.sellers as Record<string, Doc> | undefined;
    let recorded = 0;

    for (const vendorId of vendorsOf(order)) {
      const share = computeVendorShare(order as never, vendorId);
      if (!share) continue;
      const mine = existing.filter((e) => e.data.vendorId === vendorId);
      const snap = sellers?.[vendorId] ?? {};
      const cls = classificationFor(order, vendorId);
      const common = {
        orderId, vendorId,
        sellerGstin: typeof snap.gstin === "string" ? snap.gstin : "",
        sellerStateCode: cls?.sellerStateCode ?? null,
        deliveryStateCode: cls?.deliveryStateCode ?? null,
        paymentMethod: collection.method,
        rate: TCS_RATE,
        recordedAt: at,
      };

      // 1. COLLECTION — dated by the payment event, whatever the date of recording.
      const collectionId = `${orderId}__${vendorId}__collection`;
      let coll = mine.find((e) => e.id === collectionId)?.data as (Doc & TcsEntry) | undefined;
      if (!coll) {
        const t = tcsAtSettlement(order, vendorId, share.vendorEarning)!;
        const period = istPeriod(collection.collectedAt);
        coll = {
          ...common, ...t, status: liabilityStatus(t.status), basis: "liability", kind: "collection", period,
          collectedAt: Timestamp.fromDate(collection.collectedAt), collectionEvidence: collection.evidence,
          // Recorded after that month's GSTR-8 was due: an amendment for the practitioner.
          recordedAfterDueDate: istPeriod(now) > period && now.toISOString().slice(0, 10) > tcsDepositDueDate(period),
        } as Doc & TcsEntry;
        tx.create(reg.doc(collectionId), coll);
        ids.add(collectionId);
        recorded++;
      }
      const collRecorded = (coll.status as string) === "liability-accrued" && !!coll.components;
      const heads = collRecorded ? TCS_HEADS.filter((h) => typeof coll!.components?.[h] === "number") : [];
      const rateOf = (h: TcsHead) => (h === "igst" ? TCS_IGST_RATE : h === "cgst" ? TCS_CGST_RATE : TCS_SGST_RATE);

      // Net returned so far, per head and per refund key.
      const netHeads: TcsComponentAmounts = {};
      const byKey = new Map<string, { value: number; heads: TcsComponentAmounts; count: number }>();
      for (const e of mine) {
        if (e.data.kind !== "return" && e.data.kind !== "return-reversal") continue;
        const sign = e.data.kind === "return" ? 1 : -1;
        const k = String(e.data.refundKey ?? "");
        const cur = byKey.get(k) ?? { value: 0, heads: {}, count: 0 };
        cur.value = r2(cur.value + sign * (Number(e.data.refundedValue) || 0));
        cur.count++;
        for (const h of TCS_HEADS) {
          const v = (e.data.components as TcsComponentAmounts | null | undefined)?.[h];
          if (typeof v === "number") {
            cur.heads[h] = r2((cur.heads[h] ?? 0) + sign * v);
            netHeads[h] = r2((netHeads[h] ?? 0) + sign * v);
          }
        }
        byKey.set(k, cur);
      }

      // 2. RETURNS — what SHOULD be returned now, per refund key.
      const want = new Map<string, { value: number; lines: RefundLine[] | null }>();
      for (const r of refunds.attributed.filter((a) => a.vendorId === vendorId)) {
        want.set(r.key, { value: r2(r.refundedValue), lines: r.lines });
      }
      if (cancelled) {
        // A cancelled order made no supply: everything not already returned goes back.
        const others = [...want.values()].reduce((s, w) => s + w.value, 0);
        want.set("order-cancelled", { value: r2(Math.max(0, share.vendorEarning - others)), lines: null });
      }
      for (const k of byKey.keys()) if (!want.has(k)) want.set(k, { value: 0, lines: null });

      for (const [key, w] of want) {
        const done = byKey.get(key) ?? { value: 0, heads: {}, count: 0 };
        const delta = r2(w.value - done.value);
        if (Math.abs(delta) < 0.005) continue;
        const kind = delta > 0 ? "return" : "return-reversal";
        const value = Math.abs(delta);
        const factor = (w.lines && w.lines.length ? preGstFactor(order as Doc, vendorId, w.lines) : null) ?? preGstFactor(order as Doc, vendorId);
        const basicAmount = factor === null ? null : r2(value * factor);
        let entry: TcsEntry;
        if (!collRecorded) {
          entry = { rate: TCS_RATE, basicAmount, amount: 0, status: coll.status === "base-unavailable" ? "base-unavailable" : "pending-review",
            supplyType: (coll.supplyType as TcsEntry["supplyType"]) ?? null, components: null, reason: (coll.reason as TcsEntry["reason"]) ?? null };
        } else if (basicAmount === null) {
          entry = { rate: TCS_RATE, basicAmount: null, amount: 0, status: "base-unavailable", supplyType: coll.supplyType ?? null, components: null, reason: null };
        } else {
          const components: TcsComponentAmounts = {};
          for (const h of heads) {
            const target = r2(basicAmount * rateOf(h));
            // A return never gives back more than is still recorded under the
            // head; a reversal never restores more than this refund returned.
            const room = kind === "return"
              ? r2((coll.components![h] ?? 0) - (netHeads[h] ?? 0))
              : r2(done.heads[h] ?? 0);
            components[h] = r2(Math.min(target, Math.max(0, room)));
            netHeads[h] = r2((netHeads[h] ?? 0) + (kind === "return" ? 1 : -1) * components[h]!);
          }
          entry = { rate: TCS_RATE, basicAmount, amount: r2(heads.reduce((s, h) => s + (components[h] ?? 0), 0)),
            status: "recorded", supplyType: coll.supplyType ?? null, components, reason: null };
        }
        const id = `${orderId}__${vendorId}__${regKey(key)}__${done.count}`;
        if (ids.has(id)) continue;
        tx.create(reg.doc(id), {
          ...common, ...entry, status: liabilityStatus(entry.status), basis: "liability", kind, period: nowPeriod, refundKey: key, refundedValue: value,
          lines: w.lines ?? null, collectionId,
        });
        ids.add(id);
        recorded++;
      }
    }
    return { recorded, ...(recorded === 0 ? { reason: "nothing-new" as const } : {}), collection,
      ...(refunds.unattributed.length ? { unattributedRefunds: refunds.unattributed.length } : {}) };
  });
}

/**
 * Daily safety net (the settle-commission cron): records every paid order whose
 * register is incomplete — a Pay-on-Delivery payment verified by an admin, a
 * confirmation whose post-commit call failed, a cancellation. Refunds are
 * recorded as they happen (reverseOrderCommission). Idempotent.
 */
export async function sweepTcsRegister(db: Firestore, now: Date = new Date(), opts: { maxOrders?: number; timeBudgetMs?: number } = {}) {
  const maxOrders = opts.maxOrders ?? 2000;
  const budget = opts.timeBudgetMs ?? 120_000;
  const startedAt = Date.now();
  let examined = 0, recorded = 0, failed = 0, cursor: string | null = null;
  while (examined < maxOrders && Date.now() - startedAt < budget) {
    let q = db.collection("orders").where("paymentStatus", "==", "Paid").orderBy(FieldPath.documentId()).limit(PAGE_SIZE);
    if (cursor) q = q.startAfter(cursor);
    const page = await q.get();
    if (page.empty) break;
    for (const doc of page.docs) {
      examined++;
      const o = doc.data();
      if (!o.taxSnapshot || !readSellerChargesPolicy(o)) continue;
      // Settled orders get their refunds through reverseOrderCommission; only
      // an incomplete register needs the full transaction.
      if (o.commissionStatus === "settled" && o.status !== "Cancelled") {
        const have = await db.collection(TCS_REGISTER_COLLECTION).where("orderId", "==", doc.id).where("kind", "==", "collection").get();
        if (have.size >= vendorsOf(o as PayableOrder).length) continue;
      }
      try {
        recorded += (await recordTcsRegister(db, doc.id, now)).recorded;
      } catch (error) {
        failed++;
        console.error("tcs register: order failed:", doc.id, error);
      }
    }
    cursor = page.docs[page.docs.length - 1].id;
    if (page.size < PAGE_SIZE) break;
  }
  return { examined, recorded, failed };
}

/**
 * One seller's TCS: register LIABILITY against TCS WITHHELD from them, per
 * order (lib/tax/tcsRegister reconcileSellerTcs). Server-side, read-only.
 */
export async function loadSellerTcsReconciliation(db: Firestore, vendorId: string) {
  const [regSnap, soSnap] = await Promise.all([
    db.collection(TCS_REGISTER_COLLECTION).where("vendorId", "==", vendorId).get(),
    db.collection("sellerOrders").where("vendorId", "==", vendorId).get(),
  ]);
  return reconcileSellerTcs(
    regSnap.docs.map((d) => d.data() as TcsRegisterEntry),
    soSnap.docs.map((d) => d.data() as never)
  );
}
