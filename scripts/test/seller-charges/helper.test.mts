/*
 * Pure unit tests (no emulator) — the owner-confirmed seller charges
 * (2026-12-09): FIXED ₹49 courier legs (lib/sellerCharges, applied by
 * lib/sellerOrderRecord + lib/vendorPayable), the GST-INCLUSIVE 5%
 * commission split (lib/commissionPolicy commissionGstSplit) and 0.5% GST
 * TCS on the pre-GST amount (lib/sellerCharges preGstFactor / tcsOn).
 *
 * Run:  npm test -- seller-charges-helper
 */
const sc = await import("../../../lib/sellerCharges.ts");
const cp = await import("../../../lib/commissionPolicy.ts");
const sor = await import("../../../lib/sellerOrderRecord.ts");
const vp = await import("../../../lib/vendorPayable.ts");
const { itemKeyForOrderIndex } = await import("../../../lib/itemRequests.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = JSON.stringify;
const DAY = 86_400_000;
const STAMP = sc.sellerChargesStamp();

// ---------------- forward ₹49 per seller shipment ----------------
// Seller A: three products (one of them qty 2) in ONE package; seller B: one product.
const multi = (extra: Record<string, unknown> = {}) => ({
  id: "o1", status: "Delivered", paymentStatus: "Paid", total: 2600, finalTotal: 2600, deliveryCost: 49, freeDeliveryApplied: true,
  items: [
    { id: "pA1", vendorId: "vA", price: 500, qty: 2 }, { id: "pA2", vendorId: "vA", price: 300, qty: 1 },
    { id: "pA3", vendorId: "vA", price: 200, qty: 1 }, { id: "pB1", vendorId: "vB", price: 1100, qty: 1 },
  ],
  ...extra,
});
const seeds = (o: Record<string, unknown>) => Object.fromEntries(sor.buildSellerOrderSeeds("o1", o as never).map((s) => [s.vendorId, s.sellerDeliveryCharge]));
const stamped = seeds(multi(STAMP));
const customerPaid = seeds(multi({ ...STAMP, freeDeliveryApplied: false, deliveryCost: 49 }));
const historical = seeds(multi());
check("S1 FORWARD ₹49 per SELLER SHIPMENT: seller A's 3 products (5 units) in one package = ONE ₹49, not ₹49 × products/units; seller B's separate shipment = its own ₹49; also when the customer paid delivery (owner decision)",
  stamped.vA === 49 && stamped.vB === 49 && customerPaid.vA === 49 && customerPaid.vB === 49, J({ stamped, customerPaid }));
check("S2 a HISTORICAL order (no seller-charges stamp) keeps its original rule: ONE ₹49 shared by value on free delivery (A ₹28 + B ₹21 = ₹49), nothing re-priced",
  historical.vA + historical.vB === 49 && historical.vA === 28 && historical.vB === 21, J(historical));
const tampered = { sellerChargesPolicy: { ...STAMP.sellerChargesPolicy, courierChargePerShipment: 0 } };
check("S3 a malformed / altered stamp is not honoured (fixed charge only for the exact confirmed policy)",
  sc.fixedForwardCharge(tampered) === null && sc.fixedForwardCharge(STAMP) === 49 && sc.readSellerChargesPolicy({})  === null);

// ---------------- return and replacement legs ----------------
const leg = (type: string, status: string, o: unknown = STAMP) => sc.requestCourierCharges(o as never, { type, status }).total;
const beforePickup = ["REQUESTED", "UNDER_REVIEW", "APPROVED", "PICKUP_PROPOSED", "PICKUP_CONFIRMED", "PICKUP_ASSIGNED"].map((s) => leg("return", s));
const afterPickup = ["PICKED_UP", "RECEIVED_BY_YOMICO", "SELLER_INSPECTION", "REFUND_PENDING", "REFUNDED"].map((s) => leg("return", s));
check("S4 RETURN PICKUP ₹49: nothing before the pickup; exactly ₹49 from pickup through refund (later stages never add a second ₹49); rejected / cancelled ₹0",
  beforePickup.every((x) => x === 0) && afterPickup.every((x) => x === 49) && leg("return", "REJECTED") === 0 && leg("return", "CANCELLED") === 0,
  J({ beforePickup, afterPickup }));
const repl = ["REQUESTED", "APPROVED", "SELLER_PREPARING", "READY_FOR_DELIVERY", "HANDED_OVER_TO_COURIER", "DELIVERED"].map((s) => sc.requestCourierCharges(STAMP, { type: "replace", status: s }));
const PICKED = { pickup: { pickedUpAt: { toMillis: () => 1 } } };
const withEvidence = sc.requestCourierCharges(STAMP, { type: "replace", status: "DELIVERED", ...PICKED });
const evidenceTwice = [1, 2, 3].map(() => sc.requestCourierCharges(STAMP, { type: "replace", status: "DELIVERED", ...PICKED }).total);
const noEvidence = [{}, { pickup: null }, { pickup: {} }, { pickup: { pickedUpAt: null } }, { pickup: { pickedUpAt: "2026-12-01" } }]
  .map((x) => sc.requestCourierCharges(STAMP, { type: "replace", status: "DELIVERED", ...x }).replacementPickup);
check("S5 REPLACEMENT delivery and pickup are SEPARATE events: delivery ₹49 once handed to the courier; delivery ALONE (even DELIVERED) is not proof of collection -> pickup ₹0; the second ₹49 only with a recorded collection (pickup.pickedUpAt timestamp) -> complete cycle ₹98, idempotent on repeat; forged/empty evidence (null, {}, a string) -> ₹0",
  repl.slice(0, 4).every((r) => r.total === 0) && repl[4].replacementDelivery === 49 && repl[4].replacementPickup === 0 && repl[4].total === 49 &&
    repl[5].replacementDelivery === 49 && repl[5].replacementPickup === 0 && repl[5].total === 49 &&
    withEvidence.replacementDelivery === 49 && withEvidence.replacementPickup === 49 && withEvidence.total === 98 &&
    evidenceTwice.every((t) => t === 98) && noEvidence.every((p) => p === 0),
  J({ stages: repl.map((r) => r.total), withEvidence, noEvidence }));
check("S6 historical (unstamped) orders: no fixed request legs (their treatment stands)",
  leg("return", "REFUNDED", {}) === 0 && leg("replace", "DELIVERED", {}) === 0);

// ---------------- the payable picks all of it up, per seller ----------------
const T0 = new Date("2026-11-01T10:00:00Z");
const later = new Date("2026-12-30T10:00:00Z");
const ts = (d: Date) => ({ toDate: () => d });
const O = { ...multi(STAMP), deliveredAt: ts(T0) };
const key = (i: number) => itemKeyForOrderIndex(O as never, i)!.itemKey;
const rec = (v: string, extra: Record<string, unknown> = {}) => ({ orderId: "o1", vendorId: v, sellerDeliveryCharge: seeds(O).vA === 49 ? 49 : 0,
  itemFulfilment: Object.fromEntries(O.items.map((it, i) => [key(i), it.vendorId === v ? { status: "Delivered", deliveredAt: ts(T0) } : null]).filter(([, x]) => x)), ...extra });
const ir = (i: number, type: string, status: string) => ({ orderId: "o1", vendorId: O.items[i].vendorId, itemKey: key(i), productId: O.items[i].id, type, status,
  item: { unitPrice: O.items[i].price, qty: O.items[i].qty } });
const bd = (v: string, irs: unknown[] = [], recExtra: Record<string, unknown> = {}) =>
  vp.computeVendorPayableBreakdown({ vendorUid: v, orders: [O] as never, sellerOrders: [rec("vA", v === "vA" ? recExtra : {}), rec("vB", v === "vB" ? recExtra : {})] as never,
    itemRequests: irs as never, payouts: [], withdrawals: [], now: later } as never);
const a0 = bd("vA");
const b0 = bd("vB");
const collected = (x: Record<string, unknown>) => ({ ...x, pickup: { pickedUpAt: { toMillis: () => T0.getTime() } } });
const aCycle = bd("vA", [collected(ir(1, "replace", "DELIVERED")), ir(2, "return", "REFUNDED")]);
const aNoCollect = bd("vA", [ir(1, "replace", "DELIVERED"), ir(2, "return", "REFUNDED")]);
const bCycle = bd("vB", [collected(ir(1, "replace", "DELIVERED")), ir(2, "return", "REFUNDED")]);
check("S7 PAYABLE: forward ₹49 once per seller (A 1500 − 49 = 1451, B 1100 − 49 = 1051). A completed replacement cycle WITH recorded collection (₹98) + a return pickup (₹49) on seller A's lines cost A ₹147 more in logistics; without the collection record only ₹98 (delivery 49 + return pickup 49); seller B untouched",
  a0.sellerDeliveryCharges === 49 && a0.adjustedEarnings === 1451 && b0.sellerDeliveryCharges === 49 && b0.adjustedEarnings === 1051 &&
    aCycle.returnLogisticsCharges === 147 && aNoCollect.returnLogisticsCharges === 98 && bCycle.returnLogisticsCharges === 0 && bCycle.adjustedEarnings === 1051,
  J({ a0: [a0.sellerDeliveryCharges, a0.adjustedEarnings], b0: [b0.sellerDeliveryCharges, b0.adjustedEarnings], aCycle: [aCycle.returnLogisticsCharges, aCycle.returnDeductions, aCycle.adjustedEarnings], b: bCycle.adjustedEarnings }));
const legacyCost = bd("vA", [{ ...ir(2, "return", "REFUNDED"), deliveryCost: 60 }]);
const rtoA = bd("vA", [], { rtoForwardCharged: true, logisticsChargesTotal: 49 });
check("S8 NO DOUBLE CHARGE: on a stamped order a legacy deliveryCost on the request is ignored (only the fixed ₹49); an RTO shipment costs ₹49 IN TOTAL — the RTO entry (₹49) replaces the forward ₹49, which the payable then does not charge (0), so forward + RTO = ₹49, never ₹98",
  legacyCost.returnLogisticsCharges === 49 && rtoA.sellerDeliveryCharges === 0 && rtoA.returnLogisticsCharges === 49 &&
    rtoA.sellerDeliveryCharges + rtoA.returnLogisticsCharges === 49,
  J({ legacy: legacyCost.returnLogisticsCharges }));

// ---------------- 5% commission, GST-inclusive ----------------
const c1000 = cp.commissionAmount(1000, cp.STANDARD_COMMISSION_RATE);
const g50 = cp.commissionGstSplit(c1000);
const g1 = cp.commissionGstSplit(1);
const g999 = cp.commissionGstSplit(cp.commissionAmount(999, cp.STANDARD_COMMISSION_RATE));
check("S9 5% commission INCLUSIVE of 18% GST: on ₹1000 the seller is charged ₹50 (NOT ₹59); it splits into taxable ₹42.37 + GST ₹7.63 = ₹50 exactly; ₹999 -> ₹50 (half-up, unchanged rounding); ₹1 -> 0.85 + 0.15",
  c1000 === 50 && g50.taxableValue === 42.37 && g50.gst === 7.63 && Math.round((g50.taxableValue + g50.gst) * 100) === 5000 && g50.inclusive === true && g50.rate === 0.18 &&
    g999.taxableValue + g999.gst === 50 && g1.taxableValue === 0.85 && g1.gst === 0.15 && cp.commissionGstSplit(0).gst === 0, J({ g50, g1, g999 }));
const before = cp.commissionTermsAt(new Date("2027-04-01T00:00:59.999+05:30"));
const at = cp.commissionTermsAt(new Date("2027-04-01T00:01:00+05:30"));
check("S10 commission BOUNDARY unchanged: 0% up to 00:00:59.999 IST on 1 April 2027; 5% from exactly 00:01:00 IST",
  before?.rate === 0 && at?.rate === 0.05, J({ before: before?.rate, at: at?.rate }));

// ---------------- 0.5% TCS on the pre-GST amount ----------------
const withSnap = {
  taxSnapshot: { items: [
    { vendorId: "vA", qty: 2, grossValue: 1180, taxableValue: 1000, gstRate: 18, hsn: "9405" },
    { vendorId: "vA", qty: 1, grossValue: 105, taxableValue: 100, gstRate: 5, hsn: "6204" },
    { vendorId: "vB", qty: 1, grossValue: 1120, taxableValue: 1000, gstRate: 12, hsn: "6203" },
  ] },
};
const fA = sc.preGstFactor(withSnap, "vA")!;
const fB = sc.preGstFactor(withSnap, "vB")!;
const tB = sc.tcsOn(1120, fB);
const tA = sc.tcsOn(1285, fA);
const fRefund = sc.preGstFactor(withSnap, "vA", [{ lineIndex: 0, qty: 1 }])!;
const tRefund = sc.tcsOn(590, fRefund);
check("S11 TCS 0.5% on the BASIC (pre-GST) amount: seller B ₹1120 incl. 12% GST -> basic ₹1000, TCS ₹5.00 (not 0.5% of ₹1120 = ₹5.60); seller A mixed 18% / 5% lines ₹1285 -> basic ₹1100, TCS ₹5.50; a refund of ONE of the two 18% units (₹590) -> basic ₹500, TCS ₹2.50 given back",
  tB.basicAmount === 1000 && tB.amount === 5 && tA.basicAmount === 1100 && tA.amount === 5.5 && tRefund.basicAmount === 500 && tRefund.amount === 2.5 && sc.TCS_RATE === 0.005,
  J({ tB, tA, tRefund }));
check("S12 TCS is never GUESSED: no tax snapshot, a line of another seller, an impossible line, or a line with NO declared HSN (recorded as 0% GST, i.e. unknown) -> no factor",
  sc.preGstFactor({}, "vA") === null && sc.preGstFactor(withSnap, "vA", [{ lineIndex: 2, qty: 1 }]) === null &&
    sc.preGstFactor({ taxSnapshot: { items: [{ vendorId: "vA", qty: 1, grossValue: 100, taxableValue: 120, hsn: "9405" }] } }, "vA") === null &&
    sc.preGstFactor({ taxSnapshot: { items: [{ vendorId: "vA", qty: 1, grossValue: 999, taxableValue: 999, gstRate: 0, hsn: "" }] } }, "vA") === null);
const tcsRec = bd("vA", [], { tcsSettlement: { amount: 5.5 }, tcsReversedTotal: 2.5, tcsCompensatedTotal: 0 });
check("S13 TCS is deducted from the seller's earnings SEPARATELY from commission (net of reversals): ₹5.50 recorded − ₹2.50 reversed = ₹3.00",
  tcsRec.tcs === 3 && tcsRec.commission === 0 && Math.round((a0.adjustedEarnings - tcsRec.adjustedEarnings) * 100) === 300, J({ tcs: tcsRec.tcs, e: [a0.adjustedEarnings, tcsRec.adjustedEarnings] }));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
