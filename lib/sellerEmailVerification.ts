// ==========================================
// YOMICO Marketplace
// lib/sellerEmailVerification.ts
// ==========================================
//
// Server-side seller email-verification guard, shared by every seller API
// route (app/api/seller/**, request-withdrawal, the seller AI routes) and by
// the SELLER branch of the two shared routes (cancel-order,
// item-request/transition).
//
// It uses the emailVerified flag that lib/serverAuth.ts verifyRequestUser()
// already returns — read live from Identity Toolkit accounts:lookup on every
// request, not from token claims — so verifyRequestUser itself is unchanged
// and every non-seller caller (customers, admins, checkout, public pages)
// is unaffected.
//
// Call it right after the existing "not signed in → 401" check, before any
// rate limit, record lookup, ownership, KYC, approval or validation check;
// all of those stay exactly as they were.
//
// Deliberately NOT used by app/api/vendor-registered or
// app/api/auth/send-verification-email: a newly registered, still unverified
// seller needs both.
//
// Dependency-free, so the browser handler
// (lib/sellerEmailVerificationClient.ts) can share the code and message.

export const EMAIL_NOT_VERIFIED_CODE = "EMAIL_NOT_VERIFIED" as const;

export const SELLER_EMAIL_NOT_VERIFIED_MESSAGE =
  "Please verify your email address to use your seller account. " +
  "Log in again from the seller login page, where you can request a new verification link if you need one.";

/** True only for a server-verified email (strictly true). */
export function isSellerEmailVerified(requester: { emailVerified?: unknown }): boolean {
  return requester.emailVerified === true;
}

/** The 403 body every guarded route returns for an unverified seller. */
export function emailNotVerifiedBody(): { error: string; code: typeof EMAIL_NOT_VERIFIED_CODE } {
  return { error: SELLER_EMAIL_NOT_VERIFIED_MESSAGE, code: EMAIL_NOT_VERIFIED_CODE };
}

/**
 * null when the signed-in seller's email is verified; otherwise the 403
 * response to return as-is:
 *
 *   const requester = await verifyRequestUser(request);
 *   if (!requester) return ...401...;
 *   const unverified = sellerEmailNotVerified(requester);
 *   if (unverified) return unverified;
 */
export function sellerEmailNotVerified(requester: { emailVerified?: unknown }): Response | null {
  if (isSellerEmailVerified(requester)) return null;
  return Response.json(emailNotVerifiedBody(), { status: 403 });
}
