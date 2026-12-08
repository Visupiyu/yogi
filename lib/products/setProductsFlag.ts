// ==========================================
// YOMICO Marketplace
// lib/products/setProductsFlag.ts
// ==========================================
//
// SERVER-SIDE feature switch for creating Set / Combo products
// (lib/products/setContents.ts). OFF by default: Set products may be created
// ONLY when the server environment sets
//
//     YOMICO_SET_PRODUCTS_ENABLED=true
//
// exactly. Absent, empty or any other value is OFF. It is deliberately not a
// NEXT_PUBLIC_ variable, so it never reaches the browser and cannot be turned
// on from the client. Read on every request (not cached at module load), so
// a change takes effect on the next request.
//
// It gates CREATION only. It never hides, edits or blocks orders of a set
// that already exists, and has no effect on single products.
//
// Keep it OFF in production until the Customer App can display set contents.

export const SET_PRODUCTS_FLAG_ENV = "YOMICO_SET_PRODUCTS_ENABLED";

export function setProductsEnabled(): boolean {
  return process.env[SET_PRODUCTS_FLAG_ENV] === "true";
}
