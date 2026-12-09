import { doc, getDoc } from "firebase/firestore";
import type { CatalogNode } from "@/lib/catalog/catalogTree";
import { findNodeById, findNodeByName } from "@/lib/catalog/categoryUtils";
import { db } from "@/lib/firebase";

/**
 * Customer-facing category visibility. Hidden categories remain in the
 * catalog tree and Firestore; this setting only controls storefront discovery.
 * Admin can override this list through settings/categoryVisibility.
 */
export const DEFAULT_HIDDEN_CATEGORY_IDS = [
  "APPLIANCES",
  "BOOKS",
  "MOBILES",
  "FURNITURE",
  "ELECTRONICS",
  "KIDS_FASHION",
] as const;

export const CATEGORY_VISIBILITY_SETTINGS_ID = "categoryVisibility";

export async function getHiddenCategoryIds(): Promise<string[]> {
  const snapshot = await getDoc(
    doc(db, "settings", CATEGORY_VISIBILITY_SETTINGS_ID)
  );
  if (!snapshot.exists()) return [...DEFAULT_HIDDEN_CATEGORY_IDS];

  const value = snapshot.data().hiddenCategoryIds;
  if (!Array.isArray(value) || !value.every((id) => typeof id === "string")) {
    // A malformed settings document must not accidentally expose all
    // categories. Fall back to the agreed initial hidden list.
    return [...DEFAULT_HIDDEN_CATEGORY_IDS];
  }
  return [...new Set(value)];
}

export function isCategoryVisible(
  categoryId: string,
  hiddenCategoryIds: readonly string[]
): boolean {
  return !hiddenCategoryIds.includes(categoryId);
}

/** Resolve any nested category to its top-level visibility owner. */
export function getRootCategoryId(node: CatalogNode | undefined): string {
  let current = node;
  while (current?.parentId) {
    const parent = findNodeById(current.parentId);
    if (!parent) break;
    current = parent;
  }
  return current?.id || "";
}

/**
 * Resolve a product's category to the top-level category that owns its
 * storefront visibility. Supports current category IDs and legacy category
 * display names. Category IDs are preferred because names can be ambiguous.
 */
export function getProductRootCategoryId(product: {
  categoryId?: unknown;
  category?: unknown;
}): string {
  const rawId = typeof product.categoryId === "string" ? product.categoryId.trim() : "";
  const rawName = typeof product.category === "string" ? product.category.trim() : "";

  const byId = rawId ? findNodeById(rawId) : undefined;
  if (byId) return getRootCategoryId(byId);

  const knownRootIds = new Set<string>(DEFAULT_HIDDEN_CATEGORY_IDS);
  for (const candidate of [rawId, rawName]) {
    if (!candidate) continue;
    const normalized = candidate.toUpperCase()
      .replace(/[^A-Z0-9]+/g, "_")
      .replace(/^_|_$/g, "");
    for (const id of knownRootIds) {
      if (normalized === id || normalized.startsWith(`${id}_`)) return id;
    }
  }

  // Prefer the categoryId when it resolves; otherwise allow the legacy
  // category display name to identify a top-level or nested catalog node.
  const byName = rawName ? findNodeByName(rawName) : undefined;
  return byName ? getRootCategoryId(byName) : "";
}

export function isProductInHiddenCategory(
  product: { categoryId?: unknown; category?: unknown },
  hiddenCategoryIds: readonly string[]
): boolean {
  const rootId = getProductRootCategoryId(product);
  return rootId !== "" && hiddenCategoryIds.includes(rootId);
}
