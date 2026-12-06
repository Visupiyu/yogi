import { FieldValue } from "firebase-admin/firestore";
import { verifyRequestUser } from "@/lib/serverAuth";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { isValidDocId } from "@/lib/customerAccount/customerGuards";
import { lookupAuthAccountsByUid } from "@/lib/authUserLookup";
import { adminResendMessage, type AdminResendCode } from "@/lib/adminSellerVerification";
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
} from "@/lib/verificationEmailServer";

// ---------------------------------------------------------------------------
// POST /api/admin/sellers/[uid]/verification-email
//
// An ADMIN asks for a fresh verification email for one SELLER, identified by
// the seller's uid. The request body is ignored: the recipient is always the
// Firebase Auth account's REGISTERED address, looked up server-side by uid —
// never an address an admin (or anyone) typed.
//
//   - admin only (verified admin token, lib/serverAuth.ts): 401 / 403;
//   - per-admin request budget (rateLimits/admin-seller-verify-email_{adminUid});
//   - the uid must belong to a seller (a vendors record with that uid);
//   - an already-verified, missing, address-less or disabled account is
//     answered without contacting Firebase's link endpoint or Resend;
//   - the SAME per-seller admission as the seller's own request
//     (rateLimits/verify-email_{uid}: cooldown, window cap, provider backoff —
//     lib/verificationEmailPolicy.ts), so an admin resend and a seller resend
//     share one budget and the cooldown cannot be bypassed from here;
//   - the SAME link generation, emulator-mode Resend boundary and email as
//     app/api/auth/send-verification-email (lib/verificationEmailServer.ts).
//
// It never changes the account's verification status, the seller's records,
// roles or KYC: the seller still verifies by opening the link. The link, the
// address, tokens and provider free text are never returned or logged. Every
// request that reaches a known seller writes one audit_logs entry (outcome
// code only).
// ---------------------------------------------------------------------------

const ADMIN_RATE_LIMIT_MAX = 30;
const ADMIN_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

function respond(code: AdminResendCode, status: number, retryAfterSec?: number) {
  const ok = code === "SENT" || code === "ALREADY_VERIFIED";
  const body: Record<string, unknown> = { success: ok, code, message: adminResendMessage(code, retryAfterSec) };
  const headers: Record<string, string> = {};
  if (typeof retryAfterSec === "number") {
    body.retryAfterSec = retryAfterSec;
    headers["Retry-After"] = String(retryAfterSec);
  }
  return Response.json(body, { status, headers });
}

type LogFields = {
  actorUid?: string;
  targetUid?: string;
  code: AdminResendCode;
  httpStatus: number;
  stage?: string;
  providerHttpStatus?: number | null;
  firebaseError?: string | null;
  resendErrorName?: string | null;
  resendStatusCode?: number | null;
  resendId?: string | null;
  retryAfterSec?: number;
  reason?: "local-auth-emulator";
};

// The only fields ever logged: uids, codes and provider identifiers. Never an
// address, link, OOB code, token or provider free text.
function logOutcome(level: "info" | "warn" | "error", fields: LogFields) {
  console[level]("admin-seller-verification-email", { ...fields, at: new Date().toISOString() });
}

async function audit(actor: { uid: string; email: string | null }, targetUid: string, code: AdminResendCode, resendId?: string | null) {
  try {
    await getAdminDb().collection("audit_logs").add({
      actorUid: actor.uid,
      actorEmail: actor.email || "",
      action: "seller_verification_email_resend",
      targetId: targetUid,
      details: { code, ...(resendId ? { resendId } : {}) },
      createdAt: FieldValue.serverTimestamp(),
    });
  } catch (error) {
    // The outcome stands; only the failure kind is logged.
    console.error("admin-seller-verification-email: audit write failed", { targetUid, errorName: error instanceof Error ? error.name : "error" });
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ uid: string }> }) {
  let actorUid: string | undefined;
  let targetUid: string | undefined;
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return respond("UNAUTHENTICATED", 401);
    if (!requester.isAdmin) return respond("FORBIDDEN", 403);
    actorUid = requester.uid;

    if (!(await isWithinRateLimit("admin-seller-verify-email", requester.uid, ADMIN_RATE_LIMIT_MAX, ADMIN_RATE_LIMIT_WINDOW_MS))) {
      logOutcome("warn", { actorUid, code: "ADMIN_RATE_LIMITED", httpStatus: 429 });
      return respond("ADMIN_RATE_LIMITED", 429);
    }

    const { uid } = await params;
    if (!isValidDocId(uid)) return respond("SELLER_NOT_FOUND", 404);

    // Sellers only: the uid must own a vendors record.
    const seller = await getAdminDb().collection("vendors").where("uid", "==", uid).limit(1).get();
    if (seller.empty) return respond("SELLER_NOT_FOUND", 404);
    targetUid = uid;
    const actor = { uid: requester.uid, email: requester.email };
    const finish = async (code: AdminResendCode, status: number, retryAfterSec?: number, resendId?: string | null) => {
      await audit(actor, uid, code, resendId);
      return respond(code, status, retryAfterSec);
    };

    let account;
    try {
      account = (await lookupAuthAccountsByUid([uid])).get(uid) ?? null;
    } catch {
      logOutcome("error", { actorUid, targetUid, code: "LOOKUP_FAILED", httpStatus: 502 });
      return finish("LOOKUP_FAILED", 502);
    }
    if (!account) return finish("ACCOUNT_NOT_FOUND", 404);
    if (!account.email) return finish("NO_EMAIL", 400);
    if (account.disabled) return finish("ACCOUNT_DISABLED", 409);
    // Never re-send to a verified account.
    if (account.emailVerified) return finish("ALREADY_VERIFIED", 200);

    const resend = getResend();
    if (!resend) {
      logOutcome("error", { actorUid, targetUid, code: "NOT_CONFIGURED", httpStatus: 500 });
      return finish("NOT_CONFIGURED", 500);
    }

    // The seller's own per-uid budget, BEFORE any provider is contacted.
    const admission = await admitAttempt(uid);
    if (!admission.admitted) {
      logOutcome("warn", { actorUid, targetUid, code: admission.code, httpStatus: 429, retryAfterSec: admission.retryAfterSec });
      return finish(admission.code, 429, admission.retryAfterSec);
    }

    const linkResult = await generateVerificationLink(account.email);
    if (!linkResult.ok) {
      if (linkResult.throttled) {
        const retryAfterSec = await recordProviderThrottle(uid);
        logOutcome("warn", {
          actorUid, targetUid, code: "PROVIDER_THROTTLED", httpStatus: 429, stage: linkResult.stage,
          providerHttpStatus: linkResult.providerHttpStatus, firebaseError: linkResult.firebaseError, retryAfterSec,
        });
        return finish("PROVIDER_THROTTLED", 429, retryAfterSec);
      }
      logOutcome("error", {
        actorUid, targetUid, code: "LINK_FAILED", httpStatus: 502, stage: linkResult.stage,
        providerHttpStatus: linkResult.providerHttpStatus, firebaseError: linkResult.firebaseError,
      });
      return finish("LINK_FAILED", 502);
    }

    // Same Resend boundary as the seller's own route: in local Auth-emulator
    // mode the link is discarded and nothing is mailed.
    if (isLocalAuthEmulatorMode()) {
      logOutcome("warn", { actorUid, targetUid, code: "NOT_CONFIGURED", httpStatus: 500, reason: "local-auth-emulator" });
      return finish("NOT_CONFIGURED", 500);
    }

    const name = await lookupDisplayName(uid);
    const { data, error: resendError } = await resend.emails.send({
      from: FROM,
      to: account.email,
      subject: SUBJECT,
      html: buildHtml(name, linkResult.link),
    });

    if (resendError) {
      logOutcome("error", {
        actorUid, targetUid, code: "SEND_FAILED", httpStatus: 502,
        resendErrorName: safeIdentifier(resendError.name, /^[a-z_]{1,64}$/),
        resendStatusCode: typeof resendError.statusCode === "number" ? resendError.statusCode : null,
      });
      return finish("SEND_FAILED", 502);
    }

    // Accepted by Resend — not proof of delivery; the id matches Resend's
    // delivery events without logging the address.
    const resendId = safeIdentifier((data as { id?: unknown } | null)?.id, /^[A-Za-z0-9-]{1,100}$/);
    logOutcome("info", { actorUid, targetUid, code: "SENT", httpStatus: 200, resendId });
    return finish("SENT", 200, undefined, resendId);
  } catch (error) {
    console.error("admin-seller-verification-email", {
      actorUid, targetUid, code: "INTERNAL_ERROR", httpStatus: 500,
      errorName: error instanceof Error ? error.name : "unknown", at: new Date().toISOString(),
    });
    return respond("INTERNAL_ERROR", 500);
  }
}
