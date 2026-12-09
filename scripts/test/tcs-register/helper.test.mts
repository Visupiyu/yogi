/*
 * Pure unit tests (no emulator) — PR #24 TCS timing: the GST TCS register's
 * rules (lib/tax/tcsRegister): the collection event per payment method, the
 * IST month it is dated in, the GSTR-8 due date and the monthly net view.
 *
 * Run:  npm test -- tcs-register-helper
 */
const { istPeriod, tcsDepositDueDate, tcsCollectionEvent, summariseTcsRegister } = await import("../../../lib/tax/tcsRegister.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = JSON.stringify;
const D = (s: string) => new Date(s);
const ts = (s: string) => ({ toDate: () => new Date(s) });

check("P1 the month is the INDIAN month: 31 Jan 18:29 UTC = 31 Jan 23:59 IST -> 2026-01; 31 Jan 18:30 UTC = 1 Feb 00:00 IST -> 2026-02; 31 Dec 19:00 UTC -> 2027-01",
  istPeriod(D("2026-01-31T18:29:59Z")) === "2026-01" && istPeriod(D("2026-01-31T18:30:00Z")) === "2026-02" && istPeriod(D("2026-12-31T19:00:00Z")) === "2027-01");
check("P2 TCS is deposited by the 10th of the following month (December -> 10 January of the next year)",
  tcsDepositDueDate("2026-11") === "2026-12-10" && tcsDepositDueDate("2026-12") === "2027-01-10");

const online = tcsCollectionEvent({ paymentMethod: "ONLINE", paymentStatus: "Paid", createdAt: ts("2026-03-02T00:00:00Z"),
  commissionTerms: { stampEvent: "online-payment-captured", placedAt: "2026-02-28T20:00:00.000Z" } });
const onlineOld = tcsCollectionEvent({ paymentMethod: "ONLINE", paymentStatus: "Paid", createdAt: ts("2026-03-02T00:00:00Z") });
check("C1 ONLINE (Razorpay): collected at the server-recorded CAPTURE instant (commissionTerms stamped online-payment-captured), not later; an older order falls back to its finalisation time (createdAt)",
  online.collected && online.evidence === "online-payment-captured" && online.collectedAt.toISOString() === "2026-02-28T20:00:00.000Z" &&
    onlineOld.collected && onlineOld.evidence === "order-finalized", J([online, onlineOld]));

const podUnpaid = tcsCollectionEvent({ paymentMethod: "PAY_ON_DELIVERY_UPI", paymentStatus: "Pending" });
const podAwaiting = tcsCollectionEvent({ paymentMethod: "PAY_ON_DELIVERY_UPI", paymentStatus: "AwaitingVerification", paymentSubmittedAt: ts("2026-03-31T10:00:00Z") });
const podPaid = tcsCollectionEvent({ paymentMethod: "PAY_ON_DELIVERY_UPI", paymentStatus: "Paid", paymentSubmittedAt: ts("2026-03-31T10:00:00Z"), paymentVerifiedAt: ts("2026-04-02T10:00:00Z") });
const podNoSubmit = tcsCollectionEvent({ paymentMethod: "PAY_ON_DELIVERY_UPI", paymentStatus: "Paid", paymentVerifiedAt: ts("2026-04-02T10:00:00Z") });
const podBackwards = tcsCollectionEvent({ paymentMethod: "PAY_ON_DELIVERY_UPI", paymentStatus: "Paid", paymentSubmittedAt: ts("2026-05-01T10:00:00Z"), paymentVerifiedAt: ts("2026-04-02T10:00:00Z") });
const podNoVerify = tcsCollectionEvent({ paymentMethod: "PAY_ON_DELIVERY_UPI", paymentStatus: "Paid" });
check("C2 PAY ON DELIVERY (UPI): NOT collected while unpaid or awaiting admin verification; once VERIFIED in YOMICO's account it is dated when the customer paid (the partner's submission, 31 Mar), else when verified; a submission after verification or no verification time is never trusted",
  !podUnpaid.collected && podUnpaid.reason === "not-paid" && !podAwaiting.collected && podAwaiting.reason === "payment-unverified" &&
    podPaid.collected && podPaid.evidence === "pod-payment-submitted" && istPeriod(podPaid.collectedAt) === "2026-03" &&
    podNoSubmit.collected && podNoSubmit.evidence === "pod-payment-verified" &&
    podBackwards.collected && podBackwards.evidence === "pod-payment-verified" && !podNoVerify.collected && podNoVerify.reason === "payment-unverified",
  J([podUnpaid, podAwaiting, podPaid, podNoSubmit, podBackwards, podNoVerify]));

const dup = tcsCollectionEvent({ paymentMethod: "ONLINE", paymentStatus: "Paid", duplicateIntentPayment: "o1", createdAt: ts("2026-03-02T00:00:00Z") });
const cash = tcsCollectionEvent({ paymentMethod: "COD", paymentStatus: "Paid", createdAt: ts("2026-03-02T00:00:00Z") });
check("C3 a duplicate-capture record (refunded, never a sale), an unknown method and a missing order are never collections",
  !dup.collected && dup.reason === "duplicate-payment-record" && !cash.collected && cash.reason === "unsupported-method" && !tcsCollectionEvent(null).collected);

const E = (kind: string, period: string, vendorId: string, basicAmount: number | null, components: Record<string, number> | null, status = "recorded") => ({
  kind, orderId: `o_${kind}_${period}`, vendorId, period, status, basicAmount,
  amount: Object.values(components ?? {}).reduce((a, b) => a + b, 0), components, sellerGstin: vendorId === "vA" ? "24AAPFU0939F1ZV" : "",
}) as never;
const rows = summariseTcsRegister([
  E("collection", "2026-03", "vA", 2000, { cgst: 5, sgst: 5 }),
  E("collection", "2026-03", "vA", 846.61, { cgst: 2.12, sgst: 2.12 }),
  E("return", "2026-04", "vA", 1000, { cgst: 2.5, sgst: 2.5 }),
  E("return-reversal", "2026-04", "vA", 200, { cgst: 0.5, sgst: 0.5 }),
  E("collection", "2026-04", "vB", 1000, null, "pending-review"),
]);
const mar = rows.find((r) => r.period === "2026-03" && r.vendorId === "vA")!;
const apr = rows.find((r) => r.period === "2026-04" && r.vendorId === "vA")!;
const aprB = rows.find((r) => r.period === "2026-04" && r.vendorId === "vB")!;
check("M1 MONTHLY view per seller GSTIN: March = supplies ₹2846.61, TCS CGST ₹7.12 + SGST ₹7.12 = ₹14.24, due 10 April",
  mar.grossSupplies === 2846.61 && mar.returns === 0 && mar.netTaxableValue === 2846.61 && J(mar.components) === J({ cgst: 7.12, sgst: 7.12 }) &&
    mar.tcs === 14.24 && mar.depositDueBy === "2026-04-10" && mar.sellerGstin === "24AAPFU0939F1ZV", J(mar));
check("M2 a return in a LATER month is adjusted in THAT month (March is not reopened): April returns ₹1000 less a reversed refund of ₹200 = ₹800; net taxable −₹800 is shown NEGATIVE and flagged; TCS −₹4.00 per the heads",
  apr.grossSupplies === 0 && apr.returns === 800 && apr.netTaxableValue === -800 && apr.negativeNet === true &&
    J(apr.components) === J({ cgst: -2, sgst: -2 }) && apr.tcs === -4 && mar.tcs === 14.24, J(apr));
check("M3 an entry awaiting review is LISTED (with its base), never counted or guessed",
  aprB.tcs === 0 && aprB.grossSupplies === 0 && aprB.unresolved.length === 1 && aprB.unresolved[0].basicAmount === 1000 && aprB.unresolved[0].status === "pending-review", J(aprB));
check("M4 filtering by period returns only that month", summariseTcsRegister([E("collection", "2026-03", "vA", 1, { igst: 0.01 }), E("collection", "2026-04", "vA", 1, { igst: 0.01 })], "2026-04").length === 1);

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
