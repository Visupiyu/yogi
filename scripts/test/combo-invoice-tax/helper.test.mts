/*
 * Plain-Node unit test (no emulator, no network) — Combo INVOICE tax
 * integrity (PR #23 follow-up).
 *
 * lib/products/comboTax resolveComboInvoiceTax resolves the Combo-level GST
 * rate / HSN confirm-order freezes into the invoice tax snapshot as an
 * explicit success or refusal — never a 0% default:
 *   private record exists  strictly valid, the product's own seller, no
 *                          conflicting legacy public copy -> its rate;
 *                          anything else -> refused (never a legacy fallback)
 *   private record absent  a supported legacy public gstRate (consistent
 *                          gstPercent / hsn) -> that rate; else refused
 * A single product's invoiceTaxOf is unchanged; invoiceTaxOf refuses a Combo.
 * Seller display helpers show "Tax details need review by YOMICO." instead of
 * a damaged record's values.
 *
 * Run:  npm test -- combo-invoice-tax-helper
 */
const ct = await import("../../../lib/products/comboTax.ts");
const { GST_RATE_OPTIONS } = await import("../../../lib/tax/gstRates.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}`}`);
}
const J = (v: unknown) => JSON.stringify(v);

const V = "seller_cit_a";
const ID1 = "i_00000000000000c1";
const ID2 = "i_00000000000000c2";
const T = { _seconds: 1_700_000_000, _nanoseconds: 0 };

type Doc = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const validTax = (): Doc => ({
  vendorId: V,
  combo: { hsn: "6204", gstRate: 12 },
  items: {
    [ID1]: { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T },
    [ID2]: { hsn: "62034200", gstRate: 12, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T },
  },
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T },
  updatedAt: T,
});
const mutate = (f: (d: Doc) => void) => { const d = validTax(); f(d); return d; };
const combo = (extra: Record<string, unknown> = {}): Doc => ({
  listingType: "set", vendorId: V, title: "Combo",
  setContents: [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }], ...extra,
});
const LEGACY = { hsn: "6204", gstRate: 12, gstPercent: 12 };
const resolve = ct.resolveComboInvoiceTax;
const refused = (r: unknown) => !!r && (r as { ok?: unknown }).ok === false && !("gstRate" in (r as object)) && !("hsn" in (r as object));

// ---- 1. private record exists and is valid ----
check("1  valid private record -> ok, its Combo-level rate / HSN (source private)",
  J(resolve(combo(), true, validTax())) === J({ ok: true, gstRate: 12, hsn: "6204", source: "private" }), J(resolve(combo(), true, validTax())));
check("2  valid private record + a CONSISTENT legacy public copy -> ok, the private values",
  J(resolve(combo(LEGACY), true, validTax())) === J({ ok: true, gstRate: 12, hsn: "6204", source: "private" }));
check("3  valid shapes the writers produce: no items, no comboTaxReview, rate 0 -> ok (rate 0 is a declared, supported slab); an UNDECLARED Combo HSN (\"\") is never invoiced -> refused \"no-hsn\"",
  J(resolve(combo(), true, mutate((d) => { d.combo.hsn = ""; }))) === J({ ok: false, reason: "no-hsn" }) &&
  resolve(combo(), true, mutate((d) => { d.items = {}; })).ok === true &&
  resolve(combo(), true, mutate((d) => { delete d.comboTaxReview; })).ok === true &&
  J(resolve(combo(), true, mutate((d) => { d.combo.gstRate = 0; }))) === J({ ok: true, gstRate: 0, hsn: "6204", source: "private" }));

// ---- 2. private record exists but is malformed: the same 33 categories as combo-tax-integrity-helper ----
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
  ["untrimmed Combo HSN", mutate((d) => { d.combo.hsn = " 6204 "; })],
  ["missing Combo GST rate", mutate((d) => { delete d.combo.gstRate; })],
  ["null Combo GST rate", mutate((d) => { d.combo.gstRate = null; })],
  ["unsupported Combo GST rate 7", mutate((d) => { d.combo.gstRate = 7; })],
  ["string Combo GST rate \"12\"", mutate((d) => { d.combo.gstRate = "12"; })],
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
const notMalformed = malformedCases
  .map(([n, data]) => [n, resolve(combo(), true, data)] as const)
  .filter(([, r]) => !(refused(r) && (r as { reason: string }).reason === "malformed"))
  .map(([n, r]) => `${n}: ${J(r)}`);
check(`4  every malformed private record (${malformedCases.length} categories) -> refused "malformed", no rate / HSN in the result`,
  malformedCases.length === 33 && notMalformed.length === 0, notMalformed.join("; "));
const fellBack = malformedCases
  .filter(([, data]) => !refused(resolve(combo(LEGACY), true, data)))
  .map(([n]) => n);
check("5  a malformed private record is refused EVEN WHEN a valid legacy public copy exists — never a legacy fallback",
  fellBack.length === 0, fellBack.join("; "));

// ---- 3. seller and conflicts ----
check("6  private record of ANOTHER seller -> refused \"vendor\"",
  J(resolve(combo(), true, mutate((d) => { d.vendorId = "seller_cit_b"; }))) === J({ ok: false, reason: "vendor" }));
check("7  product with no vendorId (valid private record) -> refused \"vendor\"",
  J(resolve(combo({ vendorId: undefined }), true, validTax())) === J({ ok: false, reason: "vendor" }));
const conflicts = {
  hsn: resolve(combo({ hsn: "6203" }), true, validTax()),
  gstRate: resolve(combo({ gstRate: 5 }), true, validTax()),
  gstPercent: resolve(combo({ gstRate: 12, gstPercent: 5 }), true, validTax()),
};
check("8  a legacy public HSN / gstRate / gstPercent conflicting with the private record -> refused \"conflict\"",
  Object.values(conflicts).every((r) => J(r) === J({ ok: false, reason: "conflict" })), J(conflicts));
check("9  a legacy public value of the wrong type next to a valid private record -> refused \"unresolved\"",
  J(resolve(combo({ hsn: 6204 }), true, validTax())) === J({ ok: false, reason: "unresolved" }) &&
  J(resolve(combo({ gstRate: "12" }), true, validTax())) === J({ ok: false, reason: "unresolved" }));

// ---- 4. private record absent: the legacy compatibility policy ----
check("10 no private record + supported legacy gstRate (consistent gstPercent, untrimmed hsn) -> ok, the legacy rate, hsn trimmed (source legacy)",
  J(resolve(combo({ hsn: " 6204 ", gstRate: 5, gstPercent: 5 }), false, undefined)) === J({ ok: true, gstRate: 5, hsn: "6204", source: "legacy" }));
check("11 no private record + legacy gstRate with a valid legacy HSN (no gstPercent) -> ok; legacy 0 is a declared supported slab -> ok 0; a legacy rate with NO HSN -> refused \"no-hsn\" (never an invoice without HSN)",
  J(resolve(combo({ gstRate: 18, hsn: "6204" }), false, undefined)) === J({ ok: true, gstRate: 18, hsn: "6204", source: "legacy" }) &&
  J(resolve(combo({ gstRate: 0, hsn: "6204" }), false, undefined)) === J({ ok: true, gstRate: 0, hsn: "6204", source: "legacy" }) &&
  J(resolve(combo({ gstRate: 18 }), false, undefined)) === J({ ok: false, reason: "no-hsn" }));
const badLegacy: [string, Record<string, unknown>, string][] = [
  ["missing gstRate", {}, "no-rate"],
  ["hsn only", { hsn: "6204" }, "no-rate"],
  ["unsupported 7", { gstRate: 7 }, "no-rate"],
  ["negative -5", { gstRate: -5 }, "no-rate"],
  ["fractional 5.5", { gstRate: 5.5 }, "no-rate"],
  ["string \"5\"", { gstRate: "5" }, "unresolved"],
  ["NaN", { gstRate: NaN }, "unresolved"],
  ["Infinity", { gstRate: Infinity }, "unresolved"],
  ["-Infinity", { gstRate: -Infinity }, "unresolved"],
  ["null", { gstRate: null }, "unresolved"],
  ["gstPercent only", { gstPercent: 5 }, "unresolved"],
  ["gstPercent disagrees", { gstRate: 5, gstPercent: 12 }, "conflict"],
  ["gstPercent a string", { gstRate: 5, gstPercent: "5" }, "unresolved"],
  ["numeric hsn", { gstRate: 5, hsn: 6204 }, "unresolved"],
];
const badLegacyWrong = badLegacy
  .map(([n, extra, reason]) => [n, reason, resolve(combo(extra), false, undefined)] as const)
  .filter(([, reason, r]) => !(refused(r) && (r as { reason: string }).reason === reason))
  .map(([n, reason, r]) => `${n}: want ${reason}, got ${J(r)}`);
check(`12 no private record + missing / unsupported / negative / string / NaN / infinite / null legacy rate, or an inconsistent legacy copy (${badLegacy.length} cases) -> refused with the expected reason, never 0%`,
  badLegacyWrong.length === 0, badLegacyWrong.join("; "));

// ---- 5. unsupported rates are never valid invoice tax ----
const unsupported = [7, 3, 15, 100, -5, 5.5, 0.1, 1e9];
const leaked = unsupported.flatMap((rate) => [
  [`private ${rate}`, resolve(combo(), true, mutate((d) => { d.combo.gstRate = rate; }))],
  [`legacy ${rate}`, resolve(combo({ gstRate: rate }), false, undefined)],
] as const).filter(([, r]) => r.ok).map(([n]) => n);
const everySupportedOk = GST_RATE_OPTIONS.every((rate: number) =>
  J(resolve(combo(), true, mutate((d) => { d.combo.gstRate = rate; }))) === J({ ok: true, gstRate: rate, hsn: "6204", source: "private" }) &&
  J(resolve(combo({ gstRate: rate, hsn: "6204" }), false, undefined)) === J({ ok: true, gstRate: rate, hsn: "6204", source: "legacy" }));
check("13 an unsupported rate is never resolved (private or legacy); every supported slab resolves to itself",
  leaked.length === 0 && everySupportedOk, `leaked=${leaked.join(",")} supportedOk=${everySupportedOk}`);
check("14 a non-Combo product is never resolved here -> refused \"not-combo\"",
  J(resolve({ vendorId: V, gstRate: 18 }, false, undefined)) === J({ ok: false, reason: "not-combo" }) &&
  J(resolve(null, false, undefined)) === J({ ok: false, reason: "not-combo" }));

// ---- 6. single products: invoiceTaxOf exactly as before; a Combo is refused ----
const singles = {
  normal: ct.invoiceTaxOf({ gstRate: 18, hsn: "9405" }),
  strayPrivate: ct.invoiceTaxOf({ gstRate: 18, hsn: "9405" }, validTax()),
  noRate: ct.invoiceTaxOf({ hsn: "9405" }),
  stringRate: ct.invoiceTaxOf({ gstRate: "18", hsn: 9405 }),
  missingProduct: ct.invoiceTaxOf({}),
};
check("15 single product invoice tax unchanged: own public rate / HSN; a stray private record ignored; no rate -> 0; \"18\" -> 18; non-string hsn -> \"\"; a missing product -> 0 / \"\"",
  J(singles) === J({
    normal: { gstRate: 18, hsn: "9405" }, strayPrivate: { gstRate: 18, hsn: "9405" }, noRate: { gstRate: 0, hsn: "9405" },
    stringRate: { gstRate: 18, hsn: "" }, missingProduct: { gstRate: 0, hsn: "" },
  }), J(singles));
const throwsFor = (p: unknown) => { try { ct.invoiceTaxOf(p, null); return false; } catch { return true; } };
check("16 invoiceTaxOf refuses (throws for) a Combo — with or without a legacy rate — so no Combo can be priced at a 0% fallback",
  throwsFor(combo()) && throwsFor(combo(LEGACY)));

// ---- 7. seller display ----
const malformedDoc = mutate((d) => { delete d.combo.gstRate; });
const dBad = ct.comboTaxDisplayOf(combo(LEGACY), malformedDoc);
const dUnsupported = ct.comboTaxDisplayOf(combo(), mutate((d) => { d.combo.gstRate = 7; }));
check("17 view: a readable but malformed record -> needsReview, every value \"Needs review\" — no %, no 0%, no legacy copy, no incomplete value",
  dBad.needsReview === true && dBad.combo.hsn === "Needs review" && dBad.combo.gstRate === "Needs review" &&
  dBad.items.length === 2 && dBad.items.every((i) => i.hsn === "Needs review" && i.gstRate === "Needs review") &&
  !J(dBad).includes("%") && !J(dBad).includes("6204") && dUnsupported.needsReview === true && !J(dUnsupported).includes("7%"),
  J({ dBad, dUnsupported }));
const dValid = ct.comboTaxDisplayOf(combo(), validTax());
check("18 view: a valid record is shown normally (needsReview false)",
  dValid.needsReview === false && J(dValid.combo) === J({ hsn: "6204", gstRate: "12%" }) &&
  J(dValid.items.map((i) => [i.hsn, i.gstRate])) === J([["6204", "5%"], ["62034200", "12%"]]), J(dValid));
const dAbsent = ct.comboTaxDisplayOf(combo({ hsn: "6204", gstRate: 5 }), null);
const dAbsentNone = ct.comboTaxDisplayOf(combo(), null);
check("19 view: an ABSENT record keeps the legacy display (legacy copy, else \"Not declared\" — never 0%)",
  dAbsent.needsReview === false && J(dAbsent.combo) === J({ hsn: "6204", gstRate: "5%" }) &&
  dAbsentNone.needsReview === false && J(dAbsentNone.combo) === J({ hsn: "Not declared", gstRate: "Not declared" }),
  J({ dAbsent, dAbsentNone }));
const eBad = ct.comboEditorView(combo(LEGACY), mutate((d) => { d.combo.gstRate = 7; })) as Doc;
check("20 edit form: a malformed record shows NO declaration — Combo HSN \"\", no gstRate, items without hsn / gstRate (not the legacy copy, not 0)",
  eBad.hsn === "" && !("gstRate" in eBad) &&
  eBad.setContents.every((i: Doc) => !("hsn" in i) && !("gstRate" in i)), J(eBad));
const eValid = ct.comboEditorView(combo(), validTax()) as Doc;
const eAbsent = ct.comboEditorView(combo({ hsn: "6204", gstRate: 5 }), null) as Doc;
check("21 edit form: a valid record is merged back normally; an absent record keeps the legacy values",
  eValid.hsn === "6204" && eValid.gstRate === 12 && J(eValid.setContents.map((i: Doc) => [i.hsn, i.gstRate])) === J([["6204", 5], ["62034200", 12]]) &&
  eAbsent.hsn === "6204" && eAbsent.gstRate === 5, J({ eValid, eAbsent }));
check("22 comboTaxRecordNeedsReview: true only for a Combo whose READ record is malformed (valid, absent and single products -> false)",
  ct.comboTaxRecordNeedsReview(combo(), malformedDoc) === true && ct.comboTaxRecordNeedsReview(combo(), {}) === true &&
  ct.comboTaxRecordNeedsReview(combo(), validTax()) === false && ct.comboTaxRecordNeedsReview(combo(LEGACY), null) === false &&
  ct.comboTaxRecordNeedsReview({ gstRate: 18 }, malformedDoc) === false);
check("23 the seller-facing text is exactly \"Tax details need review by YOMICO.\"",
  ct.COMBO_TAX_RECORD_NEEDS_REVIEW_TEXT === "Tax details need review by YOMICO.");

// ---- 8. seller page reads: found / confirmed missing / permission-denied / other failure ----
const fakeSnap = (exists: boolean, data?: unknown) => async () => ({ exists: () => exists, data: () => data });
const rejectWith = (code?: string) => async () => { throw Object.assign(new Error("read failed"), code ? { code } : {}); };
const reads = {
  valid: await ct.readSellerComboTax(fakeSnap(true, validTax())),
  malformed: await ct.readSellerComboTax(fakeSnap(true, malformedDoc)),
  missing: await ct.readSellerComboTax(fakeSnap(false)),
  denied: await ct.readSellerComboTax(rejectWith("permission-denied")),
  offline: await ct.readSellerComboTax(rejectWith("unavailable")),
  noCode: await ct.readSellerComboTax(rejectWith()),
};
check("24 readSellerComboTax classifies: exists -> found (with data); exists() false -> missing; permission-denied -> unavailable; any other error (with or without a code) -> failed; never throws",
  reads.valid.kind === "found" && J((reads.valid as { data: unknown }).data) === J(validTax()) && reads.malformed.kind === "found" &&
  reads.missing.kind === "missing" && reads.denied.kind === "unavailable" && reads.offline.kind === "failed" && reads.noCode.kind === "failed",
  J(Object.fromEntries(Object.entries(reads).map(([k, v]) => [k, v.kind]))));

const LEGACY5 = { hsn: "6204", gstRate: 5, gstPercent: 5 };
const vR = ct.comboTaxDisplayForRead(combo(), reads.valid);
const mR = ct.comboTaxDisplayForRead(combo(LEGACY5), reads.malformed);
const xR = ct.comboTaxDisplayForRead(combo(LEGACY5), reads.missing);
const dR = ct.comboTaxDisplayForRead(combo(LEGACY5), reads.denied);
const fR = ct.comboTaxDisplayForRead(combo(LEGACY5), reads.offline);
check("25 view, valid private record: shown normally (12% / 6204, items 5% / 12%), no notice",
  !vR.needsReview && !vR.unavailable && !vR.loadFailed && J(vR.combo) === J({ hsn: "6204", gstRate: "12%" }) &&
  J(vR.items.map((i) => i.gstRate)) === J(["5%", "12%"]), J(vR));
check("26 view, readable but malformed record: the damaged-record notice, no values (legacy copy not used)",
  mR.needsReview && !mR.unavailable && !mR.loadFailed && !J(mR).includes("%") && !J(mR).includes("6204"), J(mR));
check("27 view, CONFIRMED missing record + valid legacy copy: legacy compatibility display kept (5% / 6204), no notice",
  !xR.needsReview && !xR.unavailable && !xR.loadFailed && J(xR.combo) === J({ hsn: "6204", gstRate: "5%" }), J(xR));
check("28 view, permission-denied read: the \"unavailable\" notice; the legacy public GST / HSN are NOT shown (no %, no 6204, no 0)",
  dR.unavailable && !dR.needsReview && !dR.loadFailed && !J(dR).includes("%") && !J(dR).includes("6204") &&
  J(dR.combo) === J({ hsn: "Unavailable", gstRate: "Unavailable" }) && dR.items.length === 2 && dR.items.every((i) => i.gstRate === "Unavailable"), J(dR));
check("29 view, any other read failure: the load-failed notice, no values (legacy copy not shown)",
  fR.loadFailed && !fR.unavailable && !fR.needsReview && !J(fR).includes("%") && !J(fR).includes("6204"), J(fR));

const eV = ct.comboEditorViewForRead(combo(), reads.valid) as Doc;
const eM = ct.comboEditorViewForRead(combo(LEGACY5), reads.malformed) as Doc;
const eX = ct.comboEditorViewForRead(combo(LEGACY5), reads.missing) as Doc;
const eD = ct.comboEditorViewForRead(combo(LEGACY5), reads.denied) as Doc;
check("30 edit form: valid -> merged (12 / 6204); malformed -> no declaration; CONFIRMED missing -> legacy values (5 / 6204); permission-denied -> NO declaration (Combo HSN \"\", no gstRate, items without tax) — the legacy copy is not prefilled",
  eV.gstRate === 12 && eV.hsn === "6204" &&
  eM.hsn === "" && !("gstRate" in eM) &&
  eX.gstRate === 5 && eX.hsn === "6204" &&
  eD.hsn === "" && !("gstRate" in eD) && eD.setContents.every((i: Doc) => !("hsn" in i) && !("gstRate" in i)),
  J({ eV: [eV.hsn, eV.gstRate], eM: [eM.hsn, eM.gstRate], eX: [eX.hsn, eX.gstRate], eD: [eD.hsn, eD.gstRate] }));
const notices = {
  valid: ct.comboTaxEditNotice(combo(), reads.valid),
  malformed: ct.comboTaxEditNotice(combo(), reads.malformed),
  missing: ct.comboTaxEditNotice(combo(LEGACY5), reads.missing),
  denied: ct.comboTaxEditNotice(combo(LEGACY5), reads.denied),
  failed: ct.comboTaxEditNotice(combo(), reads.offline),
  single: ct.comboTaxEditNotice({ gstRate: 18 }, reads.denied),
};
check("31 edit notice: valid / confirmed missing -> none; malformed -> \"Tax details need review by YOMICO.\"; permission-denied -> \"Tax details are unavailable and need checking by YOMICO.\"; single product -> none",
  notices.valid === null && notices.missing === null && notices.single === null &&
  notices.malformed === "Tax details need review by YOMICO." &&
  notices.denied === "Tax details are unavailable and need checking by YOMICO." &&
  notices.failed === ct.COMBO_TAX_RECORD_LOAD_FAILED_TEXT, J(notices));
const singleView = ct.comboTaxDisplayForRead({ gstRate: 18, hsn: "9405" }, reads.denied);
const singleEdit = ct.comboEditorViewForRead({ gstRate: 18, hsn: "9405" }, reads.denied) as Doc;
check("32 single products are untouched by any read outcome (no Combo display; edit view returned unchanged)",
  singleView.isSet === false && singleEdit.gstRate === 18 && singleEdit.hsn === "9405");

// The pages use the classified read only (no page-level permission-denied fallback to legacy values).
const { readFileSync } = await import("node:fs");
const root = new URL("../../../", import.meta.url);
const viewSrc = readFileSync(new URL("app/seller/products/view/[id]/page.tsx", root), "utf8");
const editSrc = readFileSync(new URL("app/seller/products/edit/[id]/page.tsx", root), "utf8");
check("33 both seller pages read the record through readSellerComboTax and render through the read-aware helpers; neither handles permission-denied itself nor calls the raw comboTaxDisplayOf / comboEditorView",
  viewSrc.includes("readSellerComboTax(") && viewSrc.includes("comboTaxDisplayForRead(") && viewSrc.includes("COMBO_TAX_RECORD_UNAVAILABLE_TEXT") &&
  editSrc.includes("readSellerComboTax(") && editSrc.includes("comboEditorViewForRead(") && editSrc.includes("comboTaxEditNotice(") &&
  !viewSrc.includes('"permission-denied"') && !editSrc.includes('"permission-denied"') &&
  !viewSrc.includes("comboTaxDisplayOf(") && !editSrc.includes("comboEditorView("));

// ---- 9. Combo-level HSN: the shared item rule (4, 6 or 8 digits after trimming ASCII end spaces) ----
const VALID_HSN = ["6204", "620342", "62034200", " 6204 ", "  62034200"];
const INVALID_HSN: unknown[] = ["", "   ", "abc", "62a4", "HSN6204", "620", "62041", "6204567", "123456789", "62 04", "6204-1", "6204.0",
  "6204/", "\t6204", "6204\n", "\uFF16\uFF12\uFF10\uFF14", 6204, null, undefined, {}, ["6204"]];
const badValid = VALID_HSN.filter((h) => !ct.isValidComboHsn(h));
const badInvalid = INVALID_HSN.filter((h) => ct.isValidComboHsn(h));
check(`34 isValidComboHsn = COMBO_ITEM_HSN_PATTERN after end-trim: ${VALID_HSN.length} valid (4 / 6 / 8 digits, end spaces) accepted; ${INVALID_HSN.length} invalid (empty, letters, too short / long, embedded space, special chars, tab / newline, full-width digits, non-strings) refused`,
  badValid.length === 0 && badInvalid.length === 0 &&
  VALID_HSN.every((h) => ct.COMBO_ITEM_HSN_PATTERN.test(ct.normalizeHsn(h) as string)),
  J({ badValid, badInvalid }));

const E = { req: ct.COMBO_HSN_REQUIRED_MESSAGE, bad: ct.COMBO_HSN_INVALID_MESSAGE, type: ct.COMBO_HSN_TYPE_MESSAGE };
const createCases: [unknown, string | null][] = [
  [undefined, E.req], ["", E.req], ["   ", E.req], ["abc", E.bad], ["620", E.bad], ["123456789", E.bad], ["62 04", E.bad], ["6204-1", E.bad],
  [6204, E.type], [null, E.type], ["6204", null], [" 62034200 ", null],
];
const createWrong = createCases.filter(([v, want]) => ct.comboHsnInputError(v, null) !== want).map(([v]) => J(v));
check(`35 a NEW Combo (create): an HSN is required — absent / empty / blank refused \"required\", malformed refused, non-string refused; valid accepted (${createCases.length} cases)`,
  createWrong.length === 0, createWrong.join(", "));

const editCases: [unknown, string, string | null][] = [
  [undefined, "6204", null],        // omitted (F1): unchanged
  [undefined, "", null],            // omitted, undeclared: unchanged
  ["6204", "6204", null],           // unchanged
  [" 6204 ", "6204", null],         // unchanged after trimming
  ["", "", null],                   // an undeclared HSN re-sent unchanged (an ordinary edit of an older Combo)
  ["", "6204", E.req],              // clearing a declared HSN: refused
  ["abc", "6204", E.bad], ["62041", "", E.bad], ["62 04", "6204", E.bad],
  ["62034200", "6204", null],       // a valid change (re-review is the caller's)
  ["6203", "", null],               // declaring one on an undeclared Combo
  [6204, "6204", E.type],
];
const editWrong = editCases.filter(([v, base, want]) => ct.comboHsnInputError(v, base) !== want).map(([v, base]) => J([v, base]));
check(`36 an EDIT: omitted or unchanged (after trimming) HSN accepted — including an unchanged undeclared \"\"; clearing a declared HSN or any malformed change refused; a valid change accepted (${editCases.length} cases)`,
  editWrong.length === 0, editWrong.join(", "));
check("37 refusal texts never echo the value sent",
  ["abc", "62 04", "HSN6204"].every((v) => { const m = ct.comboHsnInputError(v, "6204") || ""; return m.length > 0 && !m.includes(v); }));

check("38 strict record check: a stored Combo HSN that is declared but not 4 / 6 / 8 digits makes the record MALFORMED (\"\" = undeclared stays well-formed)",
  !ct.isWellFormedProductTaxPrivate(mutate((d) => { d.combo.hsn = "abc"; })) &&
  !ct.isWellFormedProductTaxPrivate(mutate((d) => { d.combo.hsn = "62041"; })) &&
  !ct.isWellFormedProductTaxPrivate(mutate((d) => { d.combo.hsn = "62 04"; })) &&
  ct.isWellFormedProductTaxPrivate(mutate((d) => { d.combo.hsn = ""; })) &&
  ct.isWellFormedProductTaxPrivate(mutate((d) => { d.combo.hsn = "62034200"; })));
check("39 legacy public HSN: declared but malformed -> \"unresolved\" (never moved or invoiced); empty -> accepted as undeclared by the legacy check",
  J(ct.checkLegacyComboTax(combo({ hsn: "abc", gstRate: 5 }), null, V)) === J({ ok: false, reason: "unresolved" }) &&
  J(ct.checkLegacyComboTax(combo({ hsn: "62041", gstRate: 5 }), null, V)) === J({ ok: false, reason: "unresolved" }) &&
  J(ct.checkLegacyComboTax(combo({ hsn: "", gstRate: 5 }), null, V)) === J({ ok: true }) &&
  J(ct.checkLegacyComboTax(combo({ hsn: " 6204 ", gstRate: 5 }), null, V)) === J({ ok: true }));
const hsnInvoice = {
  privateBad: resolve(combo(), true, mutate((d) => { d.combo.hsn = "abc"; })),
  privateEmpty: resolve(combo(), true, mutate((d) => { d.combo.hsn = ""; })),
  privateBadLegacyOk: resolve(combo({ hsn: "6204", gstRate: 12 }), true, mutate((d) => { d.combo.hsn = "62a4"; })),
  legacyBad: resolve(combo({ hsn: "abc", gstRate: 5 }), false, undefined),
  legacyEmpty: resolve(combo({ hsn: "", gstRate: 5 }), false, undefined),
  legacyBlank: resolve(combo({ hsn: "   ", gstRate: 5 }), false, undefined),
};
check("40 invoice: an invalid or missing Combo HSN is NEVER resolved — private malformed -> \"malformed\" (no legacy fallback), private / legacy undeclared -> \"no-hsn\", legacy malformed -> \"unresolved\"; no rate or HSN leaked",
  J(hsnInvoice.privateBad) === J({ ok: false, reason: "malformed" }) && J(hsnInvoice.privateBadLegacyOk) === J({ ok: false, reason: "malformed" }) &&
  J(hsnInvoice.privateEmpty) === J({ ok: false, reason: "no-hsn" }) && J(hsnInvoice.legacyEmpty) === J({ ok: false, reason: "no-hsn" }) &&
  J(hsnInvoice.legacyBlank) === J({ ok: false, reason: "no-hsn" }) && J(hsnInvoice.legacyBad) === J({ ok: false, reason: "unresolved" }) &&
  Object.values(hsnInvoice).every(refused), J(hsnInvoice));
const appr = {
  validPrivate: ct.comboHsnApprovalError(combo(), true, validTax()),
  emptyPrivate: ct.comboHsnApprovalError(combo(), true, mutate((d) => { d.combo.hsn = ""; })),
  badPrivateGoodLegacy: ct.comboHsnApprovalError(combo({ hsn: "6204" }), true, mutate((d) => { d.combo.hsn = "abc"; })),
  validLegacy: ct.comboHsnApprovalError(combo({ hsn: " 6204 " }), false, undefined),
  noLegacy: ct.comboHsnApprovalError(combo(), false, undefined),
  badLegacy: ct.comboHsnApprovalError(combo({ hsn: "abc" }), false, undefined),
  single: ct.comboHsnApprovalError({ listingType: "single", hsn: "abc" }, false, undefined),
  singleNoType: ct.comboHsnApprovalError({ hsn: "" }, false, undefined),
};
check("41 approval: a Combo needs a valid Combo HSN from its authoritative source (valid private / valid legacy -> allowed; undeclared, malformed private even beside a valid legacy copy, missing or malformed legacy -> refused, text without the value); single products never checked",
  appr.validPrivate === null && appr.validLegacy === null && appr.single === null && appr.singleNoType === null &&
  [appr.emptyPrivate, appr.badPrivateGoodLegacy, appr.noLegacy, appr.badLegacy].every((m) => m === ct.COMBO_HSN_APPROVAL_MESSAGE) &&
  !ct.COMBO_HSN_APPROVAL_MESSAGE.includes("abc") && /does not|seller/i.test(ct.COMBO_HSN_APPROVAL_MESSAGE), J(appr));
check("42 single products: invoiceTaxOf is unchanged (own rate / HSN as stored, no HSN format check; no rate -> 0%)",
  J(ct.invoiceTaxOf({ gstRate: 18, hsn: "9405" })) === J({ gstRate: 18, hsn: "9405" }) &&
  J(ct.invoiceTaxOf({ gstRate: 5, hsn: "abc" })) === J({ gstRate: 5, hsn: "abc" }) &&
  J(ct.invoiceTaxOf({})) === J({ gstRate: 0, hsn: "" }));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
