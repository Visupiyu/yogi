// ==========================================
// YOMICO Marketplace
// lib/tax/gstRates.ts
// ==========================================
//
// The ONE source of the GST rates (%) a seller may declare for a product.
// Every consumer imports from here — server validation
// (lib/products/sellerProductValidation.ts), the seller product form
// (app/seller/components/ProductForm.tsx) and, once Combo items carry their
// own GST metadata, the Combo item validation and editor — so the list can
// never drift between them.
//
// GST-0 (no behaviour change): this is exactly the list the code accepted
// before it was centralised. It is NOT a statement of the currently notified
// rate schedule, and it carries no effective dates; replacing it with a
// confirmed, effective-dated schedule is a later, separately authorised step.
//
// What this module deliberately does NOT do:
//   - It never derives a rate from an HSN code (or an HSN prefix), and holds
//     no HSN-to-rate mapping. The seller declares the HSN and the rate
//     separately; each order line keeps its own rate.
//   - It calculates no tax. Inclusive-price extraction lives in
//     lib/sellerTax.ts (computeLineTaxSnapshot) and is unchanged.
//
// Dependency-free: safe for client components, server routes and tests.

/** The GST rates (%) a product may declare. Order is the order shown to sellers. */
export const SUPPORTED_GST_RATES = [0, 5, 12, 18, 28] as const;

/** One of SUPPORTED_GST_RATES. */
export type SupportedGstRate = (typeof SUPPORTED_GST_RATES)[number];

/**
 * The same list typed as plain numbers, for `.includes(someNumber)` checks
 * and option lists (a literal-typed tuple would not accept a `number`).
 */
export const GST_RATE_OPTIONS: readonly number[] = SUPPORTED_GST_RATES;

/**
 * Whether `value` is a supported rate. Strict: it must already BE a finite
 * number in the list — strings, null, NaN and Infinity are refused, never
 * coerced. (-0 counts as 0, exactly as Array.prototype.includes treats it.)
 */
export function isSupportedGstRate(value: unknown): value is SupportedGstRate {
  return typeof value === "number" && Number.isFinite(value) && GST_RATE_OPTIONS.includes(value);
}

/** "0, 5, 12, 18, 28" — the list as it appears in validation messages. */
export function gstRateListText(): string {
  return GST_RATE_OPTIONS.join(", ");
}
