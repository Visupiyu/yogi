// Cell helpers shared by the bulk-upload rules (lib/products/bulkUpload.ts,
// bulkVariants.ts, bulkSpecifications.ts). Strict: nothing is guessed.
// Dependency-free: safe for the browser, the server and plain-Node tests.

/** A product's stored category fields, which decide its options and names. */
export type CategoryFieldIds = { categoryId?: string; subCategoryId?: string; leafCategoryId?: string };

/** A heading as compared: case, spaces, punctuation and (notes) ignored. */
export const headerKey = (h: unknown) =>
  String(h ?? "").toLowerCase().replace(/\(.*?\)/g, "").replace(/[^a-z0-9]/g, "");

export const isBlank = (v: unknown) => v === undefined || v === null || String(v).trim() === "";

export const text = (v: unknown) => (isBlank(v) ? "" : String(v).replace(/\s+/g, " ").trim());

/** Like text, but keeps the seller's line breaks. */
export const longText = (v: unknown) => (isBlank(v) ? "" : String(v).replace(/\r\n?/g, "\n").trim());

/** A name as compared: Unicode form (NFKC), case and spacing ignored. */
export const nameKey = (name: string) => name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

/** An option value as compared: like nameKey, and "8GB" is "8 GB". */
export const valueKey = (value: string) => nameKey(value).replace(/ /g, "");

/**
 * A seller's own option value or specification name: starts with a letter or
 * number, so never an Excel error ("#REF!") or a name Firestore reserves
 * ("__proto__").
 */
export const PLAIN_NAME = new RegExp("^[\\p{L}\\p{N}][\\p{L}\\p{N}\\p{M} .,/+&()%°'\"’”_-]*$", "u");

/** A number from a cell: a real number, or text like "1,299" / "₹799" / "18%". */
export function numberCell(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  const s = v.trim().replace(/^₹\s*/, "").replace(/\s*%$/, "").replace(/,/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
