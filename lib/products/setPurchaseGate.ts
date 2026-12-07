// ==========================================
// YOMICO Marketplace
// lib/products/setPurchaseGate.ts
// ==========================================
//
// SERVER-SIDE purchase gate for Set / Combo products — independent of the
// creation switch (lib/products/setProductsFlag.ts). OFF by default: a set
// product may be SEEN on the storefront or ORDERED only when the server
// environment sets
//
//     YOMICO_SET_PRODUCTS_PURCHASABLE=true
//
// exactly. Absent, empty or any other value is OFF. Not a NEXT_PUBLIC_
// variable: in the browser `process.env` carries no such key, so every
// client-side visibility check treats sets as hidden (fails closed). Read on
// every call, never cached.
//
// While OFF:
//   - lib/products/visibility.ts isProductVisible() returns false for a set,
//     so sets are hidden on every storefront surface and refused by every
//     order path that applies the publication rule;
//   - lib/orderPricing.ts refuses a set line explicitly with 409 (web COD
//     and web online share that pricing pass); the mobile COD and mobile
//     online routes refuse it with 409 through their visibility gate.
// Single products are never affected. Existing orders and payment intents
// are not touched (an intent created while the gate was ON still finalises:
// the customer has already paid).
//
// Independent of the creation switch: creation ON + purchase OFF lets sellers
// create sets and admins moderate them while no customer can see or buy one.
//
// Keep it OFF until the customer-facing display of set contents (P4) and the
// Customer App are ready.
//
// Dependency-free: safe for client components, server routes and tests.

export const SET_PURCHASE_GATE_ENV = "YOMICO_SET_PRODUCTS_PURCHASABLE";

export const SET_PURCHASE_UNAVAILABLE_MESSAGE =
  "Combo Products can't be ordered yet. Please remove them from your cart and try again.";

export function setPurchasesEnabled(): boolean {
  // `typeof process` guard: some client bundles have no `process` global.
  return typeof process !== "undefined" && process.env?.[SET_PURCHASE_GATE_ENV] === "true";
}

/**
 * True when `product` is a set and set purchasing is OFF. Uses the same
 * "set" test as lib/products/setContents.ts listingTypeOf (only the exact
 * value "set" is a set; anything else is a single product).
 */
export function isSetPurchaseBlocked(product: unknown): boolean {
  const listingType = (product as { listingType?: unknown } | null | undefined)?.listingType;
  return listingType === "set" && !setPurchasesEnabled();
}
