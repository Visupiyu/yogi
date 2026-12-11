/*
 * Plain-Node unit test (no emulator, no network) — Combo private tax record
 * integrity for SELLER EDITS (PR #23 follow-up).
 *
 * A productTaxPrivate record is read in one of three states:
 *   absent     no document  -> the legacy compatibility policy
 *   valid      exactly the shape the writers produce
 *   malformed  exists but incomplete / mistyped -> every edit refused (409)
 * A malformed record is never treated as absent, never repaired, never filled
 * in from defaults or legacy public fields.
 *
 * Proves it on lib/products/comboTax (classifyStoredProductTax), the shared
 * planner (lib/products/sellerProductUpdate planSellerProductEdit) and the
 * Bulk Edit row decision (lib/products/bulkEditServer decideEditRow).
 *
 * Run:  npm test -- combo-tax-integrity-helper
 */
const ct = await import("../../../lib/products/comboTax.ts");
const { planSellerProductEdit } = await import("../../../lib/products/sellerProductUpdate.ts");
const { decideEditRow, productVersion } = await import("../../../lib/products/bulkEditServer.ts");
const { Timestamp } = await import("firebase-admin/firestore");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}`}`);
}
const J = (v: unknown) => JSON.stringify(v);

const A = "seller_cti_a";
const ID1 = "i_00000000000000a1";
const ID2 = "i_00000000000000a2";
const T = Timestamp.fromMillis(1_700_000_000_000);

const valid = () => ({
  vendorId: A,
  combo: { hsn: "6204", gstRate: 5 },
  items: {
    [ID1]: { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T },
    [ID2]: { hsn: "62034200", gstRate: 12, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T },
  },
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T },
  updatedAt: T,
});
type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const mutate = (f: (d: Doc) => void) => { const d: Doc = valid(); f(d); return d; };

// ---- 1. absent / valid ----
check("1  no document -> absent (legacy compatibility policy)",
  ct.classifyStoredProductTax(false, undefined).state === "absent");
const v = ct.classifyStoredProductTax(true, valid());
check("2  a complete, correctly typed document -> valid, read unchanged",
  v.state === "valid" && J((v as { doc: unknown }).doc) === J(ct.parseProductTaxPrivate(valid())), J(v));
check("3  valid shapes the writers produce: no comboTaxReview; no items; an undeclared Combo HSN (\"\"); rate 0",
  ct.classifyStoredProductTax(true, mutate((d) => { delete d.comboTaxReview; })).state === "valid" &&
  ct.classifyStoredProductTax(true, mutate((d) => { d.items = {}; })).state === "valid" &&
  ct.classifyStoredProductTax(true, mutate((d) => { d.combo.hsn = ""; })).state === "valid" &&
  ct.classifyStoredProductTax(true, mutate((d) => { d.combo.gstRate = 0; d.items[ID1].gstRate = 0; })).state === "valid");

// ---- 2. malformed: every required field, every type ----
const malformedCases: [string, unknown][] = [
  ["document exists with no data", undefined],
  ["empty document", {}],
  ["missing vendorId", mutate((d) => { delete d.vendorId; })],
  ["empty vendorId", mutate((d) => { d.vendorId = ""; })],
  ["numeric vendorId", mutate((d) => { d.vendorId = 42; })],
  ["missing combo", mutate((d) => { delete d.combo; })],
  ["combo not a map", mutate((d) => { d.combo = "6204"; })],
  ["missing Combo HSN", mutate((d) => { delete d.combo.hsn; })],
  ["numeric Combo HSN", mutate((d) => { d.combo.hsn = 6204; })],
  ["null Combo HSN", mutate((d) => { d.combo.hsn = null; })],
  ["untrimmed Combo HSN (writers store it trimmed)", mutate((d) => { d.combo.hsn = " 6204 "; })],
  ["missing Combo GST rate", mutate((d) => { delete d.combo.gstRate; })],
  ["null Combo GST rate", mutate((d) => { d.combo.gstRate = null; })],
  ["unsupported Combo GST rate 7", mutate((d) => { d.combo.gstRate = 7; })],
  ["string Combo GST rate \"5\"", mutate((d) => { d.combo.gstRate = "5"; })],
  ["NaN Combo GST rate", mutate((d) => { d.combo.gstRate = NaN; })],
  ["missing items", mutate((d) => { delete d.items; })],
  ["items is an array", mutate((d) => { d.items = [d.items[ID1]]; })],
  ["items is null", mutate((d) => { d.items = null; })],
  ["item key not a minted id", mutate((d) => { d.items["0"] = d.items[ID1]; delete d.items[ID1]; })],
  ["item declaration not a map", mutate((d) => { d.items[ID1] = "6204"; })],
  ["item HSN of 2 digits", mutate((d) => { d.items[ID1].hsn = "62"; })],
  ["numeric item HSN", mutate((d) => { d.items[ID1].hsn = 6204; })],
  ["missing item HSN", mutate((d) => { delete d.items[ID1].hsn; })],
  ["unsupported item GST rate", mutate((d) => { d.items[ID1].gstRate = 7; })],
  ["missing item GST rate", mutate((d) => { delete d.items[ID1].gstRate; })],
  ["missing item status", mutate((d) => { delete d.items[ID1].taxClassificationStatus; })],
  ["missing item statusUpdatedAt", mutate((d) => { delete d.items[ID1].statusUpdatedAt; })],
  ["unknown item key", mutate((d) => { d.items[ID1].note = "x"; })],
  ["comboTaxReview not a map", mutate((d) => { d.comboTaxReview = "UNVERIFIED"; })],
  ["comboTaxReview without status", mutate((d) => { delete d.comboTaxReview.status; })],
  ["missing updatedAt", mutate((d) => { delete d.updatedAt; })],
  ["unknown top-level key", mutate((d) => { d.legacy = true; })],
];
const wrong = malformedCases.filter(([, data]) => ct.classifyStoredProductTax(true, data).state !== "malformed").map(([n]) => n);
check(`4  every malformed / incomplete document (${malformedCases.length} cases) -> malformed`, wrong.length === 0, wrong.join("; "));

// The gap this closes: the tolerant reader turns the same documents into a
// "record" with defaults (vendorId "", hsn "", gstRate null, dropped items).
const tolerantAccepted = malformedCases.filter(([, data]) => ct.parseProductTaxPrivate(data) !== null).length;
check("5  (gap) the tolerant read-only parser still yields a defaulted record for most of them — never used for edits",
  tolerantAccepted >= malformedCases.length - 2, `${tolerantAccepted}/${malformedCases.length}`);

// ---- 3. the shared planner ----
const combo = (extra: Record<string, unknown> = {}) => ({
  vendorId: A, listingType: "set", title: "Combo", approvalStatus: "approved", approved: true, active: true,
  mrp: 999, sellingPrice: 799, stock: 10, discount: 20, variants: [],
  categoryId: "FASHION", subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS",
  setContents: [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }], ...extra,
});
const ctx = (state: "absent" | "valid" | "malformed" | "not-combo", doc: unknown = null) =>
  ({ sellerUid: A, now: T, storedTax: doc as never, storedTaxState: state });
const LEGACY = { hsn: "6204", gstRate: 5, gstPercent: 5 };

const pm = planSellerProductEdit(combo(LEGACY), { stock: 11 }, ctx("malformed"));
check("6  planner: malformed record -> 409 COMBO_TAX_NEEDS_REVIEW, generic message, no values",
  !pm.ok && pm.status === 409 && pm.code === "COMBO_TAX_NEEDS_REVIEW" && pm.error === ct.COMBO_TAX_NEEDS_REVIEW_MESSAGE &&
  !/6204|5%/.test(pm.error), J(pm));
const pmNoop = planSellerProductEdit(combo(LEGACY), {}, ctx("malformed"));
check("7  planner: malformed record refuses even an edit that changes nothing (no updatedAt / legacy-field write)",
  !pmNoop.ok && pmNoop.status === 409, J(pmNoop));
const pn = planSellerProductEdit(combo(LEGACY), { stock: 11 }, ctx("not-combo"));
check("8  planner: a Combo with a context that never read its record -> 409 (never planned blind)",
  !pn.ok && pn.status === 409, J(pn));
const pa = planSellerProductEdit(combo(LEGACY), { stock: 11 }, ctx("absent"));
check("9  planner: absent record + consistent legacy public copy -> allowed; legacy moved to a new private record",
  pa.ok && J(pa.combo?.legacyPublicTaxFields) === J(["hsn", "gstRate", "gstPercent"]) &&
  pa.combo?.taxDoc?.vendorId === A && pa.combo?.taxDoc?.combo.hsn === "6204" && pa.combo?.taxDoc?.combo.gstRate === 5, J(pa));
const vdoc = (v as { doc: unknown }).doc;
const pv = planSellerProductEdit(combo(), { stock: 11 }, ctx("valid", vdoc));
check("10 planner: valid record, no legacy public fields -> allowed; private record not rewritten for a stock edit",
  pv.ok && pv.changes.stock === 11 && pv.combo?.taxDoc === null && J(pv.combo?.legacyPublicTaxFields) === "[]", J(pv));
const otherDoc = ct.parseProductTaxPrivate(mutate((d) => { d.vendorId = "seller_cti_b"; }));
const pw = planSellerProductEdit(combo(), { stock: 11 }, ctx("valid", otherDoc));
check("11 planner: valid record of ANOTHER seller -> 409", !pw.ok && pw.status === 409 && pw.code === "COMBO_TAX_NEEDS_REVIEW", J(pw));
const pc = planSellerProductEdit(combo({ gstRate: 12 }), { stock: 11 }, ctx("valid", vdoc));
check("12 planner: legacy public rate conflicting with the private record -> 409", !pc.ok && pc.status === 409, J(pc));

// ---- 4. Bulk Edit row decision ----
const p = combo(LEGACY);
const version = productVersion(p);
const dm = decideEditRow(p, { stock: 11 }, version, ctx("malformed") as never);
check("13 bulk row: malformed record -> error with the generic message",
  dm.status === "error" && J(dm.errors) === J([ct.COMBO_TAX_NEEDS_REVIEW_MESSAGE]), J(dm));
const dmSame = decideEditRow(p, { hsn: "6204", gstRate: 5 }, version, ctx("malformed") as never);
check("14 bulk row: malformed record is refused BEFORE comparison (re-sent legacy values are not \"unchanged\")",
  dmSame.status === "error", J(dmSame));
const da = decideEditRow(p, { hsn: "6204", gstRate: 5 }, version, ctx("absent") as never);
check("15 bulk row: absent record compares with the legacy copy as before (re-sent values -> unchanged)",
  da.status === "unchanged", J(da));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
