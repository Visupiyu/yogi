// ==========================================
// YOMICO Marketplace
// lib/publicData/publicFieldPolicy.ts
// ==========================================
//
// Field policy for the five Firestore collections that are readable by anyone
// (firestore.rules `allow read: if true`): which fields are PRIVATE and must
// leave the public documents, and where any of them still needed by YOMICO is
// kept instead (an admin-only companion document, never readable by a browser
// other than an admin).
//
// Firestore rules cannot hide a field inside a readable document, so a field
// listed here is private only once it is absent from the public document.
// Writers (server routes) no longer write these fields; existing documents are
// cleaned by scripts/ops/clean-public-collection-private-fields.ts (dry run by
// default, production disabled in this build).
//
// Dependency-free: safe for server routes, scripts and tests.

/** productQuestions/{id}: public Q&A. */
export const QUESTION_PRIVATE_FIELDS = ["customerEmail", "userId", "vendorId"] as const;
/** Kept (admin-only) in productQuestionsPrivate/{id} so the asker and seller stay traceable. */
export const QUESTION_PRIVATE_KEEP = ["userId", "vendorId"] as const;
export const QUESTION_PUBLIC_FIELDS = [
  "customerName", "question", "answer", "productId", "productName", "vendorName", "status", "createdAt", "answeredAt",
] as const;

/**
 * reviews/{id}: the Customer App's review collection. New reviews are written
 * only by app/api/mobile/reviews (public fields below); the reviewer uid,
 * order id and seller uid live in the admin-only reviewsPrivate/{reviewKey}
 * record, which is also the duplicate-review guard (lib/reviews/reviewKey.ts).
 * The cleanup tool moves the identifiers of existing reviews there.
 */
export const REVIEW_PRIVATE_FIELDS = ["customerEmail", "userEmail", "userId", "orderId", "vendorId"] as const;
/** Moved (values unchanged) to reviewsPrivate; the e-mails are dropped. */
export const REVIEW_MOVE_TO_PRIVATE = ["userId", "orderId", "vendorId"] as const;
export const REVIEW_PUBLIC_FIELDS = [
  "customerName", "productId", "productName", "vendorName", "rating", "review", "photos", "createdAt",
] as const;

/** settings/global: customer-facing configuration only. */
export const SETTINGS_PUBLIC_FIELDS = [
  "deliveryCost", "freeShippingThreshold", "standardShippingCharge", "upiEnabled", "upiPayeeName", "upiVpa", "updatedAt",
] as const;
/** Moved, values unchanged, to adminSettings/global (admin-only). */
export const SETTINGS_MOVE_TO_ADMIN = ["commissionEnabled", "commissionRate"] as const;
/** Removed outright (an admin e-mail address). */
export const SETTINGS_REMOVE = ["updatedBy"] as const;

/**
 * vendors_public/{uid}: fields older code wrote (pre-H1 vendor-register and
 * admin/vendors, per git history) that are outside the H1 public allow-list
 * (lib/sellerPublicProfile.ts) and that no current code reads from the public
 * profile. The private vendors record keeps its own copies.
 */
export const VENDOR_PUBLIC_LEGACY_FIELDS = [
  "fullName", "email", "businessPhone", "businessType", "totalOrders", "totalRevenue", "totalSales",
] as const;
/**
 * Suppression metadata (scripts/ops/suppress-orphan-public-profile.ts): the
 * operator identity, internal reason, time and prior status. PRIVATE — it
 * lives in the admin-only vendorPublicSuppressions/{uid} record; the public
 * profile carries only status "Blocked". Profiles suppressed before this
 * change are moved by scripts/ops/clean-public-collection-private-fields.ts.
 */
export const VENDOR_PUBLIC_SUPPRESSION_FIELDS = [
  "statusBeforeSuppression", "suppressedReason", "suppressedAt", "suppressedBy",
] as const;
/** Admin-only record holding VENDOR_PUBLIC_SUPPRESSION_FIELDS, keyed by the profile uid. */
export const VENDOR_PUBLIC_SUPPRESSION_COMPANION = "vendorPublicSuppressions";

/**
 * products/{id}: private values moved (unchanged) out of the public product.
 * costPrice -> productPrivate/{id} (the product's own seller + admin may read);
 * moderatedBy -> productModerationPrivate/{id} (admin only).
 * vendorId, stock, sales, sku and productNumber STAY: storefront pages, cart,
 * checkout, order creation, seller dashboards and the mobile app read them
 * from the product document (see the report).
 */
export const PRODUCT_MOVE_TO_PRIVATE = { costPrice: "productPrivate", moderatedBy: "productModerationPrivate" } as const;

/** Companion collections (firestore.rules; written by the Admin SDK only). */
export const PRIVATE_COMPANION = {
  productQuestions: "productQuestionsPrivate",
  settings: "adminSettings",
  vendors_public: "vendorPublicSuppressions",
} as const;
