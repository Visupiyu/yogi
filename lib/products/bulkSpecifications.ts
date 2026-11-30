// ==========================================
// YOMICO Marketplace
// lib/products/bulkSpecifications.ts
// ==========================================
//
// Bulk upload's Specifications cell ("Material: Cotton; Fit: Regular") and the
// server's re-check of the result. Stored exactly as the seller's
// SpecificationForm stores it — a plain { key: value } map of text:
//
//   - a category with predefined fields takes only those fields (key = field
//     id), and a dropdown field only its own options, as on the form;
//   - any other category takes the universal fields and the seller's own names.
//
// Like the form, no field has to be filled in. Anything unclear is reported,
// never dropped, merged or guessed. Safe for the browser, the server and
// plain-Node tests.

import { specificationFieldsFor, type SpecificationField } from "@/lib/catalog/specificationLabels";
import { UNIVERSAL_SPEC_FIELDS } from "@/lib/catalog/universalSpecFields";
import { PLAIN_NAME, longText, nameKey, text, type CategoryFieldIds } from "@/lib/products/bulkCells";

export const MAX_SPECIFICATIONS = 40;
const MAX_NAME = 60;
const MAX_VALUE = 300;

const FORMAT_HINT = 'Write each one as "Name: Value" and put ; between them, e.g. Material: Cotton; Fit: Regular.';

/** The product page already shows these; as custom names they'd appear twice. */
const OWN_COLUMN_NAMES = new Set(["brand", "category"]);

type Field = SpecificationField & { type?: string; options?: string[] };

const labelOf = (f: Field) => f.label || f.id;
/** The options a field is limited to (dropdowns only, as on the form), or []. */
const optionsOf = (f: Field): string[] => (f.type === "select" ? f.options || [] : []);

export type SpecificationsResult = { specifications: Record<string, string>; errors: string[] };

/** Name/value pairs as a product's specifications, with every problem found. */
function checkPairs(pairs: readonly (readonly [string, string])[], category: CategoryFieldIds): SpecificationsResult {
  if (pairs.length > MAX_SPECIFICATIONS) {
    return { specifications: {}, errors: [`Specifications: at most ${MAX_SPECIFICATIONS} per product.`] };
  }
  const predefined: Field[] = specificationFieldsFor(category);
  const fields: Field[] = predefined.length ? predefined : UNIVERSAL_SPEC_FIELDS;
  const errors: string[] = [];
  const unknown: string[] = [];
  const found = new Map<string, [string, string]>();

  for (const [rawName, rawValue] of pairs) {
    const name = text(rawName);
    const value = text(rawValue);
    const shown = `"${name.slice(0, MAX_NAME)}"`;
    if (!name || !value) {
      errors.push(`Specifications: ${name ? `${shown} has no value` : `"${value.slice(0, 60)}" has no name`}. ${FORMAT_HINT}`);
      continue;
    }
    const field = fields.find((f) => nameKey(labelOf(f)) === nameKey(name) || nameKey(f.id) === nameKey(name));
    if (!field && predefined.length) {
      unknown.push(shown);
      continue;
    }
    if (!field && (name.length > MAX_NAME || !PLAIN_NAME.test(name))) {
      errors.push(`Specifications: the name ${shown} must start with a letter or number, use only letters, numbers and common punctuation, and have at most ${MAX_NAME} characters.`);
      continue;
    }
    if (!field && OWN_COLUMN_NAMES.has(nameKey(name))) {
      errors.push(`Specifications: leave out ${shown}. It comes from the product's own column.`);
      continue;
    }
    const key = field ? field.id : name;
    if (found.has(nameKey(key))) {
      errors.push(`Specifications: "${field ? labelOf(field) : name}" is listed more than once. Keep one.`);
      continue;
    }
    // Kept even when its value is refused below, so a repeat is still found.
    found.set(nameKey(key), [key, value]);

    const options = field ? optionsOf(field) : [];
    if (value.length > MAX_VALUE) {
      errors.push(`Specifications: the value of ${shown} must be at most ${MAX_VALUE} characters.`);
    } else if (/(^|\D):|:(\D|$)/.test(value)) {
      // "Cotton, Fit: Regular" is two specifications without their ";". Only
      // a colon between digits ("16:9") can be part of a value.
      errors.push(`Specifications: the value of ${shown} contains ":" — a ; may be missing. ${FORMAT_HINT}`);
    } else if (options.length) {
      const option = options.find((o) => nameKey(o) === nameKey(value));
      if (option) found.set(nameKey(key), [key, option]);
      else errors.push(`Specifications: "${value.slice(0, 60)}" is not a choice for ${shown}. Use one of: ${options.join(", ")}.`);
    }
  }
  if (unknown.length) {
    errors.push(`Specifications: this category has no ${unknown.slice(0, 5).join(", ")}. It has: ${predefined.map(labelOf).join(", ")}.`);
  }
  return { specifications: errors.length ? {} : Object.fromEntries(found.values()), errors };
}

/** A Specifications cell as a product's specifications. Blank = none. */
export function specificationsFromCell(cell: unknown, category: CategoryFieldIds): SpecificationsResult {
  const errors: string[] = [];
  const pairs: [string, string][] = [];
  for (const part of longText(cell).replace(/：/g, ":").replace(/；/g, ";").split(/[;\n]/)) {
    const pair = text(part);
    if (!pair) continue; // e.g. after a final ";"
    const colon = pair.indexOf(":");
    if (colon < 0) errors.push(`Specifications: "${pair.slice(0, 60)}" is not a name and a value. ${FORMAT_HINT}`);
    else pairs.push([pair.slice(0, colon), pair.slice(colon + 1)]);
  }
  const checked = checkPairs(pairs, category);
  errors.push(...checked.errors);
  return { specifications: errors.length ? {} : checked.specifications, errors };
}

/** Submitted specifications, checked and rebuilt with the same rules. */
export function specificationsFromSubmitted(value: unknown, category: CategoryFieldIds): SpecificationsResult {
  if (value === undefined) return { specifications: {}, errors: [] };
  const pairs = value && typeof value === "object" && !Array.isArray(value) ? Object.entries(value) : null;
  if (!pairs || !pairs.every((p): p is [string, string] => typeof p[1] === "string")) {
    return { specifications: {}, errors: ["specifications must be names with text values."] };
  }
  return checkPairs(pairs, category);
}

/**
 * The names a category is limited to and their choices ("" = any text), for
 * the template. Empty when the seller may use their own names.
 */
export function specificationGuideFor(category: CategoryFieldIds): { name: string; choices: string }[] {
  return (specificationFieldsFor(category) as Field[]).map((f) => ({ name: labelOf(f), choices: optionsOf(f).join(", ") }));
}
