/*
 * Pure unit tests (no emulator) — product-level seller payout eligibility
 * (lib/payoutEligibility), its integration in the ONE payable calculation
 * (lib/vendorPayable: holds, eligible earnings, never-negative payable,
 * internal recovery), and commission COMPENSATION planning
 * (lib/commissionSettlement planCommissionCompensations).
 *
 * Run:  npm test -- payout-eligibility-helper
 */
const pe = await import("../../../lib/payoutEligibility.ts");
const vp = await import("../../../lib/vendorPayable.ts");
const cs = await import("../../../lib/commissionSettlement.ts");
const { itemKeyForOrderIndex } = await import("../../../lib/itemRequests.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = JSON.stringify;
const D = (s: string) => new Date(s);
const DAY = 86_400_000;

// ---------------- hold length ----------------
check("E1 hold = the LATER of 7 days and the line's own return window: default 7; a 15-day window holds 15; a 3-day window still holds 7",
  pe.lineHoldDays({}) === 7 && pe.lineHoldDays({ returnDays: 15 }) === 15 && pe.lineHoldDays({ returnDays: 3 }) === 7);

// ---------------- payout dates ----------------
const ist = (s: string) => D(`${s}+05:30`);
check("E2 payout dates are the 10th, 20th and 30th in IST; February uses its last day (28th, 29th in a leap year); the 31st and other days are not",
  [ist("2026-12-10T00:00:00"), ist("2026-12-20T23:59:59"), ist("2026-12-30T12:00:00"), ist("2027-02-28T09:00:00"), ist("2028-02-29T09:00:00")].every(pe.isScheduledPayoutDay) &&
    ![ist("2026-12-09T23:59:59"), ist("2026-12-31T10:00:00"), ist("2027-02-27T10:00:00"), ist("2028-02-28T10:00:00"), ist("2026-12-08T10:00:00")].some(pe.isScheduledPayoutDay));
check("E3 the payout day is the IST calendar day: 18:30 UTC on the 9th is already the 10th in India; 18:29 UTC is not",
  pe.isScheduledPayoutDay(D("2026-12-09T18:30:00Z")) && !pe.isScheduledPayoutDay(D("2026-12-09T18:29:59Z")));
check("E4 next payout date: 8 Dec -> 10 Dec; 21 Dec -> 30 Dec; 31 Dec -> 10 Jan; 21 Feb 2027 -> 28 Feb; on a payout day it is that day",
  pe.nextScheduledPayoutDate(ist("2026-12-08T10:00:00")) === "2026-12-10" && pe.nextScheduledPayoutDate(ist("2026-12-21T10:00:00")) === "2026-12-30" &&
    pe.nextScheduledPayoutDate(ist("2026-12-31T10:00:00")) === "2027-01-10" && pe.nextScheduledPayoutDate(ist("2027-02-21T10:00:00")) === "2027-02-28" &&
    pe.nextScheduledPayoutDate(ist("2026-12-20T23:00:00")) === "2026-12-20");

// ---------------- line classification ----------------
const T0 = D("2026-11-01T10:00:00Z");
const ts = (d: Date) => ({ toDate: () => d });
const order2 = (extra: Record<string, unknown> = {}) => ({
  id: "o1", status: "Delivered", paymentStatus: "Paid", total: 1500, finalTotal: 1500,
  items: [{ id: "pA", vendorId: "v1", price: 1000, qty: 1 }, { id: "pB", vendorId: "v1", price: 500, qty: 1, returnDays: 15 },
    { id: "pC", vendorId: "v2", price: 800, qty: 1 }],
  ...extra,
});
const key = (o: Record<string, unknown>, i: number) => itemKeyForOrderIndex(o as never, i)!.itemKey;
const so = (o: Record<string, unknown>, vendor: string, delivered: Record<number, Date | null>, extra: Record<string, unknown> = {}) => ({
  orderId: "o1", vendorId: vendor,
  itemFulfilment: Object.fromEntries(Object.entries(delivered).map(([i, d]) =>
    [key(o, Number(i)), d ? { status: "Delivered", deliveredAt: ts(d) } : { status: "Shipped" }])),
  ...extra,
});
const classify = (o: Record<string, unknown>, vendor: string, rec: unknown, now: Date, irs: unknown[] = []) =>
  pe.classifyVendorLines({ order: o as never, vendorUid: vendor, sellerOrder: rec as never, itemRequests: irs as never, now });

const O = order2();
const exactEnd = new Date(T0.getTime() + 7 * DAY);
const atEnd = classify(O, "v1", so(O, "v1", { 0: T0, 1: T0 }), exactEnd);
const justAfter = classify(O, "v1", so(O, "v1", { 0: T0, 1: T0 }), new Date(exactEnd.getTime() + 1));
check("E5 BOUNDARY: a line delivered at T is still held AT T+7d (a return may still be requested at that instant) and eligible 1 ms later; its 15-day line is still held",
  J(atEnd.map((l) => l.holds)) === J([["payout-window"], ["payout-window"]]) && J(justAfter.map((l) => l.holds)) === J([[], ["payout-window"]]) &&
    atEnd[0].holdEndsAt === exactEnd.toISOString(), J({ atEnd, justAfter }));
const diff = classify(O, "v1", so(O, "v1", { 0: new Date(T0.getTime() - 20 * DAY), 1: T0 }), new Date(T0.getTime() + 3 * DAY));
check("E6 two products of ONE seller delivered on different dates: each has its own clock (the earlier one is eligible, the later one held)",
  J(diff.map((l) => l.holds)) === J([[], ["payout-window"]]));
const noTime = classify(O, "v1", so(O, "v1", { 0: null, 1: null }), D("2026-12-30T10:00:00Z"));
const future = classify(O, "v1", so(O, "v1", { 0: D("2027-06-01T00:00:00Z"), 1: T0 }), D("2026-12-30T10:00:00Z"));
const fallback = classify(order2({ deliveredAt: ts(T0) }), "v1", so(O, "v1", { 0: null, 1: null }), D("2026-12-30T10:00:00Z"));
const confirmedRec = so(O, "v1", { 0: null, 1: null }, { payoutDeliveryConfirmations: { [key(O, 0)]: { deliveredAt: ts(T0) } } });
const confirmed = classify(O, "v1", confirmedRec, D("2026-12-30T10:00:00Z"));
check("E7 NO trusted delivery time -> held for admin review (never guessed; no updatedAt fallback); a FUTURE time is not trusted; the order's server-stamped deliveredAt or an ADMIN-CONFIRMED time is used when the line has none",
  noTime.every((l) => J(l.holds) === J(["delivery-review"])) && J(future[0].holds) === J(["delivery-review"]) &&
    fallback.every((l) => l.deliverySource === "order" && l.holds.length === 0) &&
    confirmed[0].deliverySource === "admin-confirmed" && confirmed[0].holds.length === 0 && J(confirmed[1].holds) === J(["delivery-review"]),
  J({ noTime: noTime.map((l) => l.holds), future: future[0].holds, fallback: fallback.map((l) => l.deliverySource), confirmed: confirmed.map((l) => [l.deliverySource, l.holds]) }));
const later = D("2026-12-30T10:00:00Z");
const ir = (o: Record<string, unknown>, i: number, type: string, status: string) =>
  ({ orderId: "o1", vendorId: (o.items as { vendorId: string }[])[i].vendorId, itemKey: key(o, i), productId: String((o.items as { id: string }[])[i].id), type, status,
    item: { unitPrice: (o.items as { price: number }[])[i].price, qty: (o.items as { qty: number }[])[i].qty } });
const issues = classify(O, "v1", so(O, "v1", { 0: T0, 1: T0 }), later, [ir(O, 0, "replace", "APPROVED"), ir(O, 1, "return", "REFUND_PENDING")]);
const resolved = classify(O, "v1", so(O, "v1", { 0: T0, 1: T0 }), later,
  [ir(O, 0, "replace", "DELIVERED"), ir(O, 1, "return", "REFUNDED"), ir(O, 0, "replace", "REJECTED")]);
check("E8 an OPEN replacement holds ONLY its line; an open return is flagged (its earning is already deducted — not held twice); delivered replacements, refunded / rejected requests hold nothing",
  J(issues.map((l) => [l.holds, l.openReturn])) === J([[["replacement-open"], false], [[], true]]) &&
    resolved.every((l) => l.holds.length === 0 && !l.openReturn), J({ issues, resolved }));
const held = classify(O, "v1", so(O, "v1", { 0: T0, 1: T0 }, { payoutHolds: { [key(O, 1)]: { reason: "dispute", releasedAt: null } } }), later);
const released = classify(O, "v1", so(O, "v1", { 0: T0, 1: T0 }, { payoutHolds: { [key(O, 1)]: { reason: "dispute", releasedAt: ts(later) } } }), later);
const orphan = classify(O, "v1", so(O, "v1", { 0: T0, 1: T0 }), later, [{ orderId: "o1", vendorId: "v1", itemKey: "nope", type: "replace", status: "REQUESTED" }]);
check("E9 an admin complaint/dispute hold holds only that line until released; an open request naming NO line of this seller holds this seller's lines (unattributed)",
  J(held.map((l) => l.holds)) === J([[], ["admin-hold"]]) && released.every((l) => l.holds.length === 0) &&
    orphan.every((l) => l.holds.includes("issue-unattributed")));

// ---------------- the ONE payable calculation ----------------
const del = (o: Record<string, unknown>, d: Date) => ({ ...o, deliveredAt: ts(d) });
const breakdown = (vendor: string, orders: unknown[], extra: Record<string, unknown> = {}, now = later) =>
  vp.computeVendorPayableBreakdown({ vendorUid: vendor, orders: orders as never, payouts: [], withdrawals: [], now, ...extra } as never);
const recent = del(order2(), new Date(later.getTime() - 2 * DAY));
const v1Recent = breakdown("v1", [recent]);
const v2Recent = breakdown("v2", [recent]);
check("E10 delivered 2 days ago: every line is held in its payout window — payable Rs 0, nothing is lost: v1 earns Rs 1500, all held; v2 Rs 800 held; next payout date reported",
  v1Recent.adjustedEarnings === 1500 && v1Recent.heldPayoutWindow === 1500 && v1Recent.payable === 0 && v2Recent.heldPayoutWindow === 800 &&
    v1Recent.nextPayoutDate === "2026-12-30" && v1Recent.holds.length === 2, J({ v1: [v1Recent.adjustedEarnings, v1Recent.heldTotal, v1Recent.payable], v2: v2Recent.heldTotal }));
const oldOrder = del(order2(), T0);
const v1Issue = breakdown("v1", [oldOrder], { itemRequests: [ir(oldOrder, 0, "replace", "SELLER_PREPARING")] });
const v2Clean = breakdown("v2", [oldOrder], { itemRequests: [ir(oldOrder, 0, "replace", "SELLER_PREPARING")] });
check("E11 multi-seller: v1's product pA has an open replacement -> only pA's Rs 1000 is held (issue); v1's other product (pB, past its 15 days) is payable Rs 500; seller v2 is NOT held at all (Rs 800 payable)",
  v1Issue.heldForIssues === 1000 && v1Issue.payable === 500 && v2Clean.heldTotal === 0 && v2Clean.payable === 800,
  J({ v1: [v1Issue.heldForIssues, v1Issue.payable], v2: [v2Clean.heldTotal, v2Clean.payable] }));
const paidMore = breakdown("v1", [oldOrder], { payouts: [{ vendorId: "v1", amount: 1500 }], itemRequests: [{ ...ir(oldOrder, 0, "return", "REFUNDED") }] });
check("E12 NEVER NEGATIVE: Rs 1500 was paid, then pA (Rs 1000) was refunded -> total earnings Rs 500 < paid: payable Rs 0 (not -1000); the Rs 1000 shortfall is recoveryOutstanding (internal, offset against future earnings); earnings are not below zero, so nothing is carried",
  paidMore.payable === 0 && paidMore.available === 0 && paidMore.recoveryOutstanding === 1000 && paidMore.negativeEarningsCarried === 0 && paidMore.adjustedEarnings === 500,
  J({ payable: paidMore.payable, recovery: paidMore.recoveryOutstanding }));
const heldAfterPay = breakdown("v1", [oldOrder], {
  payouts: [{ vendorId: "v1", amount: 1500 }],
  sellerOrders: [so(oldOrder, "v1", { 0: T0, 1: T0 }, { payoutHolds: { [key(oldOrder, 0)]: { reason: "dispute" } } })],
});
check("E13 a dispute hold placed AFTER the money was paid: payable Rs 0, and it is NOT a recovery (earnings still cover what was paid)",
  heldAfterPay.payable === 0 && heldAfterPay.recoveryOutstanding === 0 && heldAfterPay.heldForIssues === 1000);
const futureEarning = breakdown("v1", [oldOrder, { ...del({ ...order2(), id: "o2" }, T0) }], {
  payouts: [{ vendorId: "v1", amount: 1500 }], itemRequests: [{ ...ir(oldOrder, 0, "return", "REFUNDED") }] });
check("E14 the recovery is absorbed by FUTURE eligible earnings first: a later Rs 1500 order leaves Rs 500 payable (1500 - 1000), recovery 0",
  futureEarning.payable === 500 && futureEarning.recoveryOutstanding === 0, J([futureEarning.payable, futureEarning.recoveryOutstanding]));
const single = del({ id: "o3", status: "Delivered", paymentStatus: "Paid", total: 1000, finalTotal: 1000, items: [{ id: "pS", vendorId: "v1", price: 1000, qty: 1 }] }, T0);
const legacyOpen = breakdown("v1", [single], { legacyReturns: [{ orderId: "o3", status: "Pending", refundAmount: 300 }] });
const recon = breakdown("v1", [single], { sellerOrders: [{ orderId: "o3", vendorId: "v1", commissionReconciliationPending: 1, commissionReconciliationPendingAmount: 250 }] });
check("E15 an OPEN legacy order-level return holds only what it could concern (Rs 300 of Rs 1000); a pending commission reconciliation holds its refund amount (Rs 250); the rest stays payable",
  legacyOpen.heldForIssues === 300 && legacyOpen.payable === 700 && recon.heldForIssues === 250 && recon.payable === 750,
  J({ legacy: [legacyOpen.heldForIssues, legacyOpen.payable], recon: [recon.heldForIssues, recon.payable] }));
check("E16 evaluateWithdrawalRequest refuses anything above the (non-negative) payable",
  !vp.evaluateWithdrawalRequest({ amount: 701, payable: legacyOpen.payable }).ok && vp.evaluateWithdrawalRequest({ amount: 700, payable: legacyOpen.payable }).ok);

const freeOrder = del({ id: "o1", status: "Delivered", paymentStatus: "Paid", total: 999, finalTotal: 999, shippingCharge: 0, deliveryCost: 49, freeDeliveryApplied: true,
  items: [{ id: "pF", vendorId: "v1", price: 999, qty: 1 }] }, T0);
const fullReturn = [{ ...ir(freeOrder, 0, "return", "REFUNDED") }];
const carriedOnly = breakdown("v1", [freeOrder], { itemRequests: fullReturn });
const carriedPaid = breakdown("v1", [freeOrder], { itemRequests: fullReturn, payouts: [{ vendorId: "v1", amount: 950 }] });
check("E16b a FREE-delivery order fully refunded: the seller still bears the Rs 49 delivery share (existing policy) -> earnings -49. With NOTHING paid that is negativeEarningsCarried 49 and recoveryOutstanding 0 (not a payout recovery); after a Rs 950 payout, recoveryOutstanding 950 + carried 49",
  carriedOnly.adjustedEarnings === -49 && carriedOnly.payable === 0 && carriedOnly.recoveryOutstanding === 0 && carriedOnly.negativeEarningsCarried === 49 &&
    carriedPaid.recoveryOutstanding === 950 && carriedPaid.negativeEarningsCarried === 49,
  J({ carriedOnly: [carriedOnly.adjustedEarnings, carriedOnly.recoveryOutstanding, carriedOnly.negativeEarningsCarried], carriedPaid: [carriedPaid.recoveryOutstanding, carriedPaid.negativeEarningsCarried] }));

// ---------------- compensations ----------------
const settle = (amount: number, E: number, extra: Record<string, unknown> = {}) =>
  ({ amount, rate: 0.05, vendorNetSubtotal: E, valueAtSettlement: 0, refundsAtSettlement: [], ...extra });
const rev = (ledgerId: string, refundKey: string, amount: number, refundedValue: number) =>
  ({ ledgerId, refundKey, amount, refundedValue, lines: [{ lineIndex: 0, productId: "pA", qty: 1 }] });
const corr = cs.planCommissionCompensations({ vendorId: "v2", settlementId: "o1_v2", settlement: settle(40, 800), reversals: [rev("o1_v2_rev_ret_L", "ret_L", 40, 800)],
  compensations: [], adjustments: [{ key: "ret_L", vendorId: "v2", restore: "all", source: "reconciliation-corrected", sourceTag: "r1" }] });
check("E17 a CORRECTED reconciliation decision withdraws the superseded attribution: ONE compensation re-charging the full Rs 40 that reversal gave back; the reversal is then counted at Rs 0 and its units freed",
  corr.planned.length === 1 && corr.planned[0].amount === 40 && corr.planned[0].target === "reversal" && corr.planned[0].compensatesLedgerId === "o1_v2_rev_ret_L" &&
    corr.existing[0].amount === 0 && corr.existing[0].refundedValue === 0 && (corr.existing[0].lines || []).length === 0, J(corr));
const again = cs.planCommissionCompensations({ vendorId: "v2", settlementId: "o1_v2", settlement: settle(40, 800), reversals: [rev("o1_v2_rev_ret_L", "ret_L", 40, 800)],
  compensations: [{ compensatesLedgerId: "o1_v2_rev_ret_L", refundKey: "ret_L", amount: 40, valueRestored: 800 }],
  adjustments: [{ key: "ret_L", vendorId: "v2", restore: "all", source: "reconciliation-corrected", sourceTag: "r1" }] });
check("E18 idempotent: once that compensation exists nothing more is planned", again.planned.length === 0);
const partial = cs.planCommissionCompensations({ vendorId: "v2", settlementId: "o1_v2", settlement: settle(40, 800), reversals: [rev("o1_v2_rev_ir_x", "ir_x", 40, 800)],
  compensations: [], adjustments: [{ key: "ir_x", vendorId: "v2", restore: 400, source: "provider-refund-reversed", sourceTag: "rr1" }] });
check("E19 a provider reversal restoring Rs 400 of the Rs 800 seller value: compensation Rs 20 (the commission on the restored value only); Rs 20 stays reversed",
  partial.planned[0]?.amount === 20 && partial.planned[0]?.valueRestored === 400 && partial.existing[0].amount === 20 && partial.existing[0].refundedValue === 400, J(partial));
const atSettle = cs.planCommissionCompensations({ vendorId: "v1", settlementId: "o1_v1",
  settlement: settle(50, 2000, { valueAtSettlement: 1000, refundsAtSettlement: [{ key: "ret_L~r0", refundedValue: 1000, lines: [] }] }), reversals: [], compensations: [],
  adjustments: [{ key: "ret_L~r0", vendorId: "v1", restore: "all", source: "reconciliation-corrected", sourceTag: "r1" }] });
check("E20 a refund reflected AT settlement (commission 5% of Rs 1000 = Rs 50) later withdrawn by a correction: compensation Rs 50 so the seller carries 5% of the full Rs 2000 (Rs 100)",
  atSettle.planned[0]?.amount === 50 && atSettle.planned[0]?.target === "settlement" && atSettle.settlement.amount === 100 && atSettle.settlement.valueAtSettlement === 0, J(atSettle));
const noAdj = cs.planCommissionCompensations({ vendorId: "v2", settlementId: "o1_v2", settlement: settle(40, 800), reversals: [rev("o1_v2_rev_ir_x", "ir_x", 40, 800)], compensations: [], adjustments: [] });
check("E21 NO explicit event (e.g. a refund's status was edited) -> no compensation is planned",
  noAdj.planned.length === 0 && noAdj.existing[0].amount === 40);

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
