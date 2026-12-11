/*
 * Pure unit tests (no emulator) — YOMICO commission policy:
 * lib/commissionPolicy.ts (rate selection, introductory period, amounts) and
 * lib/commissionSettlement.ts (successful-sale eligibility, per-seller
 * entries, whole-Combo return).
 *
 * Run:  npm test -- commission-policy-helper
 */
const cp = await import("../../../lib/commissionPolicy.ts");
const cs = await import("../../../lib/commissionSettlement.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = JSON.stringify;

const SHIPPED = cp.INTRODUCTORY_COMMISSION_PERIOD;
const D = (s: string) => new Date(s);
const DAY = 86_400_000;
const terms = (iso: string, period = SHIPPED) => cp.commissionTermsAt(D(iso), period);

// ---------------- policy: the approved configuration ----------------
const live = cp.introductoryPeriodStatus();
check("1  the SHIPPED period is exactly the approved decision: 2026-12-08 00:00 IST -> 2027-04-01 00:01 IST (12:01 AM), approver and reference recorded verbatim, approval document NOT marked inspected; rates 0% / 5%",
  live.configured && SHIPPED.startsAt === "2026-12-08T00:00:00+05:30" && SHIPPED.endsAt === "2027-04-01T00:01:00+05:30" &&
    SHIPPED.approvedBy === "Managing Director, YOMICO E-COMMERCE PRIVATE LIMITED" && SHIPPED.approvalReference === "Board Resolution 2026/03" &&
    SHIPPED.approvalRecordInspected === false && cp.INTRODUCTORY_COMMISSION_RATE === 0 && cp.STANDARD_COMMISSION_RATE === 0.05 &&
    (live as { startsAt: Date }).startsAt.toISOString() === "2026-12-07T18:30:00.000Z" && (live as { endsAt: Date }).endsAt.toISOString() === "2027-03-31T18:31:00.000Z",
  J(live));

const bounds: [string, number, string, string][] = [
  // [placement instant, rate, basis, IST date]
  ["2026-12-07T18:29:59.999Z", 0, "pre-introductory", "2026-12-07"],   // 7 Dec 23:59:59.999 IST
  ["2026-12-07T18:30:00.000Z", 0, "introductory", "2026-12-08"],       // 8 Dec 00:00 IST — start
  ["2026-12-08T00:00:00.000Z", 0, "introductory", "2026-12-08"],       // UTC midnight 8 Dec = 05:30 IST
  ["2027-03-31T00:00:00.000Z", 0, "introductory", "2027-03-31"],       // UTC midnight 31 Mar
  ["2027-03-31T18:29:59.999Z", 0, "introductory", "2027-03-31"],       // 31 Mar 23:59:59.999 IST — last instant at 0%
  ["2027-03-31T18:30:00.000Z", 0, "introductory", "2027-04-01"],        // 1 Apr 00:00:00 IST — still 0% (5% begins at 12:01 AM)
  ["2027-03-31T18:30:59.999Z", 0, "introductory", "2027-04-01"],        // 1 Apr 00:00:59.999 IST — last instant at 0%
  ["2027-03-31T18:31:00.000Z", 0.05, "standard", "2027-04-01"],        // 1 Apr 00:01:00 IST — first instant at 5% (still 31 Mar in UTC)
  ["2027-04-01T00:00:00.000Z", 0.05, "standard", "2027-04-01"],        // UTC midnight 1 Apr = 05:30 IST
  ["2030-01-01T00:00:00.000Z", 0.05, "standard", "2030-01-01"],
];
const badBounds = bounds.filter(([iso, rate, basis, day]) => { const t = terms(iso); return t.rate !== rate || t.basis !== basis || t.placedOnIst !== day; });
check("2  exact IST boundaries: 7 Dec 23:59:59.999 IST -> 0% pre-introductory; 8 Dec 00:00 IST -> 0% introductory; 1 Apr 00:00:00 and 00:00:59.999 IST -> still 0%; 1 Apr 12:01:00 AM IST (18:31Z on 31 MARCH in UTC) -> 5% standard; UTC midnights fall on the IST date they belong to",
  badBounds.length === 0, J(badBounds.map(([iso]) => [iso, terms(iso)])));

check("3  orders BEFORE the introductory period (any earlier date) are 0% \"pre-introductory\" — the earlier permanent zero-commission policy — never 5%",
  ["2020-01-01T00:00:00Z", "2026-06-01T00:00:00Z", "2026-12-07T12:00:00Z"].every((iso) => terms(iso).rate === 0 && terms(iso).basis === "pre-introductory"));

const P = { startsAt: "2026-12-08T00:00:00+05:30", endsAt: "2027-04-01T00:01:00+05:30", approvedBy: "MD", approvalReference: "BR" };
const broken = [
  { ...P, approvedBy: null }, { ...P, approvalReference: "  " }, { ...P, endsAt: null }, { ...P, startsAt: null },
  { ...P, startsAt: "2027-05-01T00:00:00+05:30" },               // end before start
  { ...P, endsAt: "2027-04-01" },                                // bare date (would be UTC midnight)
  { ...P, endsAt: "2027-04-01T00:00:00" },                       // no offset (would be server-local time)
  { ...P, endsAt: "2027-04-01T00:01:30+05:30" },                 // not on a whole minute
  { ...P, startsAt: "2026-12-08T00:00:00.000Z" },                // start at UTC midnight, not IST midnight
  { ...P, endsAt: "April 2027" },
  {} as never, null as never,
];
check("4  FAIL-CLOSED: missing approver / reference / start / end, end before start, a bare date, a time without an offset, an end not on a whole minute, a start not at IST midnight, free text, an empty or null period -> NOT configured -> every order 0% \"introductory-unconfigured\", never 5%",
  broken.every((b) => !cp.introductoryPeriodStatus(b).configured && terms("2031-01-01T00:00:00Z", b).rate === 0 && terms("2031-01-01T00:00:00Z", b).basis === "introductory-unconfigured"),
  J(broken.map((b) => cp.introductoryPeriodStatus(b))));

const amounts = [[999, 0.05, 50], [1000, 0.05, 50], [1010, 0.05, 51], [19, 0.05, 1], [9, 0.05, 0], [10, 0.05, 1], [999, 0, 0], [0, 0.05, 0], [-5, 0.05, 0], [999, 0.1, 0], [NaN, 0.05, 0]];
const badAmt = amounts.filter(([b, r, want]) => cp.commissionAmount(b, r) !== want);
check("5  amounts: whole rupees, half up (999 x 5% = 49.95 -> 50; 1010 -> 50.5 -> 51; 10 -> 0.5 -> 1; 9 -> 0.45 -> 0); 0% -> 0; zero / negative / NaN base -> 0; a rate the policy can't stamp (10%) -> 0",
  badAmt.length === 0, J(badAmt));

const at = terms("2027-04-01T00:01:00+05:30");
const before = terms("2027-03-31T23:59:59+05:30");
check("5b stamped terms are validated on read: tampered rate (10%), basis/rate mismatch, unknown basis, missing version -> null (never charged); valid stamps (with their placement instant and IST date) read back unchanged",
  cp.readCommissionTerms({ ...at, rate: 0.1 }) === null && cp.readCommissionTerms({ ...at, rate: 0 }) === null &&
    cp.readCommissionTerms({ ...before, rate: 0.05 }) === null && cp.readCommissionTerms({ ...at, basis: "promo" }) === null &&
    cp.readCommissionTerms({ rate: 0, basis: "introductory" }) === null && cp.readCommissionTerms(null) === null &&
    J(cp.readCommissionTerms(at)) === J(at) && J(cp.readCommissionTerms(before)) === J(before) &&
    at.placedAt === "2027-03-31T18:31:00.000Z" && at.placedOnIst === "2027-04-01" && at.policyVersion === cp.COMMISSION_POLICY_VERSION);
const stampOnline = cp.commissionOrderStamp(D("2027-03-31T18:30:59Z"), "online-payment-captured");
const stampCod = cp.commissionOrderStamp(D("2027-03-31T18:31:00Z"), "cod-order-accepted");
check("5c an order's stamp is decided ONCE from the server's ACCEPTANCE instant and records which event it was (online payment captured / COD accepted); an unknown event is dropped on read; the display helper commissionRateNow agrees with the policy at any instant",
  stampOnline.commissionTerms.rate === 0 && stampOnline.commissionTerms.stampEvent === "online-payment-captured" &&
    stampCod.commissionTerms.rate === 0.05 && stampCod.commissionTerms.stampEvent === "cod-order-accepted" && stampCod.commissionStatus === "pending" &&
    cp.readCommissionTerms(stampCod.commissionTerms)?.stampEvent === "cod-order-accepted" &&
    cp.readCommissionTerms({ ...stampCod.commissionTerms, stampEvent: "browser-redirect" })?.stampEvent === undefined &&
    cp.commissionRateNow(D("2027-01-15T12:00:00Z")).rate === 0 && cp.commissionRateNow(D("2027-05-01T12:00:00Z")).rate === 0.05);

// ---------------- eligibility ----------------
const delivered = D("2027-06-01T10:00:00Z");
const base = (extra: Record<string, unknown> = {}) => ({
  id: "o1", status: "Delivered", paymentStatus: "Paid", deliveredAt: delivered, commissionStatus: "pending", commissionTerms: at,
  total: 999, finalTotal: 999, items: [{ id: "c1", vendorId: "v1", price: 999, qty: 1, listingType: "set" }], ...extra,
});
const windowEnd = delivered.getTime() + 7 * DAY;
const e = (o: Record<string, unknown>, now: number, irs: unknown[] = [], legacy: unknown = null) =>
  cs.evaluateCommissionEligibility(o as never, new Date(now), irs as never, legacy as never);
const reasons = {
  inWindow: e(base(), windowEnd - 1000),
  atEnd: e(base(), windowEnd),
  afterEnd: e(base(), windowEnd + 1000),
  notDelivered: e(base({ status: "Shipped" }), windowEnd + DAY),
  cancelled: e(base({ status: "Cancelled" }), windowEnd + DAY),
  unpaid: e(base({ paymentStatus: "Pending" }), windowEnd + DAY),
  review: e(base({ needsReview: true }), windowEnd + DAY),
  noDate: e(base({ deliveredAt: undefined }), windowEnd + DAY),
  settled: e(base({ commissionStatus: "settled" }), windowEnd + DAY),
  historical: e(base({ commissionStatus: undefined, commissionTerms: undefined, commissionRate: 10 }), windowEnd + DAY),
  tampered: e(base({ commissionTerms: { ...at, rate: 0.2 } }), windowEnd + DAY),
  openReturn: e(base(), windowEnd + DAY, [{ orderId: "o1", vendorId: "v1", type: "return", status: "REQUESTED" }]),
  rejectedReturn: e(base(), windowEnd + DAY, [{ orderId: "o1", vendorId: "v1", type: "return", status: "REJECTED" }]),
  replacement: e(base(), windowEnd + DAY, [{ orderId: "o1", vendorId: "v1", type: "replace", status: "REQUESTED" }]),
  legacyPending: e(base(), windowEnd + DAY, [], { status: "Pending" }),
};
const r = (x: { eligible: boolean; reason?: string }) => (x.eligible ? "ELIGIBLE" : x.reason);
check("6  delivered but INSIDE the return window (incl. its last instant) -> no commission yet; only AFTER the window -> eligible",
  r(reasons.inWindow) === "return-window-open" && r(reasons.atEnd) === "return-window-open" && r(reasons.afterEnd) === "ELIGIBLE",
  J({ in: r(reasons.inWindow), at: r(reasons.atEnd), after: r(reasons.afterEnd) }));
check("7  never eligible: not delivered, cancelled, unpaid, needs review, unknown delivery date (fails CLOSED), already settled, historical (unstamped, even with a legacy 10% field), tampered stamp",
  r(reasons.notDelivered) === "not-delivered" && r(reasons.cancelled) === "cancelled" && r(reasons.unpaid) === "payment-not-completed" &&
    r(reasons.review) === "needs-review" && r(reasons.noDate) === "return-window-unknown" && r(reasons.settled) === "already-settled" &&
    r(reasons.historical) === "not-stamped" && r(reasons.tampered) === "not-stamped",
  J(Object.fromEntries(Object.entries(reasons).map(([k, v]) => [k, r(v)]))));
check("8  an open item return or an unresolved legacy return blocks settlement; a rejected return or a replacement does not",
  r(reasons.openReturn) === "return-unresolved" && r(reasons.legacyPending) === "return-unresolved" &&
    r(reasons.rejectedReturn) === "ELIGIBLE" && r(reasons.replacement) === "ELIGIBLE");
const longWindow = e(base({ items: [{ id: "c1", vendorId: "v1", price: 999, qty: 1, returnDays: 30 }] }), windowEnd + DAY);
check("9  the EXISTING per-line return window is used (a line sold with 30 days keeps the sale open past day 7) — no new period invented",
  r(longWindow) === "return-window-open");

// ---------------- refund attribution + settlement entries ----------------
const { itemKeyForOrderIndex, refundableForOrderIndex } = await import("../../../lib/itemRequests.ts");
const srv = await import("../../../lib/commissionSettlementServer.ts");
const terms5 = at;
const entries = (o: Record<string, unknown>, attributed: unknown[] = [], t = terms5) =>
  cs.computeCommissionEntries(o as never, t, attributed as never);
/** An item return on order line `i`, identified exactly as /api/item-request creates it. */
const ir = (o: Record<string, unknown>, i: number, extra: Record<string, unknown> = {}) => {
  const k = itemKeyForOrderIndex(o as never, i)!;
  const line = (o.items as Record<string, unknown>[])[i];
  return { orderId: "o1", vendorId: k.vendorId, productId: k.productId, itemKey: k.itemKey, type: "return", status: "REFUNDED",
    item: { productId: k.productId, unitPrice: line.price, qty: line.qty }, refund: { amount: refundableForOrderIndex(o as never, i), credited: true }, ...extra };
};
const classify = (o: Record<string, unknown>, irs: [string, unknown][] = [], legacy: [string, unknown][] = [], cases: unknown[] = []) =>
  cs.classifyCompletedRefunds(o as never, irs.map(([id, data]) => ({ id, data: data as never })), legacy.map(([id, data]) => ({ id, data: data as never })), cases as never);

const one = entries(base());
check("10 5% on a successful Rs 999 Combo sale = Rs 50 (on the seller's net value Rs 999)",
  J(one) === J([{ vendorId: "v1", vendorNetSubtotal: 999, returnDeduction: 0, commissionableValue: 999, rate: 0.05, amount: 50, refundsAtSettlement: [] }]), J(one));
const comboRefund = classify(base(), [["r1", ir(base(), 0)]]);
const comboReturned = entries(base(), comboRefund.attributed);
check("11 a WHOLE Combo refunded (its one line) -> commissionable value 0, commission 0; the refund is recorded as reflected at settlement",
  comboReturned[0].commissionableValue === 0 && comboReturned[0].amount === 0 && comboReturned[0].refundsAtSettlement[0]?.key === "ir_r1", J(comboReturned));

// Two sellers in one order: v1 sells pA (1000 x1) and pB (500 x2); v2 sells pC (800 x1).
const M = base({ total: 2800, finalTotal: 2800, items: [
  { id: "pA", vendorId: "v1", price: 1000, qty: 1 }, { id: "pB", vendorId: "v1", price: 500, qty: 2 }, { id: "pC", vendorId: "v2", price: 800, qty: 1 }] });
const mEntries = entries(M, classify(M, [["rC", ir(M, 2)]]).attributed);
check("12 two sellers, ONLY v2's product refunded before settlement: v1 charged on its full Rs 2000 (Rs 100); v2's commission Rs 0",
  J(mEntries.map((x) => [x.vendorId, x.commissionableValue, x.amount])) === J([["v1", 2000, 100], ["v2", 0, 0]]), J(mEntries));
const coupon = entries(base({ discount: 100, total: 999, finalTotal: 899 }));
const yomicoCoupon = entries(base({ discount: 100, couponFundedBy: "yomico", total: 999, finalTotal: 899 }));
check("13 the base is the seller's net value: a seller-borne (legacy) coupon reduces it (899 -> 45); a YOMICO-funded coupon does not (999 -> 50)",
  coupon[0].commissionableValue === 899 && coupon[0].amount === 45 && yomicoCoupon[0].commissionableValue === 999 && yomicoCoupon[0].amount === 50,
  J({ coupon: coupon[0], yomicoCoupon: yomicoCoupon[0] }));
const intro = entries(base(), [], before);
check("14 an order stamped INTRODUCTORY keeps 0% forever — the stamp, not today's policy, decides (entry recorded with amount 0)",
  intro.length === 1 && intro[0].rate === 0 && intro[0].amount === 0);
check("15 ids are deterministic: ledger per (order, seller); reversal per (order, seller, refund); case per (order, refund)",
  cs.commissionLedgerId("o1", "v1") === "o1_v1" && cs.commissionReversalId("o1", "v1", "ir_x") === "o1_v1_rev_ir_x" && cs.reconciliationCaseId("o1", "ret_y") === "o1_ret_y");

const cFull = classify(M, [["rB", ir(M, 1)], ["rC", ir(M, 2, { refund: { amount: 400, credited: true } })]]);
check("16 attribution: a full refund of pB (2 units) -> seller v1, product pB, qty 2, value Rs 1000; a HALF refund (Rs 400 of Rs 800) of pC -> seller v2, value Rs 400",
  cFull.unattributed.length === 0 && J(cFull.attributed.map((a) => [a.key, a.vendorId, a.lines, a.refundedValue])) ===
    J([["ir_rB", "v1", [{ lineIndex: 1, productId: "pB", qty: 2 }], 1000], ["ir_rC", "v2", [{ lineIndex: 2, productId: "pC", qty: 1 }], 400]]), J(cFull));
const repl = classify(M, [
  ["x1", ir(M, 0, { type: "replace", status: "DELIVERED" })], ["x2", ir(M, 1, { type: "replace", status: "APPROVED" })],
  ["x3", ir(M, 2, { type: "replace", status: "REFUNDED" })], ["x4", ir(M, 0, { status: "REFUND_PENDING" })]]);
check("17 a REPLACEMENT at any stage (approved, delivered — even a malformed one marked REFUNDED) and a not-yet-completed return are NOT refunds: nothing attributed, nothing to reconcile",
  repl.attributed.length === 0 && repl.unattributed.length === 0, J(repl));
const bad = classify(M, [
  ["n1", ir(M, 0, { itemKey: undefined })], ["n2", ir(M, 0, { vendorId: "v2" })], ["n3", ir(M, 1, { item: { productId: "pB", qty: 3 } })],
  ["n4", ir(M, 2, { productId: "other" })], ["n5", ir(M, 2, { refund: { amount: "x" } })]]);
check("18 unreliable item refunds are NEVER guessed: no line identity, seller mismatch, more units than sold, product mismatch, invalid amount -> unattributed (for reconciliation)",
  bad.attributed.length === 0 && J(bad.unattributed.map((u) => [u.key, u.reason, u.candidateVendorIds])) === J([
    ["ir_n1", "line-not-identified", ["v1"]], ["ir_n2", "seller-mismatch", ["v2"]], ["ir_n3", "quantity-invalid", ["v1"]],
    ["ir_n4", "product-mismatch", ["v2"]], ["ir_n5", "refund-amount-invalid", ["v2"]]]), J(bad.unattributed));
const S = base({ total: 2000, finalTotal: 2000, items: [{ id: "pA", vendorId: "v1", price: 1000, qty: 1 }, { id: "pB", vendorId: "v1", price: 500, qty: 2 }] });
const legacyMulti = classify(M, [], [["L1", { orderId: "o1", status: "Refunded", refundAmount: 800 }]]);
const legacyFull = classify(S, [], [["L2", { orderId: "o1", status: "Refunded", refundAmount: 2000 }]]);
const legacyPartial = classify(S, [], [["L3", { orderId: "o1", status: "Refunded", refundAmount: 500 }]]);
check("19 LEGACY order-level refunds: multi-seller -> unattributed (candidates v1, v2); single seller, whole order refunded -> attributed to that seller, every line, full value Rs 2000; single seller PARTIAL -> unattributed (product unknown)",
  legacyMulti.unattributed[0]?.reason === "legacy-multi-seller" && J(legacyMulti.unattributed[0]?.candidateVendorIds) === J(["v1", "v2"]) &&
    legacyFull.attributed[0]?.vendorId === "v1" && legacyFull.attributed[0]?.refundedValue === 2000 && legacyFull.attributed[0]?.lines.length === 2 &&
    legacyPartial.unattributed[0]?.reason === "legacy-partial-refund" && legacyPartial.attributed.length === 0,
  J({ legacyMulti, legacyFull: legacyFull.attributed, legacyPartial: legacyPartial.unattributed }));
const resolved = classify(M, [], [["L1", { orderId: "o1", status: "Refunded", refundAmount: 800 }]],
  [{ key: "ret_L1", status: "resolved", candidateVendorIds: ["v1", "v2"], allocations: [{ vendorId: "v2", lineIndex: 2, productId: "pC", qty: 1, refundedValue: 800 }] }]);
const dismissed = classify(M, [], [["L1", { orderId: "o1", status: "Refunded", refundAmount: 800 }]], [{ key: "ret_L1", status: "dismissed" }]);
const pendingCase = classify(M, [], [["L1", { orderId: "o1", status: "Refunded", refundAmount: 800 }]], [{ key: "ret_L1", status: "pending", candidateVendorIds: ["v1", "v2"] }]);
check("20 reconciliation cases: a RESOLVED allocation attributes the refund exactly as decided (v2, pC, Rs 800, origin reconciliation); a DISMISSED case changes nothing; a PENDING one stays unattributed",
  resolved.attributed.length === 1 && resolved.attributed[0].vendorId === "v2" && resolved.attributed[0].refundedValue === 800 && resolved.attributed[0].origin === "reconciliation" &&
    dismissed.attributed.length === 0 && dismissed.unattributed.length === 0 && pendingCase.unattributed.length === 1);
const Y = base({ total: 2000, finalTotal: 1800, discount: 200, couponFundedBy: "yomico", items: [{ id: "pA", vendorId: "v1", price: 1000, qty: 1 }, { id: "pC", vendorId: "v2", price: 1000, qty: 1 }] });
const yRef = classify(Y, [["y1", ir(Y, 0)]]);
check("21 a COMPLETE refund on a YOMICO-funded-coupon order (customer got Rs 900 back for a Rs 1000 line): the seller's whole Rs 1000 line value is refunded for commission — the customer's discount was YOMICO's, not the seller's",
  yRef.attributed[0]?.refundAmount === 900 && yRef.attributed[0]?.refundedValue === 1000, J(yRef));

// ---------------- post-settlement reversals (planner) ----------------
const settle = (amount: number, E: number, extra: Record<string, unknown> = {}) =>
  ({ amount, rate: 0.05, vendorNetSubtotal: E, valueAtSettlement: 0, refundsAtSettlement: [], ...extra });
const planFor = (o: Record<string, unknown>, vendorId: string, settlement: unknown, attributed: unknown[], existing: unknown[] = []) =>
  cs.planCommissionReversals({ order: o as never, vendorId, settlement: settlement as never, existing: existing as never, attributed: attributed as never });
const both = classify(M, [["rB", ir(M, 1)], ["rC", ir(M, 2)]]).attributed;
const p1 = planFor(M, "v1", settle(100, 2000), both);
const p2 = planFor(M, "v2", settle(40, 800), both);
check("22 after settlement, refunds of v1's pB and v2's pC: v1 gets ONE reversal (pB, Rs 50: 100 -> 5% of Rs 1000 kept) and v2 ONE (pC, Rs 40); neither seller's plan contains the other's refund",
  p1.planned.length === 1 && p1.planned[0].refundKey === "ir_rB" && p1.planned[0].amount === 50 && J(p1.planned[0].lines) === J([{ lineIndex: 1, productId: "pB", qty: 2 }]) &&
    p2.planned.length === 1 && p2.planned[0].refundKey === "ir_rC" && p2.planned[0].amount === 40 && p1.overRefunded.length === 0,
  J({ p1: p1.planned, p2: p2.planned }));
const half = planFor(M, "v2", settle(40, 800), classify(M, [["rC", ir(M, 2, { refund: { amount: 400, credited: true } })]]).attributed);
check("23 PARTIAL refund after settlement (Rs 400 of v2's Rs 800 line): reversal Rs 20 = commission on the refunded value only; Rs 20 stays charged",
  half.planned[0]?.amount === 20 && half.planned[0]?.targetCommission === 20, J(half.planned));
check("24 idempotent: a refund already reversed, or already reflected at settlement, plans nothing again",
  planFor(M, "v1", settle(100, 2000), both, [{ refundKey: "ir_rB", amount: 50, refundedValue: 1000, lines: [{ lineIndex: 1, productId: "pB", qty: 2 }] }]).planned.length === 0 &&
    planFor(M, "v1", settle(50, 2000, { valueAtSettlement: 1000, refundsAtSettlement: [{ key: "ir_rB", lines: [{ lineIndex: 1, productId: "pB", qty: 2 }] }] }), both).planned.length === 0);
const sBoth = classify(S, [["rB", ir(S, 1)]], [["L2", { orderId: "o1", status: "Refunded", refundAmount: 2000 }]]).attributed;
const over = planFor(S, "v1", settle(100, 2000), sBoth);
check("25 a legacy whole-order refund ON TOP of an item refund of the same line would refund pB's 2 units twice: the item refund is reversed (Rs 50), the legacy one goes to reconciliation, never reversed twice",
  over.planned.length === 1 && over.planned[0].refundKey === "ir_rB" && over.overRefunded.length === 1 && over.overRefunded[0].key === "ret_L2", J(over));
const cap = planFor(M, "v1", settle(100, 2000), both, [{ refundKey: "manual", amount: 100, refundedValue: 2000, lines: [] }]);
check("26 NEVER more than the original: once Rs 100 of Rs 100 is reversed, a further refund reverses Rs 0 (cumulative stays Rs 100)",
  cap.planned[0]?.amount === 0 && cap.planned[0]?.cumulativeReversed === 100, J(cap.planned));
const zero = planFor(M, "v1", settle(0, 2000, { rate: 0 }), both);
check("27 a 0% sale refunded after settlement: the refund is recorded once with Rs 0 (accurate: nothing was charged) — it is attributed, so not a reconciliation case",
  zero.planned.length === 1 && zero.planned[0].amount === 0 && zero.overRefunded.length === 0);
const va = (allocs: unknown[]) => srv.validateAllocations(M as never, ["v1", "v2"], { allocations: allocs as never });
check("28 an admin allocation is validated against the order: seller not a candidate, a line not that seller's, more units than sold, more value than the line's seller value -> refused; a valid one is normalised with the product id",
  !va([{ vendorId: "v9", lineIndex: 2, qty: 1, refundedValue: 1 }]).ok && !va([{ vendorId: "v1", lineIndex: 2, qty: 1, refundedValue: 1 }]).ok &&
    !va([{ vendorId: "v1", lineIndex: 1, qty: 3, refundedValue: 1 }]).ok && !va([{ vendorId: "v2", lineIndex: 2, qty: 1, refundedValue: 800.01 }]).ok &&
    !va([]).ok && J((va([{ vendorId: "v2", lineIndex: 2, qty: 1, refundedValue: 800 }]) as { allocations: unknown }).allocations) ===
      J([{ vendorId: "v2", lineIndex: 2, qty: 1, refundedValue: 800, productId: "pC" }]));

// ---------------- displays: settled vs estimated ----------------
const st = await import("../../../lib/sellerOrderStatement.ts");
const calc = await import("../../../lib/pricing/sellerPriceCalculator.ts");
const ord = (extra: Record<string, unknown> = {}) => ({ id: "o9", status: "Delivered", paymentStatus: "Paid", commissionStatus: "pending", commissionTerms: at,
  total: 999, finalTotal: 999, vendorIds: ["v1"], items: [{ id: "p1", vendorId: "v1", price: 999, qty: 1 }], ...extra });
const so = (extra: Record<string, unknown> = {}) => ({ orderId: "o9", vendorId: "v1", ...extra });
const pend = st.buildSellerOrderStatement({ vendorUid: "v1", order: ord() as never, sellerOrder: so() as never });
const done = st.buildSellerOrderStatement({ vendorUid: "v1", order: ord({ commissionStatus: "settled" }) as never,
  sellerOrder: so({ commissionSettlement: { amount: 50, rate: 0.05 }, commissionReversedTotal: 20 }) as never });
const hist = st.buildSellerOrderStatement({ vendorUid: "v1", order: ord({ commissionStatus: undefined, commissionTerms: undefined }) as never, sellerOrder: so() as never });
const introSt = st.buildSellerOrderStatement({ vendorUid: "v1", order: ord({ commissionTerms: before }) as never, sellerOrder: so() as never });
check("29 seller statement, 5% sale delivered but NOT settled: figures.commission Rs 0 (nothing deducted), commissionInfo pending with an ESTIMATE of Rs 50 at 5% kept apart from the figures",
  pend.figures.commission === 0 && pend.commissionInfo.status === "pending" && pend.commissionInfo.estimated === 50 && pend.commissionInfo.rate === 0.05, J({ f: pend.figures.commission, c: pend.commissionInfo }));
check("30 seller statement, SETTLED sale with a Rs 20 reversal: figures.commission = Rs 30 net (the payout deduction), status settled, reversed Rs 20, no estimate",
  done.figures.commission === 30 && done.commissionInfo.status === "settled" && done.commissionInfo.reversed === 20 && done.commissionInfo.estimated === null, J({ f: done.figures.commission, c: done.commissionInfo }));
check("31 seller statement: a historical (unstamped) order is 'not-charged' with no estimate; an introductory pending order estimates Rs 0 at 0%",
  hist.commissionInfo.status === "not-charged" && hist.commissionInfo.estimated === null && hist.figures.commission === 0 &&
    introSt.commissionInfo.status === "pending" && introSt.commissionInfo.estimated === 0 && introSt.commissionInfo.rate === 0);
const calcNow = calc.checkSellingPrice({ sellingPrice: 1000, mrp: 2000, productCost: 0, packagingCost: 0, otherCosts: 0 },
  { freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49 });
check(`32 the seller price calculator's DEFAULT rate is the policy rate for an order placed now (today ${cp.istDateOf(new Date())} IST -> ${cp.commissionRateNow().rate * 100}%)`,
  calcNow.ok && calcNow.estimate.commissionRate === cp.commissionRateNow().rate && calcNow.estimate.commission === cp.commissionAmount(1000, cp.commissionRateNow().rate));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
