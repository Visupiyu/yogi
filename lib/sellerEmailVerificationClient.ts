// ==========================================
// YOMICO Marketplace
// lib/sellerEmailVerificationClient.ts
// ==========================================
//
// Browser-side handling of the server's seller email-verification guard
// (lib/sellerEmailVerification.ts): a 403 { code: "EMAIL_NOT_VERIFIED" } from
// a guarded seller route.
//
// Seller pages call those routes through many local fetch helpers, so rather
// than edit every caller, the seller dashboard layout (and the KYC page,
// which sits outside it) installs ONE fetch wrapper while mounted. The
// wrapper never alters a request or a response — the calling page still gets
// the original 403 and shows its own error — it only notices the code and
// then signs the seller out safely: clear the local vendor session, sign out
// (awaited, never throwing), show one clear message, go to /vendor-login.
// No verification email is ever sent from here; the login page offers an
// explicit resend.

import { EMAIL_NOT_VERIFIED_CODE, SELLER_EMAIL_NOT_VERIFIED_MESSAGE } from "./sellerEmailVerification";
import { applySellerGateRedirect, SELLER_SIGN_OUT_FAILED_MESSAGE } from "./sellerDashboardGate";

/** Shown instead when the sign-out after EMAIL_NOT_VERIFIED fails. */
export const SELLER_EMAIL_NOT_VERIFIED_SIGN_OUT_FAILED_MESSAGE =
  "Please verify your email address to use your seller account. " + SELLER_SIGN_OUT_FAILED_MESSAGE;

/** Same-origin API paths whose seller branch carries the guard. */
export const SELLER_GUARDED_API_PATHS: readonly string[] = [
  "/api/seller/",
  "/api/request-withdrawal",
  "/api/ai/listing-assistant",
  "/api/ai/seller-assistant",
  "/api/ai/seller/chat",
  "/api/cancel-order",
  "/api/item-request/transition",
];

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** True for a same-origin request to one of the guarded seller routes. */
export function isSellerGuardedApiRequest(input: RequestInfo | URL, origin: string): boolean {
  let url: URL;
  try {
    url = new URL(requestUrl(input), origin);
  } catch {
    return false;
  }
  if (url.origin !== new URL(origin).origin) return false;
  return SELLER_GUARDED_API_PATHS.some((p) =>
    p.endsWith("/") ? url.pathname.startsWith(p) : url.pathname === p || url.pathname.startsWith(`${p}/`)
  );
}

/** True when the response is the guard's 403 EMAIL_NOT_VERIFIED. Never consumes the body. */
export async function isEmailNotVerifiedResponse(response: Response): Promise<boolean> {
  if (response.status !== 403) return false;
  try {
    const body = (await response.clone().json()) as { code?: unknown } | null;
    return body?.code === EMAIL_NOT_VERIFIED_CODE;
  } catch {
    return false;
  }
}

/**
 * Wraps a fetch implementation: requests and responses pass through
 * unchanged; onNotVerified() runs when a guarded seller route answers
 * EMAIL_NOT_VERIFIED.
 */
export function withSellerEmailNotVerifiedHandling(
  fetchImpl: typeof fetch,
  options: { origin: string; onNotVerified: () => void }
): typeof fetch {
  const wrapped = async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetchImpl(input, init);
    if (isSellerGuardedApiRequest(input, options.origin) && (await isEmailNotVerifiedResponse(response))) {
      options.onNotVerified();
    }
    return response;
  };
  return wrapped as typeof fetch;
}

export type SellerSignOutEffects = {
  removeVendor: () => void;
  signOut: () => Promise<void>;
  notify: (message: string) => void;
  replace: (to: string) => void;
};

/**
 * Installs the wrapper on a window-like object and returns an uninstaller
 * (restores the previous fetch only if the wrapper is still the one
 * installed). The sign-out runs at most once per installation.
 */
export function installSellerEmailNotVerifiedHandler(
  target: { fetch: typeof fetch; location: { origin: string } },
  effects: SellerSignOutEffects
): () => void {
  const previous = target.fetch;
  let handled = false;
  const wrapped = withSellerEmailNotVerifiedHandling(previous.bind(target), {
    origin: target.location.origin,
    onNotVerified: () => {
      if (handled) return;
      handled = true;
      void applySellerGateRedirect(
        {
          action: "redirect",
          reason: "email-unverified",
          to: "/vendor-login",
          signOut: true,
          clearVendor: true,
          message: SELLER_EMAIL_NOT_VERIFIED_MESSAGE,
          signOutFailedMessage: SELLER_EMAIL_NOT_VERIFIED_SIGN_OUT_FAILED_MESSAGE,
        },
        effects
      );
    },
  });
  target.fetch = wrapped;
  return () => {
    if (target.fetch === wrapped) target.fetch = previous;
  };
}
