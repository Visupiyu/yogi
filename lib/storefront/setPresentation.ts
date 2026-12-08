// ==========================================
// YOMICO Marketplace
// lib/storefront/setPresentation.ts
// ==========================================
//
// Customer-facing wording for Combo products (stored listingType "set"): the product page,
// product cards, the cart, the customer's orders and order emails. Pure and
// dependency-free (apart from setContentsForm's tolerant display reader), so
// every label is unit-tested.
//
// A set is sold and stocked as COMPLETE SETS: its price is per set, its stock
// is the number of complete sets, and a quantity of 2 means two whole sets.
// The pieces inside one set are listed separately ("What's in the set").
//
// Two sources, never mixed:
//   - a PRODUCT (product page, cards, cart) — its current stored contents;
//   - an ORDER LINE (customer orders, emails) — the immutable snapshot copied
//     onto the line when it was ordered (P2). An old order is NEVER rebuilt
//     from the product as it is today.
// Single products return isSet:false and every label is the existing one.
// All text is plain; callers render it as React text or escape it for HTML.

import { setDisplayOf, type SetDisplayEntry } from "@/lib/products/setContentsForm";

export type SetPresentation = {
  isSet: boolean;
  /** Pieces in one complete set; null when the stored contents are unusable. */
  pieceCount: number | null;
  entries: SetDisplayEntry[];
  /** The stored contents are missing or invalid — no list is shown. */
  contentsUnavailable: boolean;
};

const NOT_A_SET: SetPresentation = { isSet: false, pieceCount: null, entries: [], contentsUnavailable: false };

/** For a product document / normalised product, or for an order line snapshot. */
export function setPresentationOf(source: unknown): SetPresentation {
  const display = setDisplayOf(source);
  if (!display.isSet) return NOT_A_SET;
  if (display.invalid) return { isSet: true, pieceCount: null, entries: [], contentsUnavailable: true };
  return { isSet: true, pieceCount: display.pieceCount, entries: display.entries, contentsUnavailable: false };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Card / page badge: "Combo · 3 pieces" (or just "Combo"). Empty for a single product. */
export function setBadgeText(p: SetPresentation): string {
  if (!p.isSet) return "";
  return p.pieceCount ? `Combo · ${plural(p.pieceCount, "piece", "pieces")}` : "Combo";
}

/**
 * The Combo badge text for ANY customer product tile, or "" for a single
 * product. Works on a stored product document (listingType / setContents) and
 * on a tile object already mapped by lib/products/legacyDisplay.ts
 * (toLegacyProduct, which carries `setLabel` but not listingType). When the
 * object carries listingType, that — not a passed-in label — decides, so a
 * stray label can never turn a single product into a Combo. Display only.
 */
export function comboBadgeLabel(product: unknown): string {
  if (!product || typeof product !== "object") return "";
  const p = product as { listingType?: unknown; setLabel?: unknown };
  if ("listingType" in p && p.listingType !== undefined) return setBadgeText(setPresentationOf(product));
  return typeof p.setLabel === "string" && p.setLabel.startsWith("Combo") ? p.setLabel : "";
}

/** Shown beside the price on the product page: "per Combo of 3 pieces" (or "per Combo"). Empty for a single product. */
export function setPriceSuffix(p: SetPresentation): string {
  if (!p.isSet) return "";
  return p.pieceCount ? `per Combo of ${plural(p.pieceCount, "piece", "pieces")}` : "per Combo";
}

/** A quantity of Combos: "1 Combo" / "2 Combos"; for a single product just the number. */
export function setQuantityText(p: SetPresentation, qty: number): string {
  const n = Number.isFinite(qty) ? qty : 0;
  return p.isSet ? plural(n, "Combo", "Combos") : String(n);
}

/** Low-stock wording: "only 3 Combos left" / "only 3 left". */
export function lowStockText(p: SetPresentation, stock: number): string {
  return p.isSet ? `only ${plural(stock, "Combo", "Combos")} left` : `only ${stock} left`;
}

/** One line of plain text for an email or summary: "Kurti × 1, Pant × 1, Dupatta × 1". */
export function setContentsSummary(p: SetPresentation): string {
  if (!p.isSet || p.entries.length === 0) return "";
  return p.entries.map((e) => `${e.name} × ${e.qty}`).join(", ");
}
