/*
 * Pure unit tests (no emulator) — PR #24: the seller GSTIN on invoices comes
 * ONLY from the order's frozen tax snapshot (lib/invoiceSeller), and the
 * seller order view gives a seller only their OWN approved GSTIN
 * (lib/sellerOrders/sellerOrderView sellerGstin).
 *
 * Run:  npm test -- invoice-seller-helper
 */
const { invoiceSellerGstin } = await import("../../../lib/invoiceSeller.ts");
const { buildSellerOrderDetail, SELLER_ORDER_DETAIL_KEYS } = await import("../../../lib/sellerOrders/sellerOrderView.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = JSON.stringify;
const GJ = "24AAPFU0939F1ZV";
const MH = "27AAPFU0939F1ZV";
const approved = (gstin: string) => ({ gstStatus: "REGISTERED", gstin, gstEvidence: { status: "approved", gstin, stateCode: gstin.slice(0, 2) } });
const order = (sellers: Record<string, unknown> | undefined, vendorIds: string[], extra: Record<string, unknown> = {}) => ({
  vendorIds, status: "Delivered", items: vendorIds.map((v, i) => ({ id: `p${i}`, vendorId: v, price: 100, qty: 1, name: "x" })),
  ...(sellers ? { taxSnapshot: { items: [], sellers } } : {}), ...extra,
});

const single = order({ vA: approved(GJ) }, ["vA"]);
check("I1 single-seller order: the invoice shows the seller's ADMIN-APPROVED GSTIN frozen in the snapshot (customer / admin invoice, and the seller's own)",
  invoiceSellerGstin(single) === GJ && invoiceSellerGstin(single, "vA") === GJ, J([invoiceSellerGstin(single), invoiceSellerGstin(single, "vA")]));

const multi = order({ vA: approved(GJ), vB: approved(MH) }, ["vA", "vB"]);
check("I2 multi-seller order: each seller's invoice shows ITS OWN GSTIN (A 24…, B 27…); the single 'Sold by' block of a customer / admin invoice names no one GSTIN for several suppliers (null -> \"-\")",
  invoiceSellerGstin(multi, "vA") === GJ && invoiceSellerGstin(multi, "vB") === MH && invoiceSellerGstin(multi) === null && invoiceSellerGstin(multi, "vC") === null);

const legacyWithGstin = order({ vA: { gstStatus: "REGISTERED", gstin: GJ } }, ["vA"]);
const legacyEmpty = order({ vA: { gstStatus: "UNKNOWN", gstin: "" } }, ["vA"]);
const noSnapshot = order(undefined, ["vA"]);
const noSellers = order({}, ["vA"]);
check("I3 LEGACY orders are handled safely: a snapshot from before approval evidence existed (GSTIN not provably approved), one with no GSTIN, no snapshot at all, or no seller entry -> null (the invoice shows \"-\", as before); nothing throws",
  [legacyWithGstin, legacyEmpty, noSnapshot, noSellers].every((o) => invoiceSellerGstin(o) === null && invoiceSellerGstin(o, "vA") === null) &&
    invoiceSellerGstin(null) === null && invoiceSellerGstin(undefined, "vA") === null && invoiceSellerGstin({ taxSnapshot: "x" } as never) === null);

const notApproved = order({ vA: { gstStatus: "REGISTERED", gstin: "", gstEvidence: { status: "not-approved", gstin: "" } } }, ["vA"]);
const forgedEntry = order({ vA: { gstStatus: "REGISTERED", gstin: MH, gstEvidence: { status: "approved", gstin: GJ } } }, ["vA"]);
const malformed = order({ vA: { gstin: "24AAPFU0939F1Z", gstEvidence: { status: "approved", gstin: "24AAPFU0939F1Z" } } }, ["vA"]);
check("I4 never a GSTIN that was not approved at confirmation: unapproved evidence, an entry GSTIN that disagrees with the approved one, a malformed GSTIN -> null",
  invoiceSellerGstin(notApproved) === null && invoiceSellerGstin(forgedEntry) === null && invoiceSellerGstin(malformed) === null);

// The seller order view (what the seller invoice / order pages receive).
const confirmedMulti = order({ vA: approved(GJ), vB: approved(MH) }, ["vA", "vB"], { status: "Confirmed", invoiceNumber: "INV-1" });
const viewA = buildSellerOrderDetail({ orderId: "o1", order: confirmedMulti, record: { vendorId: "vA" }, vendorUid: "vA" });
const viewB = buildSellerOrderDetail({ orderId: "o1", order: confirmedMulti, record: { vendorId: "vB" }, vendorUid: "vB" });
const viewLegacy = buildSellerOrderDetail({ orderId: "o2", order: order({ vA: { gstin: GJ } }, ["vA"], { status: "Confirmed" }), record: null, vendorUid: "vA" });
check("I5 seller order view: seller A receives only A's GSTIN and never B's (and vice versa); a legacy order gives null; sellerGstin is a pinned, allow-listed key",
  viewA?.sellerGstin === GJ && !J(viewA).includes(MH) && viewB?.sellerGstin === MH && !J(viewB).includes(GJ) &&
    viewLegacy?.sellerGstin === null && (SELLER_ORDER_DETAIL_KEYS as readonly string[]).includes("sellerGstin"),
  J({ a: viewA?.sellerGstin, b: viewB?.sellerGstin, legacy: viewLegacy?.sellerGstin }));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
