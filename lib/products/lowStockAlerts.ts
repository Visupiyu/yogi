// ==========================================
// YOMICO Marketplace
// lib/products/lowStockAlerts.ts
// ==========================================
//
// Smart Low-Stock Alerts — the daily digest (V1). Decides which of a
// seller's low / out-of-stock items are NEW since the last digest, and words
// the one in-app notification that tells them. The low-stock rule itself
// (per-variant stock, the product's alert level, archived excluded) is
// lib/products/lowStock.ts, unchanged; this only adds "have we already said
// so?" on top of it.
//
// Alert state (lowStockAlertState/{sellerUid}, server-only) remembers, per
// item ("productId" or "productId:variantId"), the level last reported:
//   - an item not in the state, now low or out  -> NEW (reported, remembered);
//   - remembered "low", now "out"               -> NEW again (it got worse);
//   - remembered "out", now "low" (partly
//     restocked but still at / under its level) -> not new; remembered as "low",
//     so selling out again alerts again;
//   - remembered, no longer low (restocked
//     above its level, archived or deleted)     -> dropped from the state, so a
//     later drop alerts again.
// Re-running with the same stock reports nothing (idempotent).
//
// Dependency-free.

import type { LowStockItem, StockLevel } from "@/lib/products/lowStock";

export type AlertState = Record<string, StockLevel>;

/** The item's key in the alert state: one product, or one variant of it. */
export function alertKey(item: Pick<LowStockItem, "productId" | "variantId">): string {
  return item.variantId ? `${item.productId}:${item.variantId}` : item.productId;
}

/** A stored state, reduced to valid entries (anything else is ignored). */
export function readAlertState(raw: unknown): AlertState {
  const items = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { items?: unknown }).items : null;
  const out: AlertState = {};
  if (items && typeof items === "object" && !Array.isArray(items)) {
    for (const [k, v] of Object.entries(items as Record<string, unknown>)) {
      if (k && (v === "low" || v === "out")) out[k] = v;
    }
  }
  return out;
}

export type AlertDiff = {
  /** Items to report now (new, or worsened from low to out). */
  newAlerts: LowStockItem[];
  /** The state to remember: exactly the items low / out right now. */
  nextState: AlertState;
  /** Whether nextState differs from the stored state. */
  changed: boolean;
};

export function diffLowStockAlerts(previous: AlertState, current: LowStockItem[]): AlertDiff {
  const nextState: AlertState = {};
  const newAlerts: LowStockItem[] = [];
  for (const item of current) {
    const key = alertKey(item);
    if (nextState[key]) continue; // one entry per item
    nextState[key] = item.level;
    const before = previous[key];
    if (!before || (before === "low" && item.level === "out")) newAlerts.push(item);
  }
  const sameKeys = Object.keys(previous).length === Object.keys(nextState).length;
  const changed = !sameKeys || Object.entries(nextState).some(([k, v]) => previous[k] !== v);
  return { newAlerts, nextState, changed };
}

/** Most items named in one notification; the rest are counted. */
export const DIGEST_ITEMS_SHOWN = 3;

export type LowStockDigest = {
  userId: string;
  role: "seller";
  type: "inventory";
  title: string;
  message: string;
  read: false;
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const nameOf = (i: LowStockItem) => (i.variantLabel ? `${i.title} (${i.variantLabel})` : i.title);

/** The one notification for a seller's new alerts (out of stock listed first). */
export function lowStockDigest(sellerUid: string, newAlerts: LowStockItem[]): LowStockDigest {
  const items = [...newAlerts].sort((a, b) => (a.level === b.level ? a.stock - b.stock : a.level === "out" ? -1 : 1));
  const out = items.filter((i) => i.level === "out").length;
  const low = items.length - out;
  const title = [
    out ? `${plural(out, "item", "items")} out of stock` : "",
    low ? `${plural(low, "item", "items")} running low` : "",
  ].filter(Boolean).join(", ");
  const named = items.slice(0, DIGEST_ITEMS_SHOWN).map((i) => (i.level === "out" ? `${nameOf(i)} is out of stock` : `${nameOf(i)} has ${i.stock} left`));
  const more = items.length - named.length;
  return {
    userId: sellerUid,
    role: "seller",
    type: "inventory",
    title: `⚠️ ${title.charAt(0).toUpperCase()}${title.slice(1)}`,
    message: `${named.join("; ")}${more > 0 ? `; and ${plural(more, "more item", "more items")}` : ""}. Restock from Inventory → Low Stock Alerts.`,
    read: false,
  };
}
