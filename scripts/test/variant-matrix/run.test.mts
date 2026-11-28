/*
 * Plain-Node test (no emulator) — Variant Matrix rules
 * (lib/products/variantMatrix.ts).
 *
 * Proves: the grid's dimensions come from the product's own variants (else
 * its category, resolved like the product form does); products whose
 * variants are not the stock-bearing shape are refused; combinations and
 * "missing combinations" are exact; every grid rule is enforced — existing
 * variants keep their id and options, same dimensions everywhere, no
 * duplicate combination or id, whole-unit stock, price >= 0; the change list
 * is exact; and a stale grid is detected.
 *
 * Run: npx tsx scripts/test/variant-matrix/run.test.mts
 */
import {
  MAX_VARIANTS, categoryVariantFields, changesVariantSet, combinations, diffMatrix, matchesBase, matrixBase,
  matrixDimensions, matrixSupport, missingCombinations, storedMatrixVariants, validateMatrix,
} from "../../../lib/products/variantMatrix.ts";

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}
const has = (errs: string[] | undefined, re: RegExp) => (errs || []).some((e) => re.test(e));

const SHIRT = {
  categoryId: "FASHION", subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_TSHIRT_ROUND_NECK", stock: 7,
  variants: [
    { id: "v1", attributes: { Color: "Black", Size: "M" }, stock: 3, price: 0 },
    { id: "v2", attributes: { Color: "Black", Size: "L" }, stock: 4, price: 899 },
  ],
};
const dims = ["Color", "Size"];
const stored = storedMatrixVariants(SHIRT);

// ---- dimensions & support ----
check("M1 a fashion product's category offers Color and Size", categoryVariantFields(SHIRT).map((f) => f.name).join() === "Color,Size");
check("M2 dimensions come from the product's own variants first", matrixDimensions(SHIRT).join() === "Color,Size" &&
  matrixDimensions({ ...SHIRT, variants: [{ id: "x", attributes: { Material: "Cotton" }, stock: 1, price: 0 }] }).join() === "Material");
check("M3 a product without variants uses its category's options (and is supported)",
  matrixDimensions({ ...SHIRT, variants: [] }).join() === "Color,Size" && matrixSupport({ ...SHIRT, variants: [] }).ok);
check("M4 the mobile catalogue's non-stock-bearing shape ({label, options}) is refused, never rewritten",
  !matrixSupport({ ...SHIRT, variants: [{ label: "Size", options: ["S", "M"] }] }).ok);
check("M5 a category with no variant options is refused", !matrixSupport({ categoryId: "NO_SUCH_CATEGORY", variants: [] }).ok);
check("M6 stored variants missing an option value are refused up front (the grid could never save them)",
  !matrixSupport({ ...SHIRT, variants: [SHIRT.variants[0], { id: "v9", attributes: { Color: "Red" }, stock: 1, price: 0 }] }).ok);

// ---- combinations ----
{
  const combos = combinations({ Color: ["Black", " White ", "black", ""], Size: ["S", "M", "L"] }, dims);
  check("C1 Black, White × S, M, L -> 6 combinations; blanks and case-repeats ignored", combos.length === 6 && combos[0].Color === "Black" && combos[3].Color === "White");
  check("C2 no value for a dimension -> no combinations", combinations({ Color: ["Black"], Size: [] }, dims).length === 0);
  const missing = missingCombinations(stored, combos, dims);
  check("C3 missing combinations skip ones already in the grid (case-insensitive)", missing.length === 4 && !missing.some((m) => m.Color === "Black" && (m.Size === "M" || m.Size === "L")));
  check("C4 combinations are capped just past the variant limit", combinations({ Color: Array.from({ length: 20 }, (_, i) => `c${i}`), Size: Array.from({ length: 20 }, (_, i) => `s${i}`) }, dims).length === MAX_VARIANTS + 1);
}

// ---- validation ----
{
  const rows = (over: any[] = []) => [
    { id: "v1", attributes: { Color: "Black", Size: "M" }, stock: 5, price: 0 },
    { id: "v2", attributes: { Color: "Black", Size: "L" }, stock: 4, price: 899 },
    ...over,
  ];
  const ok = validateMatrix(stored, rows([{ attributes: { Color: "White", Size: "M" }, stock: 2, price: 0 }]), dims);
  check("V1 a valid grid (one stock change, one new variant) passes; the new row has no id", ok.ok && ok.variants.length === 3 && !("id" in ok.variants[2]));
  const errs = (r: unknown) => { const v = validateMatrix(stored, r, dims); return v.ok ? [] : [...v.errors, ...Object.values(v.rowErrors).flat()]; };
  check("V2 an existing variant's options can't change (remove + add instead)",
    has(errs([{ id: "v1", attributes: { Color: "Red", Size: "M" }, stock: 3, price: 0 }]), /options can't be changed/));
  check("V3 an unknown or repeated id is refused", has(errs(rows([{ id: "made-up", attributes: { Color: "Red", Size: "S" }, stock: 1, price: 0 }])), /no longer exists/) &&
    has(errs([...rows(), { id: "v1", attributes: { Color: "Black", Size: "M" }, stock: 1, price: 0 }]), /appears twice/));
  check("V4 the same combination twice (case-insensitive) is refused", has(errs(rows([{ attributes: { Color: "black", Size: "m" }, stock: 1, price: 0 }])), /listed more than once/));
  check("V5 every dimension needs a value; unknown dimensions refused",
    has(errs(rows([{ attributes: { Color: "Red" }, stock: 1, price: 0 }])), /Size is required/) &&
    has(errs(rows([{ attributes: { Color: "Red", Size: "S", Fit: "Slim" }, stock: 1, price: 0 }])), /Unknown option: Fit/));
  check("V6 stock must be a whole number >= 0; price a number >= 0",
    has(errs(rows([{ attributes: { Color: "Red", Size: "S" }, stock: 1.5, price: 0 }])), /Stock must be a whole/) &&
    has(errs(rows([{ attributes: { Color: "Red", Size: "S" }, stock: -1, price: 0 }])), /Stock must be a whole/) &&
    has(errs(rows([{ attributes: { Color: "Red", Size: "S" }, stock: 1, price: -5 }])), /Price must be/) &&
    has(errs(rows([{ attributes: { Color: "Red", Size: "S" }, stock: "1", price: 0 }])), /Stock must be a whole/));
  check("V7 an empty grid and more than 100 variants are refused",
    has(errs([]), /at least one variant/) &&
    has(errs(Array.from({ length: MAX_VARIANTS + 1 }, (_, i) => ({ attributes: { Color: `c${i}`, Size: "S" }, stock: 0, price: 0 }))), /At most 100/));
  check("V8 not a list -> refused", has(errs("nope"), /No variants/));
}

// ---- change list & staleness ----
{
  const next = [
    { id: "v1", attributes: { Color: "Black", Size: "M" }, stock: 5, price: 799 },
    { attributes: { Color: "White", Size: "M" }, stock: 2, price: 0 },
  ];
  const changes = diffMatrix(stored, next, dims);
  const kinds = changes.map((c) => `${c.kind}:${c.label}`).join("|");
  check("D1 change list: price and stock of v1, White / M added, Black / L removed", kinds === "price:Black / M|stock:Black / M|added:White / M|removed:Black / L", kinds);
  check("D2 adding/removing variants is a change to the approved variant set; price/stock alone is not",
    changesVariantSet(changes) && !changesVariantSet(diffMatrix(stored, [{ ...stored[0], stock: 9 }, stored[1]], dims)));
  const base = matrixBase(SHIRT);
  check("D3 the grid matches the product it was opened from", matchesBase(SHIRT, JSON.parse(JSON.stringify(base))));
  const sold = { ...SHIRT, stock: 6, variants: [{ ...SHIRT.variants[0], stock: 2 }, SHIRT.variants[1]] };
  check("D4 after an order decremented a variant, the old grid no longer matches (save must be refused)", !matchesBase(sold, base) && !matchesBase(SHIRT, null));
}

console.log(`\n${pass}/${pass + fail} variant-matrix checks passed`);
process.exit(fail === 0 ? 0 : 1);
