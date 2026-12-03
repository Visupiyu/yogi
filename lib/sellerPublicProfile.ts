// ==========================================
// YOMICO Marketplace
// lib/sellerPublicProfile.ts
// ==========================================
//
// The public storefront profile, vendors_public/{uid}, is readable by ANYONE
// (firestore.rules: `allow read: if true`). Firestore rules cannot hide a
// field inside a readable document, so this document may hold ONLY the fields
// the public storefront actually reads:
//
//   app/store/page.tsx          directory: businessName, storeLogo, city,
//                               state, rating, uid, status (Approved filter)
//   lib/storefront/*            /store/[id]: rating
//   storage.rules, lib/sellerApproval, order/withdrawal paths: status
//
// The owner's personal name, email, phone, business type, address, tax / KYC /
// bank details and sales or revenue counters stay in the private vendors
// record only. firestore.rules publicVendorProfileFields() mirrors this list
// and refuses any other field from a browser.
//
// Dependency-free: safe for client pages, server routes and scripts.

export const PUBLIC_PROFILE_FIELDS = [
  "uid",
  "businessName",
  "status",
  "storeLogo",
  "storeBanner",
  "city",
  "state",
  "rating",
  "createdAt",
  "updatedAt",
] as const;

export type PublicProfileField = (typeof PUBLIC_PROFILE_FIELDS)[number];

/** Personal contact fields older profiles may still carry (cleanup targets). */
export const LEGACY_PERSONAL_PROFILE_FIELDS = ["fullName", "email", "businessPhone"] as const;

export function isPublicProfileField(key: string): key is PublicProfileField {
  return (PUBLIC_PROFILE_FIELDS as readonly string[]).includes(key);
}

const text = (v: unknown) => (typeof v === "string" ? v : "");

/**
 * The public profile for a seller, built from their (private) vendors data.
 * Copies only public fields; everything else is dropped. `status`,
 * `rating` and `createdAt` are taken from the arguments the caller trusts.
 */
export function publicProfileFromVendor(
  vendor: Record<string, unknown>,
  opts: { uid: string; status: string; rating?: number; createdAt?: unknown }
): Partial<Record<PublicProfileField, unknown>> {
  const profile: Partial<Record<PublicProfileField, unknown>> = {
    uid: opts.uid,
    businessName: text(vendor.businessName),
    status: opts.status,
    storeLogo: text(vendor.storeLogo),
    storeBanner: text(vendor.storeBanner),
    city: text(vendor.city),
    state: text(vendor.state),
    rating: typeof opts.rating === "number" && Number.isFinite(opts.rating) ? opts.rating : 0,
  };
  if (opts.createdAt !== undefined) profile.createdAt = opts.createdAt;
  return profile;
}
