/*
 * Plain-Node test (no emulator) — specification labels on the product page
 * (lib/catalog/specificationLabels.ts).
 *
 * Regression: some categoryFields entries are objects of grouped field names,
 * not lists of fields. The product page called .find() on them, so a product in
 * one of those categories (e.g. Refrigerators, Sofas, Novels) crashed the page
 * as soon as it had one saved specification.
 *
 * Proves: every catalog category resolves to a list, with and without saved
 * specifications; grouped entries behave as in the seller's SpecificationForm
 * (no predefined fields, no fallback to a broader category); ordinary
 * categories keep their predefined labels; and the page uses this helper.
 *
 * Run: npx tsx scripts/test/product-specifications/run.test.mts
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { categoryFields } from "../../../lib/catalog/categoryFields.ts";
import { specificationFieldsFor, specificationLabel } from "../../../lib/catalog/specificationLabels.ts";
import { UNIVERSAL_SPEC_FIELDS } from "../../../lib/catalog/universalSpecFields.ts";
import { categoryFieldsFor, categoryOptions, resolveCategoryCode } from "../../../lib/products/bulkUpload.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  ok ? pass++ : fail++;
}

/** The category ids a product in `code` stores. */
const categoryOf = (code: string) => categoryFieldsFor(resolveCategoryCode(code) || []);
/** The labelled rows the page builds from a product's saved specifications. */
const rowsFor = (category: ReturnType<typeof categoryOf>, specifications: Record<string, string>) => {
  const fields = specificationFieldsFor(category);
  return Object.entries(specifications).map(([key, value]) => `${specificationLabel(fields, key)}: ${value}`);
};

const groupedKeys = Object.keys(categoryFields).filter((key) => !Array.isArray(categoryFields[key]));
const codes = categoryOptions().map((option) => option.code);

// ---- grouped definitions ----
for (const code of ["REFRIGERATORS", "SOFAS", "NOVELS"]) {
  const category = categoryOf(code);
  check(`G1 ${code}: is a grouped definition; saved specifications get universal labels, and a custom name is kept`,
    groupedKeys.includes(code) && category.leafCategoryId === code &&
    rowsFor(category, { capacity: "260 L", materialType: "Steel", "My Note": "Yes" }).join("|") ===
      "Capacity: 260 L|Material / Product Type: Steel|My Note: Yes",
    rowsFor(category, { capacity: "260 L" }).join("|"));
  check(`G2 ${code}: no saved specifications -> no rows, no error`, rowsFor(category, {}).length === 0);
}
check("G3 every grouped definition has no predefined fields, and a group's own name is never read as a field",
  groupedKeys.length > 0 && groupedKeys.every((key) => {
    const fields = specificationFieldsFor({ leafCategoryId: key });
    return Array.isArray(fields) && fields.length === 0 &&
      Object.keys(categoryFields[key]).every((group) =>
        specificationLabel(fields, group) === (UNIVERSAL_SPEC_FIELDS.find((f) => f.id === group)?.label || group));
  }), `${groupedKeys.length} grouped definitions`);
check("G4 like the form, a grouped entry does not fall back to a broader category's fields",
  specificationFieldsFor({ leafCategoryId: "SOFAS", subCategoryId: "WOMEN_KURTIS", categoryId: "MEN_TSHIRTS" }).length === 0 &&
  specificationFieldsFor({ leafCategoryId: "", subCategoryId: "SOFAS", categoryId: "MEN_TSHIRTS" }).length === 0);

// ---- ordinary definitions ----
check("O1 an ordinary category keeps its predefined labels",
  rowsFor(categoryOf("WOMEN_KURTIS"), { material: "Cotton", fitType: "Regular", sleeveType: "Full Sleeve" }).join("|") ===
    "Material: Cotton|Fit: Regular|Sleeve Type: Full Sleeve");
check("O2 the most specific category with an entry wins, then the second level, then the top level",
  specificationFieldsFor({ leafCategoryId: "WOMEN_KURTIS", subCategoryId: "MEN_TSHIRTS" }) === categoryFields.WOMEN_KURTIS &&
  specificationFieldsFor({ leafCategoryId: "NO_SUCH", subCategoryId: "MEN_TSHIRTS", categoryId: "WOMEN_KURTIS" }) === categoryFields.MEN_TSHIRTS &&
  specificationFieldsFor({ leafCategoryId: "", subCategoryId: "", categoryId: "WOMEN_KURTIS" }) === categoryFields.WOMEN_KURTIS);
check("O3 a category without an entry, a custom one, or none at all has no predefined fields; universal and custom keys still work",
  [{ leafCategoryId: "GROCERY" }, { leafCategoryId: "CUSTOM:Handmade" }, {}].every((c) =>
    specificationFieldsFor(c).length === 0 &&
    specificationLabel(specificationFieldsFor(c), "capacity") === "Capacity" &&
    specificationLabel(specificationFieldsFor(c), "My Note") === "My Note"));

// ---- whole catalog ----
const broken = codes.filter((code) => {
  try {
    const category = categoryOf(code);
    return !Array.isArray(specificationFieldsFor(category)) || rowsFor(category, {}).length !== 0 ||
      rowsFor(category, { "My Note": "Yes" })[0] !== "My Note: Yes";
  } catch {
    return true;
  }
});
check("C1 every catalog category works with and without saved specifications", codes.length > 300 && broken.length === 0,
  `${codes.length} categories${broken.length ? `; broken: ${broken.join(", ")}` : ""}`);

// ---- the page uses it ----
const page = fs.readFileSync(path.join(ROOT, "app/product/[id]/ProductPageClient.tsx"), "utf8");
check("P1 the product page uses the shared helper and never reads categoryFields itself",
  /specificationFieldsFor\(\{/.test(page) && /specificationLabel\(/.test(page) && !/\bcategoryFields\b/.test(page));

console.log(`\n${pass}/${pass + fail} product specification checks passed`);
process.exit(fail === 0 ? 0 : 1);
