// How the product page turns a stored specification key into its label.
//
// product.specifications is a plain { key: value } map written by the seller's
// SpecificationForm: a predefined field id ("material"), a universal field id
// (universalSpecFields.ts), or a custom name the seller typed.

import { categoryFields } from "@/lib/catalog/categoryFields";
import { UNIVERSAL_SPEC_FIELDS } from "@/lib/catalog/universalSpecFields";

export type SpecificationField = { id: string; label?: string };

/**
 * The predefined fields for a product's category — the same rule as
 * app/seller/components/SpecificationForm: the most specific category that has
 * an entry in categoryFields, used only when that entry is a list. Some entries
 * (e.g. REFRIGERATORS, SOFAS, NOVELS) are objects of grouped field names
 * instead; like the form, those have no predefined fields, and there is no
 * fallback to a less specific category.
 */
export function specificationFieldsFor(category: {
  leafCategoryId?: string;
  subCategoryId?: string;
  categoryId?: string;
}): SpecificationField[] {
  const entry: unknown =
    categoryFields[category.leafCategoryId ?? ""] ??
    categoryFields[category.subCategoryId ?? ""] ??
    categoryFields[category.categoryId ?? ""];

  return Array.isArray(entry) ? entry : [];
}

/** The label for a stored key; a custom specification is its own label. */
export function specificationLabel(
  fields: SpecificationField[],
  key: string
): string {
  const match =
    fields.find((field) => field.id === key) ||
    UNIVERSAL_SPEC_FIELDS.find((field) => field.id === key);

  return match?.label || key;
}
