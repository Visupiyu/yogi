import { verifyRequestUser } from "@/lib/serverAuth";
import { type VerificationEmailCode } from "@/lib/verificationEmailPolicy";
import {
  FROM,
  SUBJECT,
  admitAttempt,
  buildHtml,
  generateVerificationLink,
  getResend,
  isLocalAuthEmulatorMode,
  lookupDisplayName,
  recordProviderThrottle,
  safeIdentifier,
  type LinkStage,
} from "@/lib/verificationEmailServer";

// ---------------------------------------------------------------------------
// Branded email-verification sender.
//
// Firebase's own sendEmailVerification() is no longer called anywhere in the
// signup/login flows: this project's Firebase console reports "Email template
// updates are currently unavailable", so its default mail can't be branded or
// pointed at the verified yomico.in domain. Instead the verification LINK is
// generated server-side with the service-account credential and delivered via
// Resend from YOMICO <noreply@yomico.in>.
//
// The client sends NOTHING. No email, no name, no redirect URL, no template
// data. The recipient is taken from the verified ID token, the display name is
// read from Firestore, and the continue URL is a server constant — so this
// route cannot be used to mail an arbitrary address or inject arbitrary
// content, and it is not an open relay.
//
// SEND POLICY (lib/verificationEmailPolicy.ts): every attempt is admitted in
// one transaction on rateLimits/verify-email_{uid} BEFORE Firebase or Resend
// is contacted — a 60s cooldown, the 5-per-15-minutes cap, and a provider
// backoff set when Firebase answers TOO_MANY_ATTEMPTS_TRY_LATER. A refused
// request reaches neither provider. Every response carries a stable `code`
// (and `retryAfterSec` on a 429); provider error text never reaches the
// client or the logs — only Firebase's leading error identifier and Resend's
// error name / status code are logged, with the uid, never the address, link,
// OOB code or any token.
//
// NOTE ON THE ADMIN SDK:
// firebase-admin/auth (which exposes generateEmailVerificationLink) is
// deliberately NOT imported — see the comment block in lib/firebaseAdmin.ts:
// it pulls in jose v6 (ESM-only) and crashes Vercel's actual production
// runtime with ERR_REQUIRE_ESM (confirmed from production logs, not just
// suspected), which would take down every route that touches the admin app.
// This calls the same Identity Toolkit endpoint that
// generateEmailVerificationLink() calls internally (accounts:sendOobCode
// with returnOobLink), authenticated with the same service-account
// credential, which is the same workaround lib/serverAuth.ts already uses in
// place of verifyIdToken(). The project ID comes from
// getAdminProjectId() (the service account's own project_id) rather than the
// client-config firebaseConfig.projectId, so the request always targets the
// project the Bearer token was actually minted for.
//
// LOCAL TEST ONLY: with the Auth emulator host configured (authEmulatorHost(),
// which refuses on any Vercel deployment) the request goes to that host with
// the emulator's "owner" bearer instead of a minted access token — the same
// branch lib/authUserLookup.ts uses. Never active in a deployed environment.
//
// NO REAL EMAIL IN EMULATOR MODE: whenever the app is wired to the local Auth
// emulator (isLocalAuthEmulatorMode()), the link is an emulator link for a
// local test account, so Resend is NEVER called — the request ends with
// NOT_CONFIGURED right before the send. There is deliberately no local mail
// sink or override.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Responses and logging
// ---------------------------------------------------------------------------

// Safe, provider-free text for each code. The client maps codes to its own
// wording (lib/sendVerificationEmail.ts); this is only a readable fallback.
const PUBLIC_MESSAGE: Record<VerificationEmailCode, string> = {
  SENT: "Verification email sent.",
  ALREADY_VERIFIED: "Your email is already verified.",
  NOT_CONFIGURED: "Email service is not configured.",
  UNAUTHENTICATED: "Please sign in first.",
  NO_EMAIL: "No email address on this account.",
  RATE_LIMITED: "Too many verification emails requested. Please try again later.",
  COOLDOWN: "A verification email was requested very recently. Please wait a moment.",
  PROVIDER_THROTTLED: "Verification emails are temporarily limited for this account. Please try again later.",
  LINK_FAILED: "Couldn't create the verification link.",
  SEND_FAILED: "Couldn't send the verification email.",
  INTERNAL_ERROR: "Couldn't send the verification email.",
};

function respond(code: VerificationEmailCode, status: number, extra: { retryAfterSec?: number } = {}) {
  const ok = code === "SENT" || code === "ALREADY_VERIFIED";
  const body: Record<string, unknown> = { success: ok, code };
  if (code === "ALREADY_VERIFIED") body.alreadyVerified = true;
  if (!ok) body.error = PUBLIC_MESSAGE[code];
  if (typeof extra.retryAfterSec === "number") body.retryAfterSec = extra.retryAfterSec;
  const headers: Record<string, string> = {};
  if (typeof extra.retryAfterSec === "number") headers["Retry-After"] = String(extra.retryAfterSec);
  return Response.json(body, { status, headers });
}

// The ONLY fields ever logged. No email address, link, OOB code, token, or
// provider free text can reach a log line through this.
type LogFields = {
  uid?: string;
  code: VerificationEmailCode;
  httpStatus?: number;
  stage?: LinkStage;
  providerHttpStatus?: number | null;
  firebaseError?: string | null;
  resendErrorName?: string | null;
  resendStatusCode?: number | null;
  resendId?: string | null;
  retryAfterSec?: number;
  reason?: "local-auth-emulator";
};

function logOutcome(level: "info" | "warn" | "error", fields: LogFields) {
  console[level]("send-verification-email", { ...fields, at: new Date().toISOString() });
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function POST(request: Request) {
  let uid: string | undefined;
  try {
    const resend = getResend();
    if (!resend) {
      logOutcome("error", { code: "NOT_CONFIGURED", httpStatus: 500 });
      return respond("NOT_CONFIGURED", 500);
    }

    // Identity comes only from the ID token. The recipient address is
    // whatever Google says this token belongs to — never a request field.
    const requester = await verifyRequestUser(request);

    if (!requester) {
      return respond("UNAUTHENTICATED", 401);
    }
    uid = requester.uid;

    if (!requester.email) {
      logOutcome("warn", { uid, code: "NO_EMAIL", httpStatus: 400 });
      return respond("NO_EMAIL", 400);
    }

    // Already done — treat as success so callers stay simple, but send nothing.
    if (requester.emailVerified) {
      return respond("ALREADY_VERIFIED", 200);
    }

    // Admission BEFORE any provider is contacted.
    const admission = await admitAttempt(uid);
    if (!admission.admitted) {
      logOutcome("warn", { uid, code: admission.code, httpStatus: 429, retryAfterSec: admission.retryAfterSec });
      return respond(admission.code, 429, { retryAfterSec: admission.retryAfterSec });
    }

    const linkResult = await generateVerificationLink(requester.email);

    if (!linkResult.ok) {
      if (linkResult.throttled) {
        const retryAfterSec = await recordProviderThrottle(uid);
        logOutcome("warn", {
          uid,
          code: "PROVIDER_THROTTLED",
          httpStatus: 429,
          stage: linkResult.stage,
          providerHttpStatus: linkResult.providerHttpStatus,
          firebaseError: linkResult.firebaseError,
          retryAfterSec,
        });
        return respond("PROVIDER_THROTTLED", 429, { retryAfterSec });
      }

      logOutcome("error", {
        uid,
        code: "LINK_FAILED",
        httpStatus: 502,
        stage: linkResult.stage,
        providerHttpStatus: linkResult.providerHttpStatus,
        firebaseError: linkResult.firebaseError,
      });
      return respond("LINK_FAILED", 502);
    }

    // H1: the Resend boundary. In local Auth-emulator mode the link belongs to
    // the emulator and the account is a local test account — real mail from
    // the production sender must never go out. The link is discarded here.
    if (isLocalAuthEmulatorMode()) {
      logOutcome("warn", { uid, code: "NOT_CONFIGURED", httpStatus: 500, reason: "local-auth-emulator" });
      return respond("NOT_CONFIGURED", 500);
    }

    const name = await lookupDisplayName(uid);

    const { data, error: resendError } = await resend.emails.send({
      from: FROM,
      to: requester.email,
      subject: SUBJECT,
      html: buildHtml(name, linkResult.link),
    });

    if (resendError) {
      // Resend resolves with an { error } object rather than throwing, so
      // this must be checked explicitly. Only its name and status code are
      // logged — its message is free text that may echo the recipient.
      logOutcome("error", {
        uid,
        code: "SEND_FAILED",
        httpStatus: 502,
        resendErrorName: safeIdentifier(resendError.name, /^[a-z_]{1,64}$/),
        resendStatusCode: typeof resendError.statusCode === "number" ? resendError.statusCode : null,
      });
      return respond("SEND_FAILED", 502);
    }

    // Accepted by Resend — NOT proof of delivery. The Resend message id lets
    // a support case be matched to its delivery events in the Resend
    // dashboard without logging the address.
    logOutcome("info", {
      uid,
      code: "SENT",
      httpStatus: 200,
      resendId: safeIdentifier((data as { id?: unknown } | null)?.id, /^[A-Za-z0-9-]{1,100}$/),
    });
    return respond("SENT", 200);
  } catch (error) {
    // Never surface the provider error, the link, or admin details.
    console.error("send-verification-email", {
      uid,
      code: "INTERNAL_ERROR",
      httpStatus: 500,
      errorName: error instanceof Error ? error.name : "unknown",
      at: new Date().toISOString(),
    });
    return respond("INTERNAL_ERROR", 500);
  }
}
