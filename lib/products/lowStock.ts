// ==========================================
// YOMICO Marketplace
// lib/products/lowStock.ts
// ==========================================
//
// Smart Low-Stock Alerts (V1) — which of a seller's products (or variants)
// are out of stock or at / below their low-stock threshold. Read-only: it
// never changes stock.
//
// Threshold: the product's existing `minStock` (the "Low stock alert" value
// the product form already sets; Bulk Upload defaults it to 5). One threshold
// per product; for a variant product it applies to EACH variant.
//
// Stock: follows lib/products/inventory.ts (Strategy 1). For a product with
// stock-bearing variants each variant's own `stock` is authoritative and is
// checked on its own — the aggregate product.stock is never used for it (a
// shirt with M at 0 and L at 40 has M out of stock, not 40 units "available").
// Every other product (no variants, or the mobile catalogue's non-stock
// {label, options} shape) uses product.stock, as checkout does.
//
// Archived products are off sale and not listed.
//
// Dependency-free apart from shared pure modules.

import { hasStockBearingVariants } from "@/lib/products/inventory";
import { productModerationStatus, type ModerationStatus } from "@/lib/products/visibility";
import { variantDimensions } from "@/lib/products/variantSelection";

/** Used when a product has no valid minStock of its own (matches the form's default). */
export const DEFAULT_LOW_STOCK_THRESHOLD = 5;
/** Highest threshold a seller may set. */
export const MAX_LOW_STOCK_THRESHOLD = 100000;

export type StockLevel = "out" | "low";

export type LowStockItem = {
  productId: string;
  productNumber: string;
  sku: string;
  title: string;
  image: string;
  /** The product's moderation status (live / pending / rejected / blocked). */
  status: ModerationStatus;
  threshold: number;
  /** Set when the alert is for one variant of the product. */
  variantId: string | null;
  variantLabel: string | null;
  stock: number;
  level: StockLevel;
};

export type LowStockReport = {
  items: LowStockItem[];
  summary: { out: number; low: number; products: number };
};

const str = (v: unknown) => (typeof v === "string" ? v : "");
const stockOf = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
};

/** The product's low-stock threshold: its own minStock when valid, else the default. */
export function lowStockThreshold(product: { minStock?: unknown }): number {
  const t = product?.minStock;
  return typeof t === "number" && Number.isSafeInteger(t) && t >= 0 && t <= MAX_LOW_STOCK_THRESHOLD ? t : DEFAULT_LOW_STOCK_THRESHOLD;
}

/** A threshold the seller submitted, checked. */
export function validateLowStockThreshold(value: unknown): { ok: true; threshold: number } | { ok: false; error: string } {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_LOW_STOCK_THRESHOLD) {
    return { ok: false, error: `The alert level must be a whole number from 0 to ${MAX_LOW_STOCK_THRESHOLD}.` };
  }
  return { ok: true, threshold: value };
}

export function stockLevel(stock: number, threshold: number): StockLevel | null {
  if (stock <= 0) return "out";
  if (stock <= threshold) return "low";
  return null;
}

/** The low-stock alerts of ONE product (one per low variant, or one for the product). */
export function lowStockItemsFor(productId: string, product: Record<string, unknown>): LowStockItem[] {
  const status = productModerationStatus(product as never);
  if (status === "archived") return [];
  const threshold = lowStockThreshold(product);
  const images = Array.isArray(product.images) ? product.images : [];
  const base = {
    productId,
    productNumber: str(product.productNumber),
    sku: str(product.sku),
    title: str(product.title) || str(product.name) || "Untitled product",
    image: str(product.thumbnail) || str(images[0]),
    status,
    threshold,
  };

  if (hasStockBearingVariants(product.variants)) {
    const variants = (product.variants as Record<string, unknown>[]).filter((v) => v && typeof v.id === "string" && v.id);
    const dims = variantDimensions(variants as never);
    const out: LowStockItem[] = [];
    for (const v of variants) {
      const stock = stockOf(v.stock);
      const level = stockLevel(stock, threshold);
      if (!level) continue;
      const attrs = (v.attributes && typeof v.attributes === "object" ? v.attributes : {}) as Record<string, unknown>;
      const label = dims.map((d) => str(attrs[d])).filter(Boolean).join(" / ") || "Variant";
      out.push({ ...base, variantId: v.id as string, variantLabel: label, stock, level });
    }
    return out;
  }

  const stock = stockOf(product.stock);
  const level = stockLevel(stock, threshold);
  return level ? [{ ...base, variantId: null, variantLabel: null, stock, level }] : [];
}

/** Every alert across the seller's products: out of stock first, then lowest stock. */
export function buildLowStockReport(products: { id: string; data: Record<string, unknown> }[]): LowStockReport {
  const items = products.flatMap((p) => lowStockItemsFor(p.id, p.data));
  items.sort(
    (a, b) =>
      (a.level === b.level ? 0 : a.level === "out" ? -1 : 1) ||
      a.stock - b.stock ||
      a.title.localeCompare(b.title) ||
      (a.variantLabel || "").localeCompare(b.variantLabel || "")
  );
  return {
    items,
    summary: {
      out: items.filter((i) => i.level === "out").length,
      low: items.filter((i) => i.level === "low").length,
      products: new Set(items.map((i) => i.productId)).size,
    },
  };
}
