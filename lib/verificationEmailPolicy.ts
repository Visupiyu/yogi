// ==========================================
// YOMICO Marketplace
// lib/verificationEmailPolicy.ts
// ==========================================
//
// Send policy for the branded verification email
// (app/api/auth/send-verification-email). Dependency-free, so the route, the
// client helper (lib/sendVerificationEmail.ts) and the tests share it.
//
// Every request that would reach Firebase (Identity Toolkit
// accounts:sendOobCode) or Resend is ADMITTED here first, inside one Firestore
// transaction on rateLimits/verify-email_{uid}. A refused request touches
// neither provider. The limits, all per uid:
//
//   cooldownMs          minimum gap between two admitted attempts. Measured
//                       from the last ADMITTED attempt, not the last success,
//                       so a failing send can't be retried in a burst.
//   maxPerWindow /      at most this many admitted attempts per fixed window
//   windowMs            (unchanged from before this policy: 5 per 15 minutes).
//   providerBackoffMs   when Firebase answers TOO_MANY_ATTEMPTS_TRY_LATER, no
//                       further attempt is admitted for this long. Firebase
//                       does not publish its window, so this is a
//                       conservative initial value; raise it here if
//                       throttling is still observed after the block ends.
//                       Refused requests never extend the block — it is only
//                       ever set by an admitted attempt that Firebase
//                       throttled.
//
// The backoff is per uid. If Firebase's throttle turns out to be per project
// or per server IP, other accounts are not blocked by it (a known limit of
// this policy).

export const VERIFICATION_EMAIL_LIMITS = {
  cooldownMs: 60 * 1000,
  windowMs: 15 * 60 * 1000,
  maxPerWindow: 5,
  providerBackoffMs: 15 * 60 * 1000,
} as const;

export type VerificationEmailLimits = {
  cooldownMs: number;
  windowMs: number;
  maxPerWindow: number;
  providerBackoffMs: number;
};

/** Stable response codes of the send route (client and server share them). */
export type VerificationEmailCode =
  | "SENT"
  | "ALREADY_VERIFIED"
  | "NOT_CONFIGURED"
  | "UNAUTHENTICATED"
  | "NO_EMAIL"
  | "RATE_LIMITED"
  | "COOLDOWN"
  | "PROVIDER_THROTTLED"
  | "LINK_FAILED"
  | "SEND_FAILED"
  | "INTERNAL_ERROR";

/** The stored rate-limit state (rateLimits/verify-email_{uid}). All ms epochs. */
export type VerificationRateState = {
  windowStart?: unknown;
  count?: unknown;
  lastAttemptAt?: unknown;
  providerBlockedUntil?: unknown;
};

export type VerificationAdmission =
  | { admitted: true; next: { windowStart: number; count: number; lastAttemptAt: number } }
  | { admitted: false; code: "PROVIDER_THROTTLED" | "RATE_LIMITED" | "COOLDOWN"; retryAfterSec: number };

function n(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Whole seconds until `untilMs`, never below 1 and never above `maxMs`. */
export function retryAfterSecUntil(untilMs: number, now: number, maxMs: number): number {
  const ms = Math.min(Math.max(untilMs - now, 0), maxMs);
  return Math.max(1, Math.ceil(ms / 1000));
}

/**
 * Decide whether one more attempt may reach the providers. Pure: the caller
 * runs it inside a transaction and writes `next` only when admitted. Refusals
 * write nothing, so they neither consume the window nor extend any block.
 * Order: provider backoff, then the window cap, then the cooldown.
 */
export function admitVerificationAttempt(
  state: VerificationRateState | null | undefined,
  now: number,
  limits: VerificationEmailLimits = VERIFICATION_EMAIL_LIMITS
): VerificationAdmission {
  const blockedUntil = n(state?.providerBlockedUntil);
  if (blockedUntil !== null && blockedUntil > now) {
    return {
      admitted: false,
      code: "PROVIDER_THROTTLED",
      retryAfterSec: retryAfterSecUntil(blockedUntil, now, limits.providerBackoffMs),
    };
  }

  const windowStart = n(state?.windowStart);
  const count = n(state?.count) ?? 0;
  const windowOpen = windowStart !== null && now - windowStart <= limits.windowMs && windowStart <= now;

  if (windowOpen && count >= limits.maxPerWindow) {
    return {
      admitted: false,
      code: "RATE_LIMITED",
      retryAfterSec: retryAfterSecUntil(windowStart + limits.windowMs, now, limits.windowMs),
    };
  }

  const last = n(state?.lastAttemptAt);
  if (last !== null && now - last < limits.cooldownMs) {
    return {
      admitted: false,
      code: "COOLDOWN",
      retryAfterSec: retryAfterSecUntil(last + limits.cooldownMs, now, limits.cooldownMs),
    };
  }

  return {
    admitted: true,
    next: windowOpen
      ? { windowStart: windowStart!, count: count + 1, lastAttemptAt: now }
      : { windowStart: now, count: 1, lastAttemptAt: now },
  };
}

/**
 * The leading error identifier of an Identity Toolkit error message, e.g.
 * "TOO_MANY_ATTEMPTS_TRY_LATER" from "TOO_MANY_ATTEMPTS_TRY_LATER : ...".
 * Anything after the identifier is free text and is never kept, logged or
 * returned. null when the message does not start with an identifier.
 */
export function firebaseErrorIdentifier(message: unknown): string | null {
  if (typeof message !== "string") return null;
  const match = /^([A-Z][A-Z0-9_]{1,80})(?![A-Za-z0-9_])/.exec(message.trim());
  return match ? match[1] : null;
}

/** True only for Firebase's own throttling identifier — never any other error. */
export function isProviderThrottle(message: unknown): boolean {
  return firebaseErrorIdentifier(message) === "TOO_MANY_ATTEMPTS_TRY_LATER";
}
