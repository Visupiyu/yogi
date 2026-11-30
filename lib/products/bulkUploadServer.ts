// SERVER-ONLY (node:crypto). Bulk Product Upload helpers that do not belong in
// the browser-safe lib/products/bulkUpload.ts.
import crypto from "node:crypto";
import { normalizeSku } from "@/lib/products/bulkUpload";
import type { BulkVariant } from "@/lib/products/bulkVariants";

/**
 * Checked variants as they are stored, each with a new id — the { id,
 * attributes, stock, price } shape and random UUID of the seller's
 * VariantSelector. Cart and order lines identify a variant by this id.
 */
export function withVariantIds(variants: unknown): (BulkVariant & { id: string })[] {
  return (variants as BulkVariant[]).map((v) => ({ id: crypto.randomUUID(), ...v }));
}

/**
 * The product document id a bulk-uploaded SKU is created under: stable for
 * (seller, SKU) and opaque (neither appears in it). Creating it with a
 * create-only transaction is what makes a repeated upload of the same SKU a
 * no-op instead of a second product.
 */
export function bulkProductDocId(uid: string, sku: string): string {
  // A blank SKU would give every blank row of a seller the same id, so only
  // the first would ever be created. Those rows use autoSkuProductDocId.
  if (!normalizeSku(sku)) throw new Error("bulkProductDocId needs a SKU.");
  const hash = crypto.createHash("sha256").update(`${uid}\u0000${normalizeSku(sku)}`).digest("hex");
  return `bp_${hash.slice(0, 32)}`;
}

/**
 * The product document id of a row whose SKU cell is blank: stable for
 * (seller, productFingerprint), so it plays the same create-only role as
 * bulkProductDocId. A SKU can't contain NUL, so this hash input can never
 * equal a SKU one. Frozen as "auto-v1": see productFingerprint.
 */
export function autoSkuProductDocId(uid: string, fingerprint: string): string {
  if (!fingerprint) throw new Error("autoSkuProductDocId needs a fingerprint.");
  const hash = crypto.createHash("sha256").update(`${uid}\u0000auto-v1\u0000${fingerprint}`).digest("hex");
  return `bp_${hash.slice(0, 32)}`;
}

/** Up to three A-Z0-9 characters of `value` (accents dropped), or GEN. */
function skuPrefix(value: unknown): string {
  const clean = String(value ?? "").normalize("NFKD").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return clean.slice(0, 3) || "GEN";
}

/**
 * The SKU YOMICO gives a product: category, brand and the digits of its
 * just-minted product number (PCT000123), e.g. FAS-LUM-P000123. The number is
 * never reused, so only a SKU the seller typed can already equal it; then -2,
 * -3, … is added. `taken` holds normalizeSku values.
 */
export function generateBulkSku(
  product: { categoryId?: unknown; brand?: unknown },
  productNumber: string,
  taken: ReadonlySet<string>
): string {
  const base = `${skuPrefix(product.categoryId)}-${skuPrefix(product.brand)}-P${productNumber.replace(/\D/g, "")}`;
  let sku = base;
  for (let n = 2; taken.has(normalizeSku(sku)); n++) sku = `${base}-${n}`;
  return sku;
}
