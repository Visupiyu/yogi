import { doc, getDoc } from "firebase/firestore";
import type { CatalogNode } from "@/lib/catalog/catalogTree";
import { findNodeById } from "@/lib/catalog/categoryUtils";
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
