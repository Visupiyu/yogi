/*
 * Plain-Node unit test (no emulator) — Set Products P3 form / display logic:
 * lib/products/setContentsForm.ts and the draft isolation in
 * lib/products/lastUpload.ts.
 *
 * Proves: editor rows convert to exactly the API payload (digit quantities
 * become numbers, anything else is left for the validator to report, empty
 * descriptions are omitted); the form's pre-submit check reports EXACTLY the
 * server validator's errors; contents an edit did not touch are passed
 * through verbatim and not re-checked (the P1 unchanged-contents rule); a
 * single product payload never carries listingType / setContents; the
 * display helper tolerates any stored shape; last-upload drafts never carry
 * set fields, on save or on load.
 *
 * Run:  npm test -- set-products-ui-helper
 */
const form = await import("../../../lib/products/setContentsForm.ts");
const { validateSetContentsInput } = await import("../../../lib/products/setContents.ts");
const lastUpload = await import("../../../lib/products/lastUpload.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}
const cp = (...c: number[]) => String.fromCodePoint(...c);
const J = JSON.stringify;

// 1. rows -> payload
const rows = [
  { name: " Kurti ", qty: "1", description: " Cotton " },
  { name: "Pant", qty: " 2 ", description: "   " },
  { name: "Dupatta", qty: "1.5", description: "" },
  { name: "Bag", qty: "", description: "" },
  { name: "Bottle", qty: "abc", description: "" },
];
const payload = form.rowsToSetContents(rows) as any[];
check("1 rowsToSetContents: digit quantities become numbers; non-digit text is passed through for the validator; empty / blank descriptions are omitted; names are not altered (the server trims)",
  J(payload) === J([
    { name: " Kurti ", qty: 1, description: " Cotton " },
    { name: "Pant", qty: 2 },
    { name: "Dupatta", qty: "1.5" },
    { name: "Bag", qty: "" },
    { name: "Bottle", qty: "abc" },
  ]), J(payload));

// 2. pre-submit check == server validator
const cases: Record<string, any[]> = {
  valid: [{ name: "Kurti", qty: "1", description: "Cotton" }, { name: "Pant", qty: "1", description: "" }],
  onePiece: [{ name: "Kurti", qty: "1", description: "" }],
  noRows: [],
  eleven: Array.from({ length: 11 }, (_, i) => ({ name: `I${i}`, qty: "1", description: "" })),
  qtyZero: [{ name: "A", qty: "0", description: "" }, { name: "B", qty: "2", description: "" }],
  qty51: [{ name: "A", qty: "51", description: "" }],
  qtyFraction: [{ name: "A", qty: "1.5", description: "" }, { name: "B", qty: "1", description: "" }],
  blankName: [{ name: "   ", qty: "2", description: "" }],
  longName: [{ name: "x".repeat(81), qty: "2", description: "" }],
  longDesc: [{ name: "A", qty: "2", description: "d".repeat(201) }],
  invisible: [{ name: `Kur${cp(0x200b)}ti`, qty: "2", description: "" }],
  marksOnly: [{ name: cp(0x0301, 0x0301), qty: "2", description: "" }],
  gujarati: [{ name: "કુર્તી", qty: "1", description: "સુતરાઉ" }, { name: "દુપટ્ટો", qty: "1", description: "" }],
  angle: [{ name: "Kids set (<2 yrs)", qty: "2", description: "Waist > 28 in & \"soft\"" }],
};
// Stage 5A: every row also declares an HSN code and GST rate (as the editor
// sends them); extra cases cover missing / invalid declarations.
for (const k of Object.keys(cases)) cases[k] = cases[k].map((r) => ({ hsn: "6204", gstRate: "5", ...r }));
cases.noTax = [{ name: "Kurti", qty: "1", description: "", hsn: "", gstRate: "" }, { name: "Pant", qty: "1", description: "", hsn: "6204", gstRate: "" }];
cases.badHsn = [{ name: "Kurti", qty: "2", description: "", hsn: "62a4", gstRate: "5" }];
cases.badRate = [{ name: "Kurti", qty: "2", description: "", hsn: "6204", gstRate: "7" }];
const mismatches: string[] = [];
for (const [k, r] of Object.entries(cases)) {
  const client = form.setContentsForSubmit(r);
  const server = validateSetContentsInput(form.rowsToSetContents(r));
  const same = client.ok === server.ok && (client.ok || J((client as any).errors) === J((server as any).errors));
  if (!same) mismatches.push(k);
}
const validOk = form.setContentsForSubmit(cases.valid).ok && form.setContentsForSubmit(cases.gujarati).ok && form.setContentsForSubmit(cases.angle).ok;
const invalidAll = ["onePiece", "noRows", "eleven", "qtyZero", "qty51", "qtyFraction", "blankName", "longName", "longDesc", "invisible", "marksOnly", "noTax", "badHsn", "badRate"]
  .every((k) => !form.setContentsForSubmit(cases[k]).ok);
check("2 the form's pre-submit check gives EXACTLY the server validator's verdict and messages for valid, Gujarati, < > & text and every invalid case (no client-only rules)",
  mismatches.length === 0 && validOk && invalidAll, `mismatches=${J(mismatches)}`);

// 3. unchanged stored contents pass through verbatim (even if invalid today)
const legacyStored = [{ name: `Kurti${cp(0x200b)}`, qty: 0 }, { name: "x".repeat(90), qty: 1, description: 5 }];
const legacyRows = form.setContentsToRows(legacyStored);
const keep = form.setContentsForSubmit(legacyRows, legacyStored);
const touched = form.setContentsForSubmit([...legacyRows.slice(0, 1), { ...legacyRows[1], name: "Pant" }], legacyStored);
const validStored = [{ name: "Kurti", qty: 1, description: "Cotton" }, { name: "Pant", qty: 1 }];
const keepValid = form.setContentsForSubmit(form.setContentsToRows(validStored), validStored);
check("3 an edit that did not touch the rows sends the stored contents verbatim and does not re-check them (even contents that fail today's rules); any change is fully validated",
  keep.ok && (keep as any).setContents === legacyStored && !touched.ok && keepValid.ok && (keepValid as any).setContents === validStored,
  `keep=${keep.ok} touched=${touched.ok}`);

// 4. listing fields on the payload
const base = { title: "Lamp", stock: 3, listingType: "set", setContents: [{ name: "stale", qty: 9 }] };
const asSingle = form.applyListingFields(base, { listingType: "single", setContents: [{ name: "x", qty: 2 }] });
const asSet = form.applyListingFields({ title: "Kurti Set" }, { listingType: "set", setContents: validStored });
check("4 applyListingFields: a single product payload carries NEITHER listingType nor setContents (even if stale ones were in form state); a set carries listingType \"set\" and exactly the given contents",
  !("listingType" in asSingle) && !("setContents" in asSingle) && asSingle.title === "Lamp" && asSingle.stock === 3 &&
  (asSet as any).listingType === "set" && (asSet as any).setContents === validStored, J(asSingle));

// 5. rows from stored data never throw
const odd = form.setContentsToRows([null, "x", { name: 5, qty: "2" }, { name: "A", qty: 3, description: "d" }]);
check("5 setContentsToRows turns any stored shape into editable text without throwing (non-arrays give no rows)",
  J(odd) === J([
    { name: "", qty: "", description: "", hsn: "", gstRate: "" }, { name: "", qty: "", description: "", hsn: "", gstRate: "" },
    { name: "", qty: "2", description: "", hsn: "", gstRate: "" }, { name: "A", qty: "3", description: "d", hsn: "", gstRate: "" },
  ]) && form.setContentsToRows(undefined).length === 0 && form.setContentsToRows({}).length === 0, J(odd));

// 6. piece count label
check("6 rowsPieceCount counts whole-number quantities only", form.rowsPieceCount(rows) === 3 && form.rowsPieceCount([]) === 0);

// 7. display helper
const dValid = form.setDisplayOf({ listingType: "set", setContents: [{ name: "Kurti", qty: 1, description: "Cotton" }, { name: "Pant", qty: 2 }] });
const dBad = form.setDisplayOf({ listingType: "set", setContents: [{ name: 5, qty: "x" }, null] });
const dMissing = form.setDisplayOf({ listingType: "set" });
const dSingle = form.setDisplayOf({ title: "Lamp", setContents: [{ name: "stray", qty: 2 }] });
const dChanged = form.setDisplayOf({ listingType: "set", setContents: [{ name: "A", qty: 2 }], reReviewFields: ["setContents"] });
check("7 setDisplayOf: exact entries and piece count for a valid set; malformed / missing contents shown with a warning (never throws); a single product (even with stray setContents) is not a set; a contents re-review is flagged",
  dValid.isSet && !dValid.invalid && dValid.pieceCount === 3 &&
  J(dValid.entries) === J([{ name: "Kurti", qty: "1", description: "Cotton" }, { name: "Pant", qty: "2", description: "" }]) &&
  form.setBadgeLabel(dValid) === "Combo · 3 pieces" &&
  dBad.isSet && dBad.invalid && dBad.pieceCount === null && J(dBad.entries) === J([{ name: "(no name)", qty: "?", description: "" }, { name: "(no name)", qty: "?", description: "" }]) &&
  dMissing.isSet && dMissing.invalid && dMissing.entries.length === 0 && form.setBadgeLabel(dMissing) === "Combo · contents need attention" &&
  !dSingle.isSet && dSingle.entries.length === 0 && form.setBadgeLabel(dSingle) === "" &&
  dChanged.contentsChanged && !dValid.contentsChanged,
  J({ dValid, dBad: dBad.entries }));

// 8. draft isolation (sessionStorage simulated in Node)
const store = new Map<string, string>();
(globalThis as any).window = {
  sessionStorage: {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  },
};
lastUpload.saveLastUpload("seller1", { id: "p1", title: "Kurti Set", brand: "B", listingType: "set", setContents: validStored, images: ["x"] } as any);
const savedRaw = JSON.parse([...store.values()][0] || "{}");
const loaded = lastUpload.loadLastUpload("seller1") as any;
// A draft written before this rule (still carrying set fields) is cleaned on load.
store.set([...store.keys()][0], JSON.stringify({ vendorId: "seller1", savedAt: Date.now(), product: { title: "Old", listingType: "set", setContents: validStored } }));
const legacyLoaded = lastUpload.loadLastUpload("seller1") as any;
delete (globalThis as any).window;
check("8 last-upload drafts never carry listingType / setContents — stripped on save, and stripped on load from a draft saved before the rule — so every new listing starts as a single product",
  !("listingType" in (savedRaw.product || {})) && !("setContents" in (savedRaw.product || {})) && savedRaw.product?.title === "Kurti Set" &&
  loaded && !("listingType" in loaded) && !("setContents" in loaded) && loaded.brand === "B" &&
  legacyLoaded && !("listingType" in legacyLoaded) && !("setContents" in legacyLoaded) && legacyLoaded.title === "Old",
  J({ saved: savedRaw.product, legacyLoaded }));

// 9. limits shown == validator constants
const sc = await import("../../../lib/products/setContents.ts");
check("9 the editor's limits are the validator's own constants (10 entries, 2 pieces, qty 50, name 80, description 200)",
  form.SET_FORM_LIMITS.maxEntries === sc.SET_MAX_ENTRIES && sc.SET_MAX_ENTRIES === 10 &&
  form.SET_FORM_LIMITS.minTotalPieces === sc.SET_MIN_TOTAL_PIECES && sc.SET_MIN_TOTAL_PIECES === 2 &&
  form.SET_FORM_LIMITS.maxQty === sc.SET_MAX_COMPONENT_QTY && sc.SET_MAX_COMPONENT_QTY === 50 &&
  form.SET_FORM_LIMITS.nameMax === sc.SET_COMPONENT_NAME_MAX && sc.SET_COMPONENT_NAME_MAX === 80 &&
  form.SET_FORM_LIMITS.descriptionMax === sc.SET_COMPONENT_DESCRIPTION_MAX && sc.SET_COMPONENT_DESCRIPTION_MAX === 200);

// 10. Combo wording (Stage 2): seller-facing text says "Combo"; the stored value stays "set"
const one = form.setDisplayOf({ listingType: "set", setContents: [{ name: "Socks", qty: 1 }, { name: "Cap", qty: 1 }] });
check("10 badge text uses the term Combo (\"Combo · 2 pieces\"), never \"Set ·\", while the stored listingType stays \"set\"",
  form.setBadgeLabel(one) === "Combo · 2 pieces" && !form.setBadgeLabel(one).startsWith("Set") &&
  form.applyListingFields({ title: "x" }, { listingType: "set", setContents: [] }).listingType === "set",
  form.setBadgeLabel(one));

// 11. Temporary Grocery Combo restriction helper (server + form share it)
check("11 comboCategoryBlocked: GROCERY (any case / surrounding spaces) is blocked for a Combo; other categories, empty and non-string values are not",
  sc.comboCategoryBlocked("GROCERY") && sc.comboCategoryBlocked(" grocery ") && sc.comboCategoryBlocked("Grocery") &&
  !sc.comboCategoryBlocked("FASHION") && !sc.comboCategoryBlocked("") && !sc.comboCategoryBlocked(undefined) &&
  !sc.comboCategoryBlocked(null) && !sc.comboCategoryBlocked(["GROCERY"]) &&
  J(sc.COMBO_BLOCKED_CATEGORY_IDS) === J(["GROCERY"]));

// 12. Single products never carry Combo fields, even with Combo rows in form state
const singlePayload = form.applyListingFields({ title: "Lamp", listingType: "set", setContents: [{ name: "x", qty: 2 }] }, { listingType: "single", setContents: [{ name: "x", qty: 2 }] });
check("12 a Single Product payload never carries listingType / setContents (stripped even if present in form state)",
  !("listingType" in singlePayload) && !("setContents" in singlePayload) && singlePayload.title === "Lamp",
  J(singlePayload));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
