
// Shared, paged, cached read of the customer-visible catalog (client only).
//
// Firestore has no substring / full-text search, so storefront text search and
// the Navbar's search suggestions read product documents and match them in
// the browser.
//
// This module provides:
// - Paged catalog reads ordered by document ID.
// - A safety limit reported through `truncated`.
// - A shared two-minute cache and in-flight request.
// - Set purchase-gate filtering.
// - Hidden-category filtering refreshed on every call.
//
// Failed reads are never cached.

import {
  collection,
  documentId,
  getDocs,
  limit,
  orderBy,
  query,
  startAfter,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
} from "firebase/firestore";

import { db } from "@/lib/firebase";
import { isStorefrontVisible } from "@/lib/products/legacyDisplay";
import type { VisibilityOptions } from "@/lib/products/visibility";
import {
  getHiddenCategoryIds,
  isProductInHiddenCategory,
} from "@/lib/catalog/categoryVisibility";

export const CATALOG_PAGE_SIZE = 300;
export const CATALOG_MAX_PRODUCTS = 10000;

const CACHE_MS = 2 * 60 * 1000;

export type CatalogProduct = {
  id: string;
  data: Record<string, any>;
};

export type CatalogScan = {
  products: CatalogProduct[];
  truncated: boolean;
};

let cached: { at: number; scan: CatalogScan } | null = null;
let inFlight: Promise<CatalogScan> | null = null;

async function readCatalog(): Promise<CatalogScan> {
  const products: CatalogProduct[] = [];
  let cursor: QueryDocumentSnapshot | null = null;
  let scanned = 0;
  let truncated = false;

  for (;;) {
    const page: QuerySnapshot = await getDocs(
      cursor
        ? query(
            collection(db, "products"),
            orderBy(documentId()),
            startAfter(cursor),
            limit(CATALOG_PAGE_SIZE)
          )
        : query(
            collection(db, "products"),
            orderBy(documentId()),
            limit(CATALOG_PAGE_SIZE)
          )
    );

    page.forEach((docSnap) => {
      const data = docSnap.data();

      // Keep Set products in the shared scan so each caller can
      // apply its own server-reported purchase gate.
      // Blocked, pending and rejected products remain excluded.
      if (isStorefrontVisible(data, { setPurchasable: true })) {
        products.push({ id: docSnap.id, data });
      }
    });

    scanned += page.size;

    if (page.size < CATALOG_PAGE_SIZE) {
      break;
    }

    if (scanned >= CATALOG_MAX_PRODUCTS) {
      truncated = true;
      break;
    }

    cursor = page.docs[page.docs.length - 1];
  }

  return { products, truncated };
}

function scanOnce(): Promise<CatalogScan> {
  if (cached && Date.now() - cached.at < CACHE_MS) {
    return Promise.resolve(cached.scan);
  }

  if (inFlight) {
    return inFlight;
  }

  inFlight = readCatalog()
    .then((scan) => {
      cached = {
        at: Date.now(),
        scan,
      };

      return scan;
    })
    .finally(() => {
      inFlight = null;
    });

  return inFlight;
}

/**
 * Returns customer-visible products.
 *
 * The product scan is cached for two minutes.
 * Hidden categories are re-read on every call.
 * Set products are excluded unless the caller explicitly supplies
 * setPurchasable: true.
 */
export async function getVisibleCatalog(
  options?: VisibilityOptions
): Promise<CatalogScan> {
  const hiddenIds = await getHiddenCategoryIds();
  const scan = await scanOnce();

  const visibleProducts = scan.products.filter(({ data }) => {
    return (
      isStorefrontVisible(data, options) &&
      !isProductInHiddenCategory(data, hiddenIds)
    );
  });

  return {
    products: visibleProducts,
    truncated: scan.truncated,
  };
}
