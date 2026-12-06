// ==========================================
// YOMICO Marketplace
// lib/adminSellerVerification.ts
// ==========================================
//
// Shared, dependency-free contract of the admin seller verification-email
// routes (app/api/admin/sellers/verification-status and
// app/api/admin/sellers/[uid]/verification-email) and the Admin Vendors page.
// The routes return a stable `code`; the page turns it into the admin's
// message. Never carries an email address, a link or provider text.

/** Response codes of POST /api/admin/sellers/[uid]/verification-email. */
export type AdminResendCode =
  | "SENT"
  | "ALREADY_VERIFIED"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "ADMIN_RATE_LIMITED"
  | "SELLER_NOT_FOUND"
  | "ACCOUNT_NOT_FOUND"
  | "NO_EMAIL"
  | "ACCOUNT_DISABLED"
  | "NOT_CONFIGURED"
  | "COOLDOWN"
  | "RATE_LIMITED"
  | "PROVIDER_THROTTLED"
  | "LOOKUP_FAILED"
  | "LINK_FAILED"
  | "SEND_FAILED"
  | "INTERNAL_ERROR";

/** Per-seller state from POST /api/admin/sellers/verification-status. */
export type SellerEmailState = "VERIFIED" | "UNVERIFIED" | "NO_ACCOUNT" | "NO_EMAIL" | "DISABLED";

/** The most sellers one status request may ask about (one Identity Toolkit lookup). */
export const MAX_STATUS_UIDS = 100;

function waitText(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return "a moment";
  if (sec < 60) return `${sec} second${sec === 1 ? "" : "s"}`;
  const min = Math.ceil(sec / 60);
  return `${min} minute${min === 1 ? "" : "s"}`;
}

/** The admin-facing message for a resend outcome. */
export function adminResendMessage(code: AdminResendCode | string, retryAfterSec?: number | null): string {
  switch (code) {
    case "SENT":
      return "Verification email sent to the seller's registered address.";
    case "ALREADY_VERIFIED":
      return "This seller's email is already verified. No email was sent.";
    case "COOLDOWN":
      return `A verification email was sent to this seller very recently. Try again in ${waitText(retryAfterSec)}.`;
    case "RATE_LIMITED":
      return `Too many verification emails for this seller. Try again in ${waitText(retryAfterSec)}.`;
    case "PROVIDER_THROTTLED":
      return `Firebase is temporarily limiting verification emails for this seller. Try again in ${waitText(retryAfterSec)}.`;
    case "ADMIN_RATE_LIMITED":
      return "You have sent too many verification emails. Please wait a few minutes.";
    case "SELLER_NOT_FOUND":
      return "No seller record exists for this account.";
    case "ACCOUNT_NOT_FOUND":
      return "This seller has no sign-in account.";
    case "NO_EMAIL":
      return "This seller's sign-in account has no email address.";
    case "ACCOUNT_DISABLED":
      return "This seller's sign-in account is disabled. No email was sent.";
    case "NOT_CONFIGURED":
      return "The email service is not configured here. No email was sent.";
    case "UNAUTHENTICATED":
      return "Please sign in again.";
    case "FORBIDDEN":
      return "Only admins can send verification emails.";
    default:
      return "Couldn't send the verification email. Please try again later.";
  }
}
