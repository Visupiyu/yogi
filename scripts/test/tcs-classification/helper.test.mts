/*
 * Pure unit tests (no emulator) — PR #24 order tax snapshot:
 *   - the seller's ADMIN-APPROVED GST evidence and its state from the GSTIN
 *     (lib/tax/tcsClassification sellerGstEvidence, lib/tax/gstStateCodes);
 *   - the validated delivery state (deliveryStateEvidence) and the server's
 *     saved-address resolution rules (lib/orders/deliveryAddress);
 *   - the GST TCS classification (CGST 0.25% + SGST/UTGST 0.25% intra-state,
 *     IGST 0.5% inter-state) and its component amounts and rounding.
 *
 * Run:  npm test -- tcs-classification-helper
 */
const tc = await import("../../../lib/tax/tcsClassification.ts");
const gs = await import("../../../lib/tax/gstStateCodes.ts");
const da = await import("../../../lib/orders/deliveryAddress.ts");
const st = await import("../../../lib/sellerTax.ts");
const sc = await import("../../../lib/sellerCharges.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = JSON.stringify;
const VERIFIED_AT = { toMillis: () => 1 };

const vendor = (gstin: string, extra: Record<string, unknown> = {}, profile: Record<string, unknown> = {}) => ({
  uid: "v1",
  taxProfile: { gstStatus: "REGISTERED", gstin, legalName: "A", pan: gstin.slice(2, 12), businessState: "Gujarat", gstRegistrationState: "Gujarat", ...profile },
  taxVerificationStatus: "VERIFIED",
  taxVerifiedAt: VERIFIED_AT,
  taxVerifiedBy: "admin@example.com",
  ...extra,
});

// ---------------- seller GST evidence ----------------
const ok = tc.sellerGstEvidence(vendor("24AAAAA0000A1Z5"));
check("G1 valid ADMIN-APPROVED GSTIN: status approved, the GSTIN kept, state code 24 = Gujarat (from the GSTIN), approval time kept but NOT the approving admin's identity",
  ok.status === "approved" && ok.gstin === "24AAAAA0000A1Z5" && ok.stateCode === "24" && ok.stateName === "Gujarat" &&
    ok.verifiedAt === VERIFIED_AT && !J(ok).includes("admin@example.com"), J(ok));
const ut = tc.sellerGstEvidence(vendor("04AAAAA0000A1Z5", {}, { gstRegistrationState: "Chandigarh" }));
check("G2 state extraction covers union territories: 04 = Chandigarh", ut.status === "approved" && ut.stateCode === "04" && ut.stateName === "Chandigarh", J(ut));
const badCodes = ["00AAAAA0000A1Z5", "25AAAAA0000A1Z5", "28AAAAA0000A1Z5", "39AAAAA0000A1Z5", "99AAAAA0000A1Z5"].map((g) => tc.sellerGstEvidence(vendor(g, {}, { gstRegistrationState: "" })));
check("G3 INVALID GSTIN state code (00, superseded 25 / 28, unknown 39, centre 99): invalid-gstin, no state, no GSTIN used",
  badCodes.every((e) => e.status === "invalid-gstin" && e.stateCode === null && e.gstin === ""), J(badCodes.map((e) => e.status)));
const malformed = tc.sellerGstEvidence(vendor("24AAAAA0000A1Z"));
check("G4 malformed GSTIN -> invalid-gstin", malformed.status === "invalid-gstin" && malformed.gstin === "", J(malformed));
const missing = [tc.sellerGstEvidence(null), tc.sellerGstEvidence({ uid: "v" }), tc.sellerGstEvidence({ taxProfile: {} })];
check("G5 MISSING GST profile / vendor record -> missing, never a guessed state", missing.every((e) => e.status === "missing" && e.stateCode === null && e.gstin === ""), J(missing));
const pending = tc.sellerGstEvidence(vendor("24AAAAA0000A1Z5", { taxVerificationStatus: "PENDING", taxVerifiedAt: VERIFIED_AT }));
const rejected = tc.sellerGstEvidence(vendor("24AAAAA0000A1Z5", { taxVerificationStatus: "REJECTED" }));
const noStatus = tc.sellerGstEvidence(vendor("24AAAAA0000A1Z5", { taxVerificationStatus: undefined }));
check("G6 UNAPPROVED GST profile (PENDING after an edit, REJECTED, never decided): not-approved, the GSTIN is NOT used (\"\"), no approval time",
  [pending, rejected, noStatus].every((e) => e.status === "not-approved" && e.gstin === "" && e.verifiedAt === null && e.stateCode === "24"), J([pending, rejected, noStatus]));
const unreg = tc.sellerGstEvidence({ taxProfile: { gstStatus: "UNREGISTERED", gstin: "" }, taxVerificationStatus: "VERIFIED" });
check("G7 an UNREGISTERED seller has no GSTIN: unregistered", unreg.status === "unregistered" && unreg.gstin === "", J(unreg));
const mismatch = tc.sellerGstEvidence(vendor("24AAAAA0000A1Z5", {}, { gstRegistrationState: "Maharashtra" }));
const looseSpelling = tc.sellerGstEvidence(vendor("24AAAAA0000A1Z5", {}, { gstRegistrationState: "Gujrat state" }));
check("G8 INCONSISTENT evidence: a declared registration state that contradicts the GSTIN (24 vs Maharashtra) -> state-mismatch; an unrecognised spelling is not a contradiction (GSTIN is authoritative)",
  mismatch.status === "state-mismatch" && mismatch.gstin === "" && looseSpelling.status === "approved", J({ mismatch: mismatch.status, loose: looseSpelling.status }));
check("G9 the GST state table: names, old names and spacing map exactly; anything else is null (never a nearest match)",
  gs.gstStateCodeFromName("gujarat") === "24" && gs.gstStateCodeFromName(" Tamil  Nadu ") === "33" && gs.gstStateCodeFromName("Orissa") === "21" &&
    gs.gstStateCodeFromName("NCT of Delhi") === "07" && gs.gstStateCodeFromName("Andaman & Nicobar Islands") === "35" &&
    gs.gstStateCodeFromName("Gujrat") === null && gs.gstStateCodeFromName("") === null && gs.gstStateCodeFromName(24) === null &&
    gs.leviesUtgst("04") && gs.leviesUtgst("38") && !gs.leviesUtgst("07") && !gs.leviesUtgst("34") && !gs.leviesUtgst("24"));

// ---------------- delivery state + saved-address resolution ----------------
const addr = (state: string, extra: Record<string, unknown> = {}) => ({
  source: "saved-address", addressId: "a1", fullName: "B", phone: "9898989898", addressLine1: "1 Road", city: "Surat", state, pincode: "395001",
  stateCode: gs.gstStateCodeFromName(state), ...extra,
});
const dOk = tc.deliveryStateEvidence({ deliveryAddress: addr("Gujarat") });
const dMissing = [tc.deliveryStateEvidence({}), tc.deliveryStateEvidence({ address: "1 Road, Surat, Gujarat" }), tc.deliveryStateEvidence({ deliveryAddress: { ...addr("Gujarat"), source: "client" } })];
const dUnknown = tc.deliveryStateEvidence({ deliveryAddress: addr("Gujrat") });
const dTampered = tc.deliveryStateEvidence({ deliveryAddress: addr("Gujarat", { stateCode: "27" }) });
check("D1 delivery state: validated from the server's saved-address snapshot (24 Gujarat, pincode kept); a legacy flattened address, a missing snapshot or a non-server source -> missing; an unrecognised state -> unrecognised-state; a stored code that disagrees with the state is not trusted",
  dOk.status === "validated" && dOk.stateCode === "24" && dOk.pincode === "395001" && dMissing.every((d) => d.status === "missing") &&
    dUnknown.status === "unrecognised-state" && dUnknown.stateCode === null && dTampered.status === "unrecognised-state",
  J({ dOk, m: dMissing.map((d) => d.status), dUnknown: dUnknown.status, dTampered: dTampered.status }));

const who = { uid: "cust_1", email: "c1@example.com" };
const webDoc = { userEmail: "c1@example.com", fullName: "Cust One", phone: "9898989898", addressLine1: "1 Road", addressLine2: "", landmark: "", city: "Surat", state: "gujarat", pincode: "395001" };
const own = da.deliveryAddressFromDoc("a1", webDoc, who);
const ownByUid = da.deliveryAddressFromDoc("a2", { ...webDoc, userEmail: undefined, userId: "cust_1" }, who);
const others = [
  da.deliveryAddressFromDoc("a3", { ...webDoc, userEmail: "c2@example.com" }, who),
  da.deliveryAddressFromDoc("a4", { ...webDoc, userId: "cust_2" }, who), // email matches, uid names someone else
  da.deliveryAddressFromDoc("a5", { ...webDoc, userEmail: undefined, userId: "cust_2" }, who),
  da.deliveryAddressFromDoc("a6", { ...webDoc }, { uid: "cust_1", email: null }),
];
const missingDoc = da.deliveryAddressFromDoc("a7", null, who);
check("A1 the customer's OWN saved address (by email, or by uid) resolves; the canonical state is derived on the server (\"gujarat\" -> 24 Gujarat)",
  own.ok && own.address.stateCode === "24" && own.address.stateName === "Gujarat" && own.address.source === "saved-address" &&
    own.address.formatted === "1 Road, Surat, gujarat, 395001" && ownByUid.ok, J(own));
check("A2 ANOTHER customer's address (other email; matching email but another uid; other uid; no email on the token) and a MISSING address all get the SAME 404 — an id cannot be probed",
  [...others, missingDoc].every((r) => !r.ok && r.status === 404) && J(others[0]) === J(missingDoc), J(others.map((r) => (r.ok ? "OK" : r.status))));
const invalid = [
  da.deliveryAddressFromDoc("b1", { ...webDoc, pincode: "39500" }, who),
  da.deliveryAddressFromDoc("b2", { ...webDoc, phone: "12345" }, who),
  da.deliveryAddressFromDoc("b3", { ...webDoc, addressLine1: "" }, who),
  da.deliveryAddressFromDoc("b4", { userEmail: "c1@example.com", name: "Old", mobile: "9898989898", address: "flat mobile address" }, who),
];
check("A3 INVALID addresses (bad pincode / phone, no street, a flat Customer-App address with no state) -> 400, nothing derived",
  invalid.every((r) => !r.ok && r.status === 400), J(invalid.map((r) => (r.ok ? "OK" : r.status))));
const unknownState = da.deliveryAddressFromDoc("b5", { ...webDoc, state: "Gujrat" }, who);
check("A4 a shippable address with an UNRECOGNISED state still ships, but carries no state code (its TCS goes to review)",
  unknownState.ok && unknownState.address.stateCode === null && unknownState.address.stateName === null, J(unknownState));
check("A5 address ids are validated before any read (no paths / dots / overlong ids)",
  da.ADDRESS_ID_PATTERN.test("AbC_12-x") && !da.ADDRESS_ID_PATTERN.test("a/b") && !da.ADDRESS_ID_PATTERN.test("..") && !da.ADDRESS_ID_PATTERN.test("x".repeat(129)) && !da.ADDRESS_ID_PATTERN.test(""));

// ---------------- classification ----------------
const evGJ = tc.sellerGstEvidence(vendor("24AAAAA0000A1Z5"));
const evCH = tc.sellerGstEvidence(vendor("04AAAAA0000A1Z5", {}, { gstRegistrationState: "Chandigarh" }));
const intra = tc.classifyTcs(evGJ, dOk);
const inter = tc.classifyTcs(evGJ, tc.deliveryStateEvidence({ deliveryAddress: addr("Maharashtra") }));
const intraUt = tc.classifyTcs(evCH, tc.deliveryStateEvidence({ deliveryAddress: addr("Chandigarh") }));
check("T1 INTRA-STATE (seller 24 Gujarat, delivery Gujarat): CGST 0.25% + SGST 0.25% = 0.5%",
  intra.status === "classified" && intra.supplyType === "intra-state" && J(intra.components) === J({ cgst: 0.0025, sgst: 0.0025 }) && intra.rate === 0.005, J(intra));
check("T2 INTER-STATE (seller Gujarat, delivery Maharashtra): IGST 0.5%",
  inter.status === "classified" && inter.supplyType === "inter-state" && J(inter.components) === J({ igst: 0.005 }) && inter.deliveryStateCode === "27", J(inter));
check("T3 intra-state in a UT without a legislature (Chandigarh): CGST 0.25% + UTGST 0.25%",
  intraUt.supplyType === "intra-state" && J(intraUt.components) === J({ cgst: 0.0025, utgst: 0.0025 }), J(intraUt));
const reviews = {
  missingGst: tc.classifyTcs(tc.sellerGstEvidence(null), dOk),
  unapproved: tc.classifyTcs(pending, dOk),
  invalid: tc.classifyTcs(badCodes[0], dOk),
  mismatch: tc.classifyTcs(mismatch, dOk),
  unregistered: tc.classifyTcs(unreg, dOk),
  composition: tc.classifyTcs(tc.sellerGstEvidence(vendor("24AAAAA0000A1Z5", {}, { gstStatus: "COMPOSITION" })), dOk),
  noDelivery: tc.classifyTcs(evGJ, dMissing[0]),
  badDelivery: tc.classifyTcs(evGJ, dUnknown),
};
check("T4 MISSING / UNAPPROVED / INVALID / INCONSISTENT seller GST evidence and MISSING / UNRECOGNISED delivery state are never classified: pending-review with the reason, no tax heads",
  Object.values(reviews).every((c) => c.status === "pending-review" && c.components === null && c.supplyType === null) &&
    reviews.missingGst.reason === "seller-gst-missing" && reviews.unapproved.reason === "seller-gst-not-approved" &&
    reviews.invalid.reason === "seller-gstin-invalid" && reviews.mismatch.reason === "seller-state-mismatch" &&
    reviews.unregistered.reason === "seller-unregistered" && reviews.composition.reason === "seller-composition" &&
    reviews.noDelivery.reason === "delivery-state-missing" && reviews.badDelivery.reason === "delivery-state-unrecognised",
  J(Object.fromEntries(Object.entries(reviews).map(([k, v]) => [k, v.reason]))));
const tampered = [
  { ...intra, rate: 0.01 }, { ...intra, components: { cgst: 0.0025, igst: 0.005 } }, { ...intra, components: { cgst: 0.005, sgst: 0.0025 } },
  { ...inter, supplyType: "intra-state" }, { status: "classified" }, null, "classified",
];
check("T5 a stored classification is RE-VALIDATED before money is computed: altered rates, mixed heads or supply type -> rejected",
  tampered.every((t) => tc.readTcsClassification(t) === null) && tc.readTcsClassification(intra)?.supplyType === "intra-state" &&
    tc.readTcsClassification(reviews.noDelivery)?.status === "pending-review");

// ---------------- amounts: base excludes product GST, fixed 0.5%, rounding ----------------
const rates = [0, 5, 18, 40];
const perRate = rates.map((r) => {
  const line = st.computeLineTaxSnapshot(1000 * (1 + r / 100), 1, r, "9405"); // taxable ₹1000 at every rate
  const order = { taxSnapshot: { items: [{ vendorId: "v1", qty: 1, ...line }] } };
  const base = Math.round(line.grossValue * sc.preGstFactor(order, "v1")! * 100) / 100;
  return { r, gross: line.grossValue, base, intra: tc.tcsComponentsOn(base, intra.components!), inter: tc.tcsComponentsOn(base, inter.components!) };
});
check("M1 product GST rates 0% / 5% / 18% / 40% do NOT alter the TCS rate: each line's taxable value ₹1000 (gross 1000 / 1050 / 1180 / 1400) -> TCS ₹5.00 (CGST 2.50 + SGST 2.50, or IGST 5.00); the base EXCLUDES product GST (never 0.5% of the gross)",
  perRate.every((p) => p.base === 1000 && p.intra.amount === 5 && p.intra.components.cgst === 2.5 && p.intra.components.sgst === 2.5 &&
    p.inter.amount === 5 && p.inter.components.igst === 5), J(perRate.map((p) => [p.r, p.gross, p.base, p.intra.amount, p.inter.amount])));
const r1 = tc.tcsComponentsOn(846.61, intra.components!);
const r2 = tc.tcsComponentsOn(846.61, inter.components!);
const r3 = tc.tcsComponentsOn(0.01, intra.components!);
check("M2 ROUNDING to the paisa per head, total = sum of heads: base ₹846.61 -> CGST 2.12 + SGST 2.12 = 4.24 (intra), IGST 4.23 (inter); a ₹0.01 base -> 0",
  r1.components.cgst === 2.12 && r1.components.sgst === 2.12 && r1.amount === 4.24 && r2.components.igst === 4.23 && r2.amount === 4.23 && r3.amount === 0,
  J({ r1, r2, r3 }));
let recon = true;
for (let i = 0; i < 2000; i++) {
  const base = Math.round(Math.random() * 500000) / 100;
  for (const c of [intra, inter, intraUt]) {
    const t = tc.tcsComponentsOn(base, c.components!);
    const sum = Math.round(Object.values(t.components).reduce((a, b) => a + (b ?? 0), 0) * 100) / 100;
    if (sum !== t.amount || Math.abs(t.amount - base * 0.005) > 0.011) recon = false;
  }
}
check("M3 LEDGER RECONCILIATION: on 2000 random bases the components always add up exactly to the recorded TCS, within a paisa of 0.5%", recon);
check("M4 the head rates always total the fixed 0.5%", tc.TCS_CGST_RATE + tc.TCS_SGST_RATE === tc.TCS_TOTAL_RATE && tc.TCS_IGST_RATE === tc.TCS_TOTAL_RATE && tc.TCS_TOTAL_RATE === sc.TCS_RATE);

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
