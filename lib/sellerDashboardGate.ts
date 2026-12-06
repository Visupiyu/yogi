// ==========================================
// YOMICO Marketplace
// lib/sellerDashboardGate.ts
// ==========================================
//
// The seller-DASHBOARD access gate used by app/seller/layout.js, as a pure,
// dependency-free decision (plus a small executor with injected side
// effects) so it can be tested without React or Firebase.
//
// Order of checks — the first that applies wins:
//   1. still loading                      → wait (render nothing private)
//   2. no signed-in user                  → /vendor-login (unchanged)
//   3. signed in, email NOT verified      → clear the local vendor session,
//                                           sign out, /vendor-login
//   4. no vendor record                   → sign out, /vendor-login (unchanged)
//   5. KYC not Approved (and not Blocked) → /seller-kyc, still signed in (unchanged)
//   6. status not Approved                → sign out, message, /vendor-login (unchanged)
//   7. Approved                           → allow
//
// Check 3 runs BEFORE any vendor-record, KYC or approval decision, so an
// unverified account can never reach the dashboard (or be parked on the KYC
// page while signed in) whatever its approval state. It mirrors the
// verification gate on app/vendor-login. Firestore rules are not involved.
//
// The public storefront (/seller/{vendorUid}) is not gated at all: see
// isSellerPublicStorefrontPath, which the layout checks first.

export type SellerGateInput = {
  loading: boolean;
  /** The Firebase Auth user, or null when signed out. */
  user: { emailVerified: boolean } | null;
  /** The seller's vendors record, or null. */
  vendor: object | null;
  /** The vendors record's status (Pending / Approved / Rejected / Blocked). */
  status: string | null;
  /** useVendor()'s error ("no-vendor", "load-failed") or null. */
  error: string | null;
  /** kycStatusOf(vendor) — only consulted when a vendor record exists. */
  kycStatus: string | null;
};

export type SellerGateReason =
  | "signed-out"
  | "email-unverified"
  | "no-vendor"
  | "kyc-not-approved"
  | "not-approved";

export type SellerGateDecision =
  | { action: "wait" }
  | { action: "allow" }
  | {
      action: "redirect";
      reason: SellerGateReason;
      to: "/vendor-login" | "/seller-kyc";
      /** Sign the Firebase session out before redirecting. */
      signOut: boolean;
      /** Remove the local "vendor" session entry. */
      clearVendor: boolean;
      /** A message to show before redirecting, if any. */
      message: string | null;
      /**
       * Shown INSTEAD of message when signOut was requested but failed (the
       * normal message may say "you have been signed out"). When absent, the
       * message is followed by SELLER_SIGN_OUT_FAILED_MESSAGE.
       */
      signOutFailedMessage?: string;
    };

/** Shown when Firebase sign-out fails: the server still refuses the session. */
export const SELLER_SIGN_OUT_FAILED_MESSAGE =
  "We could not finish signing you out on this device. " +
  "Please close this browser tab or window, then open the seller login page and log in again.";

export const SELLER_EMAIL_UNVERIFIED_MESSAGE =
  "Please verify your email address before using the seller dashboard. " +
  "You have been signed out. Log in again from the seller login page, " +
  "where you can request a new verification link if you need one.";

export const SELLER_EMAIL_UNVERIFIED_SIGN_OUT_FAILED_MESSAGE =
  "Please verify your email address before using the seller dashboard. " +
  SELLER_SIGN_OUT_FAILED_MESSAGE;

const NOT_APPROVED_MESSAGES: Record<string, string> = {
  Pending: "Vendor Approval Pending",
  Rejected: "Vendor Account Rejected",
  Blocked: "Your vendor account has been blocked. Please contact support.",
};

export function decideSellerDashboardAccess(input: SellerGateInput): SellerGateDecision {
  if (input.loading) return { action: "wait" };

  if (!input.user) {
    return { action: "redirect", reason: "signed-out", to: "/vendor-login", signOut: false, clearVendor: false, message: null };
  }

  if (input.user.emailVerified !== true) {
    return {
      action: "redirect",
      reason: "email-unverified",
      to: "/vendor-login",
      signOut: true,
      clearVendor: true,
      message: SELLER_EMAIL_UNVERIFIED_MESSAGE,
      signOutFailedMessage: SELLER_EMAIL_UNVERIFIED_SIGN_OUT_FAILED_MESSAGE,
    };
  }

  if (input.error === "no-vendor" || !input.vendor) {
    return { action: "redirect", reason: "no-vendor", to: "/vendor-login", signOut: true, clearVendor: true, message: null };
  }

  // Pending or Rejected KYC (not blocked): the KYC status page, still signed in.
  if (input.status !== "Blocked" && input.kycStatus !== "Approved") {
    return { action: "redirect", reason: "kyc-not-approved", to: "/seller-kyc", signOut: false, clearVendor: true, message: null };
  }

  if (input.status && input.status !== "Approved") {
    return {
      action: "redirect",
      reason: "not-approved",
      to: "/vendor-login",
      signOut: true,
      clearVendor: true,
      message: NOT_APPROVED_MESSAGES[input.status] || "Vendor account is not active.",
    };
  }

  // Only an Approved vendor is let in; anything else keeps waiting.
  return input.status === "Approved" ? { action: "allow" } : { action: "wait" };
}

// One redirect at a time per page: the dashboard gate and the
// EMAIL_NOT_VERIFIED fetch handler (lib/sellerEmailVerificationClient.ts) can
// both decide to sign the seller out; while one redirect is still running
// (awaiting sign-out), any other is skipped — so there is never a second
// sign-out attempt, a second alert or a competing redirect.
let redirectInFlight = false;

/**
 * Carries out a redirect decision in a safe order: clear the local session,
 * then sign out (awaited, and never throwing), then show the message, then
 * redirect. Signing out BEFORE redirecting matters: /vendor-login sends a
 * still-signed-in visitor with a local vendor session back to /seller, which
 * would otherwise bounce between the two pages.
 *
 * If sign-out FAILS: the local vendor session is still cleared (so
 * /vendor-login cannot bounce the visitor back — no redirect loop), the
 * visitor is told plainly that sign-out did not complete and to close the
 * tab and log in again, and is still redirected. The server-side guards
 * (lib/sellerEmailVerification.ts, route approval checks) keep refusing the
 * still-open Firebase session regardless. Nothing is ever resent.
 */
export async function applySellerGateRedirect(
  decision: Extract<SellerGateDecision, { action: "redirect" }>,
  effects: {
    removeVendor: () => void;
    signOut: () => Promise<void>;
    notify: (message: string) => void;
    replace: (to: string) => void;
  }
): Promise<{ signedOut: boolean; signOutFailed: boolean; skipped: boolean }> {
  if (redirectInFlight) return { signedOut: false, signOutFailed: false, skipped: true };
  redirectInFlight = true;
  try {
    if (decision.clearVendor) effects.removeVendor();
    let signedOut = false;
    let signOutFailed = false;
    if (decision.signOut) {
      try {
        await effects.signOut();
        signedOut = true;
      } catch {
        signOutFailed = true;
        // Clear again: a sign-out failure must never leave the local vendor
        // session behind, even if something re-wrote it meanwhile.
        if (decision.clearVendor) effects.removeVendor();
      }
    }
    const message = signOutFailed
      ? decision.signOutFailedMessage ??
        (decision.message ? `${decision.message}\n\n${SELLER_SIGN_OUT_FAILED_MESSAGE}` : SELLER_SIGN_OUT_FAILED_MESSAGE)
      : decision.message;
    if (message) effects.notify(message);
    effects.replace(decision.to);
    return { signedOut, signOutFailed, skipped: false };
  } finally {
    redirectInFlight = false;
  }
}

/**
 * True for the public storefront (/seller/{vendorUid}): a path under
 * /seller whose first segment is NOT a dashboard route. /seller itself is
 * the dashboard. The dashboard segments are passed in by the layout, which
 * owns the list.
 */
export function isSellerPublicStorefrontPath(pathname: string, dashboardSegments: ReadonlySet<string>): boolean {
  const segments = (pathname || "").split("/").filter(Boolean);
  const firstSegment = segments[1];
  return firstSegment !== undefined && !dashboardSegments.has(firstSegment);
}
