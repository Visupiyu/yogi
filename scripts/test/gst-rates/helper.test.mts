/*
 * Plain-Node unit test (no emulator, no Firebase, no network) — GST-0:
 * the supported GST rates are defined ONCE (lib/tax/gstRates.ts) and every
 * consumer uses that definition, with NO behaviour change.
 *
 * Proves: the shared module exposes exactly the pre-existing list; the
 * single-product server validation (sellerProductValidation) and the legacy
 * export in lib/sellerTax.ts are that same list; the seller product form no
 * longer carries its own literal list; accepted / rejected values (including
 * strings, null, NaN, Infinity, fractions, -0) behave exactly as the old
 * hand-written checks did; HSN stays free text with no rate inferred from
 * it; Combo item data structures are unchanged at this baseline (no GST keys
 * on Combo items yet — that is Stage 5A, not GST-0).
 *
 * Run:  npm test -- gst-rates-helper
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const gst = await import("../../../lib/tax/gstRates.ts");
const validation = await import("../../../lib/products/sellerProductValidation.ts");
const sellerTax = await import("../../../lib/sellerTax.ts");
const setContents = await import("../../../lib/products/setContents.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}`}`);
}
const J = (v: unknown) => JSON.stringify(v);

// The list exactly as the code accepted it before GST-0 (the old literals).
const PRE_GST0_LIST = [0, 5, 12, 18, 28];
// The old server predicate (sellerProductValidation before GST-0).
const oldServerAccepts = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && PRE_GST0_LIST.includes(v);
// The old form predicate (ProductForm before GST-0).
const oldFormAccepts = (v: unknown) => PRE_GST0_LIST.includes(Number(v));

const PROBES: unknown[] = [
  0, 5, 12, 18, 28, -0, 5.0,
  3, 40, 1, 6, 12.5, 0.25, 28.0001, -5, 100,
  "0", "5", "12", "18", "28", "", " 12 ", "12%",
  null, undefined, NaN, Infinity, -Infinity, true, false, [], [12], {}, { rate: 12 },
];

// ---- 1. The shared module exposes the existing rates ----
check("1 shared module: SUPPORTED_GST_RATES and GST_RATE_OPTIONS are exactly [0, 5, 12, 18, 28], in that order; the list text is \"0, 5, 12, 18, 28\"",
  J(gst.SUPPORTED_GST_RATES) === J(PRE_GST0_LIST) && J(gst.GST_RATE_OPTIONS) === J(PRE_GST0_LIST) &&
    gst.gstRateListText() === "0, 5, 12, 18, 28",
  J({ s: gst.SUPPORTED_GST_RATES, o: gst.GST_RATE_OPTIONS, t: gst.gstRateListText() }));

// ---- 2. Single-product validation uses the shared definition ----
check("2 single-product validation: sellerProductValidation.GST_SLABS IS the shared list (same array), and lib/sellerTax.ts GST_SLABS IS the shared list (no second copy)",
  validation.GST_SLABS === gst.GST_RATE_OPTIONS && sellerTax.GST_SLABS === gst.SUPPORTED_GST_RATES &&
    (gst.GST_RATE_OPTIONS as unknown) === (gst.SUPPORTED_GST_RATES as unknown),
  J({ v: validation.GST_SLABS, t: sellerTax.GST_SLABS }));

const BASE = {
  title: "GST Lamp", description: "d", brand: "b", categoryId: "c", sellingPrice: 499, mrp: 799,
  stock: 7, thumbnail: "t", images: ["t"], slug: "gst-lamp", variants: [],
};
const gstErrors = (p: Record<string, unknown>) => {
  const r = validation.validateSellerProductMoney(p);
  return r.ok ? [] : r.errors.filter((e) => /^GST (rate|percent)/.test(e));
};

// ---- 5 / 6. Accepted and rejected values behave exactly as before ----
const serverMismatch = PROBES.filter((v) => {
  const accepted = gstErrors({ ...BASE, gstRate: v }).length === 0;
  return accepted !== oldServerAccepts(v);
});
const helperMismatch = PROBES.filter((v) => gst.isSupportedGstRate(v) !== oldServerAccepts(v));
check("5/6 server gstRate: every probe value (numbers, -0, 3, 40, 12.5, strings, null, NaN, Infinity, booleans, arrays, objects) is accepted / rejected exactly as the pre-GST-0 check did; isSupportedGstRate agrees too",
  serverMismatch.length === 0 && helperMismatch.length === 0,
  J({ serverMismatch: serverMismatch.map(String), helperMismatch: helperMismatch.map(String) }));

const msgRate = gstErrors({ ...BASE, gstRate: 40 });
const msgMissing = gstErrors({ ...BASE });
check("6 rejected rate messages are unchanged: \"GST rate must be one of 0, 5, 12, 18, 28.\" (also for a missing rate)",
  J(msgRate) === J(["GST rate must be one of 0, 5, 12, 18, 28."]) && J(msgMissing) === J(msgRate),
  J({ msgRate, msgMissing }));

const percentMismatch = PROBES.filter((v) => {
  const accepted = gstErrors({ ...BASE, gstRate: 5, gstPercent: v }).length === 0;
  // gstPercent is OPTIONAL: undefined means "absent", which was always accepted.
  const expected = v === undefined ? true : oldServerAccepts(v);
  return accepted !== expected;
});
const msgPercent = gstErrors({ ...BASE, gstRate: 5, gstPercent: 3 });
check("5/6 legacy gstPercent: same acceptance as before for every probe (absent still allowed); message unchanged",
  percentMismatch.length === 0 && J(msgPercent) === J(["GST percent must be one of 0, 5, 12, 18, 28."]),
  J({ percentMismatch: percentMismatch.map(String), msgPercent }));

const formMismatch = PROBES.filter((v) => gst.GST_RATE_OPTIONS.includes(Number(v)) !== oldFormAccepts(v));
check("5/6 seller form check: GST_RATE_OPTIONS.includes(Number(x)) matches the old literal check for every probe (including its existing quirks, e.g. \"12\" and null)",
  formMismatch.length === 0, J(formMismatch.map(String)));

// ---- 4. Form options come from the shared module; no literal list remains ----
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");
const form = read("app/seller/components/ProductForm.tsx");
const literalList = /\[\s*0\s*,\s*5\s*,\s*12\s*,\s*18\s*,\s*28\s*\]/;
const formUsesShared = /import\s*\{\s*GST_RATE_OPTIONS\s*\}\s*from\s*"@\/lib\/tax\/gstRates"/.test(form) &&
  (form.match(/GST_RATE_OPTIONS\.map\(/g) || []).length === 1 &&
  (form.match(/GST_RATE_OPTIONS\.includes\(/g) || []).length === 1;
const appLibSources = [
  "app/seller/components/ProductForm.tsx",
  "lib/products/sellerProductValidation.ts",
  "lib/sellerTax.ts",
  "lib/products/setContents.ts",
  "lib/products/setContentsForm.ts",
  "app/seller/components/SetContentsEditor.tsx",
];
const stillLiteral = appLibSources.filter((f) => literalList.test(read(f)));
const sharedHasList = literalList.test(read("lib/tax/gstRates.ts"));
check("4 the seller product form's dropdown options and submit check both use GST_RATE_OPTIONS from lib/tax/gstRates; no product / Combo source file keeps its own [0, 5, 12, 18, 28] literal — only the shared module defines it",
  formUsesShared && stillLiteral.length === 0 && sharedHasList,
  J({ formUsesShared, stillLiteral, sharedHasList }));

// ---- 7. HSN behaviour unchanged (free text, never validated or required) ----
const hsnValues: unknown[] = [undefined, "", "6109", "61091000", "abc", "61 09", 6109, null];
const hsnAffects = hsnValues.filter((h) => {
  const p: Record<string, unknown> = { ...BASE, gstRate: 12 };
  if (h !== undefined) p.hsn = h;
  return !validation.validateSellerProductMoney(p).ok;
});
check("7 product HSN is still free text: validateSellerProductMoney's result never depends on hsn (missing, empty, letters, spaces, numbers, null all pass with a valid rate) — no HSN rule was added",
  hsnAffects.length === 0, J(hsnAffects));

// ---- 8. No HSN-to-rate inference ----
const exported = Object.keys(gst).sort();
const sharedSrc = read("lib/tax/gstRates.ts").replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
const noRateFromHsn = gstErrors({ ...BASE, hsn: "6109" }); // HSN given, rate missing
check("8 no HSN-prefix-to-rate inference: the shared module exports only the rate list, its type helpers and the list text (no lookup), its code never mentions HSN, and an HSN without a rate is still refused (no rate is filled in)",
  J(exported) === J(["GST_RATE_OPTIONS", "SUPPORTED_GST_RATES", "gstRateListText", "isSupportedGstRate"]) &&
    !/hsn/i.test(sharedSrc) && J(noRateFromHsn) === J(["GST rate must be one of 0, 5, 12, 18, 28."]),
  J({ exported, mentionsHsn: /hsn/i.test(sharedSrc), noRateFromHsn }));

// ---- 3 / 9. Combo items: the PUBLIC item shape still carries no GST keys ----
// Stage 5A: a seller's item-level HSN / GST declaration is accepted only by
// the INPUT validator and stored privately (productTaxPrivate); the stored /
// public validator still refuses GST keys on an item. The input validator
// uses the SAME shared rate list (no list of its own).
const plainCombo = setContents.validateSetContents([{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }]);
const comboWithGst = setContents.validateSetContents([{ name: "Kurti", qty: 1, hsn: "6204", gstRate: 5 }, { name: "Pant", qty: 1 }]);
const itemRateAccepted = (rate: unknown) =>
  setContents.validateSetContentsInput([{ name: "Kurti", qty: 2, hsn: "6204", gstRate: rate }]).ok;
const itemRatesMatchShared = [...PRE_GST0_LIST, 3, 7, 40, -5, 5.5, "5", null, NaN, Infinity]
  .every((v) => itemRateAccepted(v) === gst.isSupportedGstRate(v));
const badItemRate = setContents.validateSetContentsInput([{ name: "Kurti", qty: 2, hsn: "6204", gstRate: 7 }]);
check("3/9 public Combo items still carry no GST keys ({ name, qty, description? } validate; GST keys on a stored item are refused); Stage 5A's item INPUT accepts exactly the shared GST rate list, with the shared list text in its message",
  plainCombo.ok === true && comboWithGst.ok === false && itemRatesMatchShared &&
    !badItemRate.ok && J(badItemRate.errors) === J(["Combo item 1 GST rate must be one of 0, 5, 12, 18, 28."]),
  J({ plainCombo, comboWithGst, itemRatesMatchShared, badItemRate }));

// ---- 9. Single-product data structure unchanged ----
const okProduct = validation.validateSellerProductMoney({ ...BASE, gstRate: 18, hsn: "9405" });
check("9 a single product with gstRate 18 and an HSN validates exactly as before (ok), with no new required field",
  okProduct.ok === true, J(okProduct));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
