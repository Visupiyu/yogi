// ==========================================
// YOMICO Marketplace
// lib/products/visibility.ts
// ==========================================
//
// The ONE product-publication rule. Every customer-facing product surface
// (storefront lists, the product page, AI customer tools) and every server
// order path uses these helpers, so "can a customer see / buy this product"
// has a single answer.
//
// A product is customer-visible only when BOTH hold:
//   1. it is approved for sale — `approvalStatus` is "approved", OR the
//      product has no `approvalStatus` at all (the catalog that existed
//      before the approval gate), and
//   2. it is not blocked — `active !== false`.
//
// Why `approvalStatus` and not the older `approved` boolean: the legacy
// seller form wrote `approved: false` onto nearly every existing product and
// nothing ever set it to true, so `approved` cannot distinguish a live legacy
// product from one awaiting review. `approvalStatus` is written only by the
// server — "pending" at seller creation (app/api/seller/create-product), then
// "approved" / "rejected" by an admin (app/api/admin/products/[id]/moderation)
// — so its ABSENCE reliably means "pre-gate product", which stays visible.
// `approved` is still kept in step by the moderation route for display, but
// it is never read for visibility.
//
// Any unknown approvalStatus value fails closed (hidden), and `active` keeps
// the existing `!== false` test so a product with no `active` field stays
// visible exactly as before.
//
// Set / Combo products (listingType "set") are additionally hidden while the
// set PURCHASE gate is OFF (lib/products/setPurchaseGate.ts, server-only and
// OFF by default) — so no storefront surface shows one and no order path
// that applies this rule accepts one. Single products are unaffected.
// isApprovedForSale (moderation state) deliberately does NOT apply the gate:
// sellers and admins still see a set's real moderation status.
//
// Dependency-free (apart from the equally dependency-free purchase gate):
// safe for client components, server routes and tests.

import { isSetPurchaseBlocked } from "./setPurchaseGate";

export type ApprovalStatus = "pending" | "approved" | "rejected";

/** What an admin or seller sees as the product's moderation state. */
export type ModerationStatus = "pending" | "rejected" | "blocked" | "live" | "archived";

type ModeratableProduct =
  | { active?: unknown; approvalStatus?: unknown; archived?: unknown; listingType?: unknown }
  | null
  | undefined;

/** Approved for sale: approvalStatus "approved", or no approvalStatus (pre-gate catalog). */
export function isApprovedForSale(product: ModeratableProduct): boolean {
  const status = product?.approvalStatus;
  return status === undefined || status === null || status === "approved";
}

/**
 * The canonical rule: approved for sale AND not blocked AND not archived by
 * its seller. An archived product always also carries active:false (set by
 * app/api/seller/product-status), so the archived test is defence in depth.
 * A set is also hidden while the set purchase gate is OFF.
 */
export function isProductVisible(product: ModeratableProduct, options?: VisibilityOptions): boolean {
  if (!product) return false;
  if (isSetPurchaseBlocked(product) && !browserReportsSetPurchasable(options)) return false;
  return product.active !== false && product.archived !== true && isApprovedForSale(product);
}

/**
 * The purchase-gate value a BROWSER surface obtained from the server
 * (GET /api/storefront/set-availability, lib/storefront/setAvailabilityClient
 * .ts). In the browser `process.env` carries no gate, so without this every
 * set is hidden; with it, the browser agrees with the server.
 */
export type VisibilityOptions = { setPurchasable?: boolean };

// The explicit value is honoured ONLY in a browser and ONLY when it is exactly
// `true`. On the server the environment gate (lib/products/setPurchaseGate.ts)
// stays the sole authority — a server caller passing `true` can never open it,
// so no order path or server render can be talked into showing or selling a
// set. In the browser this only decides what is displayed; every order is
// re-checked on the server.
function browserReportsSetPurchasable(options?: VisibilityOptions): boolean {
  return typeof window !== "undefined" && options?.setPurchasable === true;
}

/** Alias for call sites that read better as a question about the customer. */
export function shouldShowToCustomer(product: ModeratableProduct): boolean {
  return isProductVisible(product);
}

/**
 * Moderation state for admin/seller screens.
 *   archived — the seller took it off sale (checked first: it is hidden
 *              whatever its approval state, and is not an admin block)
 *   pending  — awaiting admin review (or an unknown status: fail closed)
 *   rejected — admin rejected it (a rejectionReason is stored)
 *   blocked  — approved (or pre-gate) but taken down with active:false
 *   live     — customer-visible
 */
export function productModerationStatus(product: ModeratableProduct): ModerationStatus {
  if (product?.archived === true) return "archived";
  const status = product?.approvalStatus;
  if (status === "rejected") return "rejected";
  if (status !== undefined && status !== null && status !== "approved") return "pending";
  return product?.active === false ? "blocked" : "live";
}

/** Fields a brand-new seller product is always created with (server-set). */
export const NEW_PRODUCT_MODERATION = {
  approvalStatus: "pending",
  approved: false,
  active: false,
  featured: false,
} as const;

/** Moderation fields a seller may never write, on create or update. */
export const SELLER_FORBIDDEN_MODERATION_FIELDS = [
  "approvalStatus",
  "approved",
  "active",
  "featured",
  "rejectionReason",
  "moderatedAt",
  "moderatedBy",
] as const;
