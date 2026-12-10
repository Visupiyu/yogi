// The private duplicate-review key for the Customer App's reviews collection.
//
// reviews/{id} is publicly readable, so it no longer carries the reviewer's
// uid, the order id or the seller uid (lib/publicData/publicFieldPolicy.ts).
// One review per (customer, order, product) is enforced instead through the
// admin-only reviewsPrivate/{reviewKey} document, created in the same
// transaction as the public review (app/api/mobile/reviews) and by the
// cleanup tool for reviews written before this change.
//
// Server-only (node:crypto). The key is a one-way digest so the document id of
// the private record does not itself spell out the ids.
import { createHash } from "node:crypto";

export const REVIEWS_PRIVATE = "reviewsPrivate";

export function reviewKey(uid: string, orderId: string, productId: string): string {
  return createHash("sha256").update(`${uid}\u0000${orderId}\u0000${productId}`).digest("hex");
}

/**
 * Historical reviews (written by the Customer App directly, before
 * app/api/mobile/reviews) keep their identifiers in a PER-REVIEW record,
 * reviewsPrivate/legacy_{reviewId} — one per review, so several historical
 * reviews by one customer for one order + product are all preserved. The
 * guard reviewsPrivate/{reviewKey} then lists their ids in legacyReviewIds.
 * A reviewKey is 64 hex characters, so the two id spaces never collide.
 */
export const LEGACY_IDENTITY_PREFIX = "legacy_";
export function legacyIdentityId(reviewId: string): string {
  return `${LEGACY_IDENTITY_PREFIX}${reviewId}`;
}
