import type { User } from "firebase/auth";
import type { VerificationEmailCode } from "@/lib/verificationEmailPolicy";

// Client-side entry point for the branded YOMICO verification email.
//
// Replaces firebase/auth's sendEmailVerification() everywhere in the app: the
// Firebase console reports "Email template updates are currently unavailable"
// for this project, so its default mail can't be branded or sent from the
// verified yomico.in domain.
//
// Deliberately sends NO body. The server takes the recipient from the verified
// ID token, reads the display name from Firestore and owns the continue URL,
// so nothing here can influence who gets mailed or what the mail says. The
// Firebase Admin SDK and RESEND_API_KEY stay server-side only — this file
// touches neither.
//
// The server answers with a stable `code` (lib/verificationEmailPolicy.ts) and,
// when refused, `retryAfterSec`. Cooldowns are ENFORCED on the server; any
// client-side countdown built on retryAfterSec is presentation only. Nothing
// here logs or shows provider error text — only the codes' own wording below.

export type VerificationClientCode = VerificationEmailCode | "NETWORK_ERROR" | "TIMEOUT";

export type VerificationEmailResult = {
  ok: boolean;
  code: VerificationClientCode;
  /** Seconds until another request may be admitted (429 responses only). */
  retryAfterSec: number | null;
  httpStatus: number | null;
};

const KNOWN_CODES: readonly VerificationEmailCode[] = [
  "SENT", "ALREADY_VERIFIED", "NOT_CONFIGURED", "UNAUTHENTICATED", "NO_EMAIL",
  "RATE_LIMITED", "COOLDOWN", "PROVIDER_THROTTLED", "LINK_FAILED", "SEND_FAILED", "INTERNAL_ERROR",
];

function codeFrom(value: unknown, httpStatus: number): VerificationEmailCode {
  if (typeof value === "string" && (KNOWN_CODES as readonly string[]).includes(value)) {
    return value as VerificationEmailCode;
  }
  // An older or unexpected response shape: classify by status only.
  if (httpStatus >= 200 && httpStatus < 300) return "SENT";
  if (httpStatus === 401) return "UNAUTHENTICATED";
  if (httpStatus === 429) return "RATE_LIMITED";
  return "INTERNAL_ERROR";
}

function retryAfterFrom(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.min(Math.ceil(value), 24 * 60 * 60)
    : null;
}

/**
 * Ask the server to send the verification email. Never throws: every outcome
 * (including a network failure or timeout) comes back as a result.
 */
export async function requestVerificationEmail(
  user: User,
  opts: { timeoutMs?: number } = {}
): Promise<VerificationEmailResult> {
  const controller = opts.timeoutMs ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), opts.timeoutMs) : null;
  try {
    const idToken = await user.getIdToken();
    const response = await fetch("/api/auth/send-verification-email", {
      method: "POST",
      headers: { Authorization: `Bearer ${idToken}` },
      ...(controller ? { signal: controller.signal } : {}),
    });
    const data = (await response.json().catch(() => null)) as
      | { code?: unknown; retryAfterSec?: unknown }
      | null;
    const code = codeFrom(data?.code, response.status);
    return {
      ok: response.ok && (code === "SENT" || code === "ALREADY_VERIFIED"),
      code,
      retryAfterSec: retryAfterFrom(data?.retryAfterSec),
      httpStatus: response.status,
    };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return { ok: false, code: aborted ? "TIMEOUT" : "NETWORK_ERROR", retryAfterSec: null, httpStatus: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A thrown verification failure (sendVerificationEmail). Message is safe to show. */
export class VerificationEmailError extends Error {
  readonly code: VerificationClientCode;
  readonly retryAfterSec: number | null;
  constructor(result: VerificationEmailResult) {
    super(verificationEmailMessage(result));
    this.name = "VerificationEmailError";
    this.code = result.code;
    this.retryAfterSec = result.retryAfterSec;
  }
}

/**
 * Throwing form, kept for existing callers (signup, settings, admin and
 * delivery flows). Resolves on SENT / ALREADY_VERIFIED; otherwise throws a
 * VerificationEmailError whose message is the safe text for its code.
 */
export async function sendVerificationEmail(user: User): Promise<void> {
  const result = await requestVerificationEmail(user);
  if (!result.ok) throw new VerificationEmailError(result);
}

function waitText(seconds: number | null): string {
  if (!seconds) return "a few minutes";
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minute${minutes === 1 ? "" : "s"}`;
}

/** User-facing wording for a result. Never includes provider error text. */
export function verificationEmailMessage(result: Pick<VerificationEmailResult, "code" | "retryAfterSec">): string {
  switch (result.code) {
    case "SENT":
      return "Verification email sent. Please check your inbox, and your spam or junk folder.";
    case "ALREADY_VERIFIED":
      return "Your email address is already verified.";
    case "COOLDOWN":
      return `A verification email was requested moments ago. Please check your inbox, or request another in ${waitText(result.retryAfterSec)}.`;
    case "RATE_LIMITED":
      return `Too many verification emails have been requested. Please try again in ${waitText(result.retryAfterSec)}.`;
    case "PROVIDER_THROTTLED":
      return `Our email verification service is temporarily limiting requests for your account. Please try again in about ${waitText(result.retryAfterSec)}.`;
    case "UNAUTHENTICATED":
      return "Your session has expired. Please sign in again.";
    default:
      return "We couldn't send the verification email right now. Please try again later.";
  }
}
