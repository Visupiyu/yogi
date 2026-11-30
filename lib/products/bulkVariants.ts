// ==========================================
// YOMICO Marketplace
// lib/products/bulkVariants.ts
// ==========================================
//
// Bulk upload's Variants sheet, and the server's re-check of the variants it
// becomes. One row is one variant the seller really has; its Product Ref is
// the Product Ref of a row on the Products sheet. The ref only links the two
// sheets of one file: it is never sent to the server or stored.
//
// Variants are stored exactly as the seller's VariantSelector stores them
// ({ id, attributes, stock, price }; the server adds the id) and follow its
// rules for creating them:
//
//   - the options come from CATEGORY_VARIANTS for the product's category, and
//     every variant has a value for each of them. Only the combinations the
//     seller lists exist. A customer must choose every option that ANY variant
//     has, and the form adds variants with all of them, so a variant missing
//     one could no longer be chosen after such an edit;
//   - Colour/Shade + Size categories: both are needed, one colour per product,
//     and no variant price. The form loads one colour only, and saving there
//     removes any others and sets every price to 0, so accepting more here
//     would let a later edit delete a seller's variants or change prices;
//   - other categories: a blank price (stored as 0) means the product's
//     Selling Price.
//
// Nothing is filled down, invented, merged or dropped. Safe for the browser,
// the server and plain-Node tests.

import { CATEGORY_VARIANTS } from "@/lib/catalog/categoryVariants";
import { findNodeById } from "@/lib/catalog/categoryUtils";
import { PLAIN_NAME, headerKey, isBlank, nameKey, numberCell, text, valueKey, type CategoryFieldIds } from "@/lib/products/bulkCells";

export const VARIANTS_SHEET = "Variants";
export const MAX_VARIANTS_PER_PRODUCT = 100;
const MAX_VALUE = 40;

type Field = { name: string; values: string[] };

/** Options whose own values the form also accepts; the others are list-only. */
const OWN_VALUES_ALLOWED = new Set(["Color", "Shade", "Size", "Capacity", "Pack Size"]);

/** Option names are stored as the form stores them ("Color"). */
export const optionLabel = (name: string) => (name === "Color" ? "Colour" : name);
const labels = (fields: readonly Field[]) => fields.map((f) => optionLabel(f.name)).join(", ");

/**
 * The options of a category: the same lookup as VariantSelector — the most
 * specific level whose id, or else name, is in CATEGORY_VARIANTS.
 */
export function variantFieldsFor(category: CategoryFieldIds): Field[] {
  const at = (id?: string): Field[] | undefined => {
    if (!id) return undefined;
    const direct = CATEGORY_VARIANTS[id.toUpperCase()];
    if (direct) return direct;
    const node = findNodeById(id);
    return node ? CATEGORY_VARIANTS[node.name.toUpperCase()] : undefined;
  };
  return at(category.leafCategoryId) || at(category.subCategoryId) || at(category.categoryId) || [];
}

/** VariantSelector's "one colour, many sizes" categories. */
function isColourSize(fields: readonly Field[]): boolean {
  return fields.some((f) => f.name === "Color" || f.name === "Shade") && fields.some((f) => f.name === "Size");
}

// ------------------------------------------
// The sheet
// ------------------------------------------

/** Every option any category uses: one column each, so none is hard-coded. */
const OPTION_NAMES = [...new Set(Object.values(CATEGORY_VARIANTS).flatMap((fields) => fields.map((f) => f.name)))];

export const VARIANT_COLUMNS: readonly { key: string; header: string; required: boolean; help: string }[] = [
  { key: "ref", header: "Product Ref *", required: true, help: "The Product Ref of this product on the Products sheet. Repeat it on every row of the product." },
  ...OPTION_NAMES.map((name) => ({
    key: `option:${name}`,
    header: optionLabel(name),
    required: false,
    help: "If your category uses it (see Variant options on the Categories sheet), fill it in on every row of the product. Otherwise leave it blank.",
  })),
  { key: "stock", header: "Stock *", required: true, help: "Units of this variant (whole number, 0 or more)." },
  { key: "price", header: "Price", required: false, help: "Leave blank to use the product's Selling Price. Must stay blank for Colour + Size and Shade + Size categories." },
];

const COLUMN_BY_HEADER = new Map<string, string>([
  ...VARIANT_COLUMNS.map((c): [string, string] => [headerKey(c.header), c.key]),
  [headerKey("Color"), "option:Color"],
]);

/** One variant to check, from the sheet or a request. `label` names it in errors. */
export type VariantInput = { label: string; options: [name: string, value: unknown][]; stock: unknown; price: unknown };
export type VariantRow = VariantInput & { rowNumber: number; ref: string };

/** A Product Ref as compared: Unicode form, case and spacing ignored. */
export const refKey = (ref: unknown) => nameKey(text(ref));

const list = (items: readonly (string | number)[]) =>
  items.slice(0, 5).join(", ") + (items.length > 5 ? ` and ${items.length - 5} more` : "");

/**
 * The rows of the Variants sheet given as a matrix (first row = headers); an
 * empty matrix or no filled rows = no variants. A sheet whose columns can't
 * all be understood is refused whole: ignoring a renamed Price or Size column
 * would change what is sold.
 */
export function variantRowsFromSheet(matrix: unknown[][]): { ok: true; rows: VariantRow[] } | { ok: false; error: string } {
  const lines = matrix
    .map((line, i) => ({ line: Array.isArray(line) ? line : [], rowNumber: i + 1 }))
    .slice(1)
    .filter(({ line }) => !line.every(isBlank));
  if (!lines.length) return { ok: true, rows: [] };

  const refuse = (problem: string) => ({ ok: false as const, error: `${VARIANTS_SHEET} sheet: ${problem}` });
  const header = Array.isArray(matrix[0]) ? matrix[0] : [];
  const width = lines.reduce((w, { line }) => Math.max(w, line.length), header.length);
  const columnOf = new Map<string, number>();
  for (let i = 0; i < width; i++) {
    const key = COLUMN_BY_HEADER.get(headerKey(header[i]));
    if (key && columnOf.has(key)) return refuse(`the "${text(header[i])}" column is there twice. Keep one.`);
    if (key) columnOf.set(key, i);
    else if (lines.some(({ line }) => !isBlank(line[i]))) {
      const name = text(header[i]).slice(0, 60);
      return refuse(`${name ? `"${name}" is not a column of the template` : "a column with values has no heading"}. Use the template's headings, or remove that column.`);
    }
  }
  const missing = VARIANT_COLUMNS.filter((c) => c.required && !columnOf.has(c.key));
  if (missing.length) {
    return refuse(`missing required columns: ${missing.map((c) => c.header.replace(" *", "")).join(", ")}. Use the template's headings.`);
  }
  const cell = (line: unknown[], key: string) => {
    const i = columnOf.get(key);
    return i === undefined ? undefined : line[i];
  };
  return {
    ok: true,
    rows: lines.map(({ line, rowNumber }) => ({
      rowNumber,
      label: `${VARIANTS_SHEET} row ${rowNumber}`,
      // A date is not a ref: it would be read differently on each sheet.
      ref: cell(line, "ref") instanceof Date ? "" : text(cell(line, "ref")),
      options: OPTION_NAMES.map((name): [string, unknown] => [name, cell(line, `option:${name}`)]),
      stock: cell(line, "stock"),
      price: cell(line, "price"),
    })),
  };
}

/**
 * Each product row's variant rows, by its row number. A variant row that
 * belongs to no product refuses the whole file: it may be a mistyped ref of a
 * product that would otherwise be added with that variant missing.
 */
export function linkVariantRows(
  products: readonly { rowNumber: number; ref: string }[],
  variantRows: readonly VariantRow[]
): { ok: true; byProduct: Map<number, VariantRow[]> } | { ok: false; error: string } {
  const noRef = variantRows.filter((v) => !v.ref);
  if (noRef.length) {
    return { ok: false, error: `${VARIANTS_SHEET} sheet: Product Ref is missing, or is a date, in row ${list(noRef.map((v) => v.rowNumber))}. Type the product's Product Ref on every row (merged cells don't fill the rows below).` };
  }
  const refs = new Set(products.map((p) => refKey(p.ref)));
  const unmatched = variantRows.filter((v) => !refs.has(refKey(v.ref)));
  if (unmatched.length) {
    const found = list(unmatched.map((v) => `"${v.ref.slice(0, 40)}" (row ${v.rowNumber})`));
    return { ok: false, error: `${VARIANTS_SHEET} sheet: no product on the Products sheet has the Product Ref ${found}. Use the same Product Ref on both sheets.` };
  }
  const byProduct = new Map<number, VariantRow[]>();
  for (const p of products) {
    if (p.ref) byProduct.set(p.rowNumber, variantRows.filter((v) => refKey(v.ref) === refKey(p.ref)));
  }
  return { ok: true, byProduct };
}

// ------------------------------------------
// Variants -> product.variants
// ------------------------------------------

/** A stored variant, before the server gives it its id. */
export type BulkVariant = { attributes: Record<string, string>; stock: number; price: number };
/** `variants` is empty when there are errors. */
export type VariantsResult = { variants: BulkVariant[]; errors: string[] };

/** One product's variants, with every problem found. */
export function checkVariants(inputs: readonly VariantInput[], category: CategoryFieldIds): VariantsResult {
  if (!inputs.length) return { variants: [], errors: [] };
  const fields = variantFieldsFor(category);
  if (!fields.length) {
    return { variants: [], errors: [`This category has no variant options on YOMICO. Remove this product's rows from the ${VARIANTS_SHEET} sheet and clear its Product Ref.`] };
  }
  if (inputs.length > MAX_VARIANTS_PER_PRODUCT) {
    return { variants: [], errors: [`At most ${MAX_VARIANTS_PER_PRODUCT} variants per product (this one has ${inputs.length}).`] };
  }
  const colourSize = isColourSize(fields);
  const errors: string[] = [];
  const variants: BulkVariant[] = [];
  // Each option's first spelling, so "Sky Blue" and "sky blue" are one choice.
  const spelling = new Map<string, string>();
  const labelByCombination = new Map<string, string>();

  for (const { label, options, stock, price } of inputs) {
    const before = errors.length;

    // ---- options ----
    const values = new Map<string, string>();
    for (const [name, raw] of options) {
      if (isBlank(raw)) continue;
      const field = fields.find((f) => f.name === name);
      if (!field) {
        errors.push(`${label}: this category doesn't use ${optionLabel(name).slice(0, 40)}. Its options are: ${labels(fields)}.`);
        continue;
      }
      if (typeof raw !== "string" && typeof raw !== "number") {
        errors.push(`${label}: ${optionLabel(name)} must be text. If Excel changed it to a date, format the cell as Text and type it again.`);
        continue;
      }
      const typed = text(raw);
      const known = field.values.find((v) => valueKey(v) === valueKey(typed));
      if (!known && !OWN_VALUES_ALLOWED.has(name)) {
        errors.push(`${label}: "${typed.slice(0, MAX_VALUE)}" is not a choice for ${optionLabel(name)}. Use one of: ${field.values.join(", ")}.`);
      } else if (!known && (typed.length > MAX_VALUE || !PLAIN_NAME.test(typed))) {
        errors.push(`${label}: ${optionLabel(name)} must start with a letter or number, use only letters, numbers and common punctuation, and have at most ${MAX_VALUE} characters.`);
      } else {
        const key = JSON.stringify([name, valueKey(typed)]);
        if (!spelling.has(key)) spelling.set(key, known ?? typed);
        values.set(name, spelling.get(key)!);
      }
    }
    if (errors.length === before) {
      const missing = fields.filter((f) => !values.has(f.name));
      if (missing.length) {
        errors.push(`${label}: ${labels(missing)} ${missing.length === 1 ? "is" : "are"} required. In this category every variant needs: ${labels(fields)}.`);
      } else {
        const combination = JSON.stringify(fields.map((f) => values.get(f.name)));
        const same = labelByCombination.get(combination);
        if (same) errors.push(`${label}: ${fields.map((f) => values.get(f.name)).join(" / ")} is already in ${same}. List each variant once.`);
        else labelByCombination.set(combination, label);
      }
    }

    // ---- stock and price ----
    const units = numberCell(stock);
    if (isBlank(stock)) errors.push(`${label}: Stock is required (enter 0 if there is none).`);
    else if (units === null || !Number.isSafeInteger(units) || units < 0) errors.push(`${label}: Stock must be a whole number of 0 or more.`);

    let ownPrice = 0;
    if (!isBlank(price)) {
      const n = numberCell(price);
      if (colourSize) errors.push(`${label}: leave Price blank. In this category every variant sells at the product's Selling Price.`);
      else if (n === null || n <= 0) errors.push(`${label}: Price must be a number above 0. Leave it blank to use the product's Selling Price.`);
      else ownPrice = n; // the ₹499–MRP policy is checked with the product
    }

    if (errors.length === before) {
      variants.push({ attributes: Object.fromEntries(fields.map((f) => [f.name, values.get(f.name)!])), stock: units!, price: ownPrice });
    }
  }

  if (colourSize) {
    const colour = fields.find((f) => f.name === "Color" || f.name === "Shade")!.name;
    const colours = [...new Set(variants.map((v) => v.attributes[colour]))];
    if (colours.length > 1) {
      const word = optionLabel(colour).toLowerCase();
      errors.push(`Only one ${word} per product in this category (found ${list(colours)}). Add each ${word} as its own product, with its own Product Ref and SKU.`);
    }
  }
  return errors.length ? { variants: [], errors } : { variants, errors };
}

const VARIANT_KEYS = ["attributes", "stock", "price"];

/**
 * Submitted variants, checked and rebuilt with the same rules. Only
 * attributes, stock and price are accepted: ids are the server's.
 */
export function variantsFromSubmitted(value: unknown, category: CategoryFieldIds): VariantsResult {
  if (value === undefined) return { variants: [], errors: [] };
  if (!Array.isArray(value)) return { variants: [], errors: ["variants must be a list."] };
  const errors: string[] = [];
  const inputs: VariantInput[] = [];
  // One more than allowed is enough for checkVariants to refuse the list.
  value.slice(0, MAX_VARIANTS_PER_PRODUCT + 1).forEach((item: unknown, i) => {
    const label = `Variant ${i + 1}`;
    const v = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : {};
    const { attributes, stock, price } = v;
    const options = attributes && typeof attributes === "object" && !Array.isArray(attributes) ? Object.entries(attributes) : [];
    const extra = Object.keys(v).filter((k) => !VARIANT_KEYS.includes(k));
    if (extra.length) {
      errors.push(`${label}: these can't be set: ${list(extra.map((k) => k.slice(0, 40)))}.`);
    } else if (!options.length || !options.every(([, o]) => typeof o === "string") || typeof stock !== "number" || typeof price !== "number") {
      errors.push(`${label} is not valid.`);
    } else {
      // A stored price of 0 is a blank Price cell.
      inputs.push({ label, options, stock, price: price === 0 ? undefined : price });
    }
  });
  return errors.length ? { variants: [], errors } : checkVariants(inputs, category);
}

/** The Instructions sheet's table of option values. */
export function variantValueGuide(): { group: string; option: string; values: string; ownValues: boolean }[] {
  return Object.entries(CATEGORY_VARIANTS).flatMap(([group, fields]) =>
    fields.map((f) => ({
      group: group.charAt(0) + group.slice(1).toLowerCase(),
      option: optionLabel(f.name),
      values: f.values.join(", "),
      ownValues: OWN_VALUES_ALLOWED.has(f.name),
    }))
  );
}
