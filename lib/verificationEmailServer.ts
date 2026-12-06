import { Resend } from "resend";
import { EMAIL_FROM, SITE_URL as CANONICAL_SITE_URL } from "@/lib/siteConfig";
import { getAdminApp, getAdminDb, getAdminProjectId } from "@/lib/firebaseAdmin";
import { authEmulatorHost } from "@/lib/firebaseAdminEmulatorConfig";
import {
  VERIFICATION_EMAIL_LIMITS,
  admitVerificationAttempt,
  firebaseErrorIdentifier,
  isProviderThrottle,
  retryAfterSecUntil,
  type VerificationAdmission,
  type VerificationRateState,
} from "@/lib/verificationEmailPolicy";

// ---------------------------------------------------------------------------
// SERVER-ONLY building blocks of the branded verification email, shared by
// app/api/auth/send-verification-email (the signed-in user's own request) and
// app/api/admin/sellers/[uid]/verification-email (an admin's resend for a
// seller). MOVED here unchanged from the first route (route files may only
// export HTTP handlers), so both routes use the SAME link generation, the SAME
// per-uid admission (rateLimits/verify-email_{uid}: cooldown, window cap,
// provider backoff — lib/verificationEmailPolicy.ts), the SAME emulator-mode
// Resend boundary and the SAME email. See the first route's header for the
// full rationale (no firebase-admin/auth, returnOobLink, emulator branch).
// ---------------------------------------------------------------------------

export const FROM = EMAIL_FROM;
export const SUBJECT = "Verify your YOMICO account";

// Where the customer lands after Firebase accepts the verification. No env var
// for the site URL exists in this project, so this matches the canonical
// domain already declared in app/layout.tsx's metadataBase, while still
// honouring NEXT_PUBLIC_SITE_URL if one is added later. Never a localhost URL.
export const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || CANONICAL_SITE_URL;

// True whenever this process is wired to the local Firebase Auth emulator —
// either signal is enough. Plain env reads (cannot throw), checked on every
// request immediately before the only Resend call. Never true on a Vercel
// deployment (emulator configuration is refused there).
export function isLocalAuthEmulatorMode(): boolean {
  return (
    process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === "true" ||
    !!process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim()
  );
}

// Read on every request (one client per key), so a missing key is reported as
// NOT_CONFIGURED rather than frozen at module load.
let cachedResend: { key: string; client: Resend } | null = null;
export function getResend(): Resend | null {
  const key = process.env.RESEND_API_KEY;
  if (!key) return null;
  if (!cachedResend || cachedResend.key !== key) cachedResend = { key, client: new Resend(key) };
  return cachedResend.client;
}

export function safeIdentifier(v: unknown, pattern: RegExp): string | null {
  return typeof v === "string" && pattern.test(v) ? v : null;
}

// ---------------------------------------------------------------------------
// Admission (cooldown + window cap + provider backoff), atomic per uid
// ---------------------------------------------------------------------------

export function rateRef(uid: string) {
  return getAdminDb().collection("rateLimits").doc(`verify-email_${uid}`);
}

export async function admitAttempt(uid: string): Promise<VerificationAdmission> {
  const ref = rateRef(uid);
  return getAdminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const state = snap.exists ? (snap.data() as VerificationRateState) : null;
    // Read the clock inside the transaction body so a contention retry
    // decides on the current time and the current stored state.
    const decision = admitVerificationAttempt(state, Date.now());
    // Only an admitted attempt writes: a refusal never consumes the window
    // and never extends the cooldown or the provider block.
    if (decision.admitted) tx.set(ref, decision.next, { merge: true });
    return decision;
  });
}

// Called only after an ADMITTED attempt was throttled by Firebase. Never
// shortens an existing block; at most one admitted attempt can be in flight
// per cooldown, so the block is not re-extended by a burst.
export async function recordProviderThrottle(uid: string): Promise<number> {
  const ref = rateRef(uid);
  return getAdminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const now = Date.now();
    const existing = snap.exists ? (snap.data() as VerificationRateState).providerBlockedUntil : undefined;
    const current = typeof existing === "number" && Number.isFinite(existing) ? existing : 0;
    const until = Math.max(current, now + VERIFICATION_EMAIL_LIMITS.providerBackoffMs);
    tx.set(ref, { providerBlockedUntil: until }, { merge: true });
    return retryAfterSecUntil(until, now, VERIFICATION_EMAIL_LIMITS.providerBackoffMs);
  });
}

// ---------------------------------------------------------------------------
// Display name and email body
// ---------------------------------------------------------------------------

// The name is rendered into HTML, and it originates from a signup form, so it
// must never be interpolated raw.
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Read the greeting name from trusted Firestore data, never from the request.
// Customers get a users/{uid} doc at signup; sellers register before their
// vendor document exists, so both lookups may legitimately miss — in which
// case the email simply greets without a name.
export async function lookupDisplayName(uid: string): Promise<string | null> {
  const db = getAdminDb();

  try {
    const userSnap = await db.collection("users").doc(uid).get();
    const name = userSnap.exists ? userSnap.data()?.name : null;
    if (typeof name === "string" && name.trim()) return name.trim();
  } catch (error) {
    console.error("send-verification-email: users lookup failed:", error instanceof Error ? error.name : "error");
  }

  try {
    const vendorSnap = await db
      .collection("vendors")
      .where("uid", "==", uid)
      .limit(1)
      .get();
    if (!vendorSnap.empty) {
      const vendor = vendorSnap.docs[0].data();
      for (const field of [vendor?.fullName, vendor?.businessName]) {
        if (typeof field === "string" && field.trim()) return field.trim();
      }
    }
  } catch (error) {
    console.error("send-verification-email: vendors lookup failed:", error instanceof Error ? error.name : "error");
  }

  return null;
}

// ---------------------------------------------------------------------------
// Link generation (Identity Toolkit accounts:sendOobCode, returnOobLink)
// ---------------------------------------------------------------------------

export type LinkStage = "config" | "project-id" | "credential" | "token" | "request" | "response";

export type LinkResult =
  | { ok: true; link: string }
  | {
      ok: false;
      stage: LinkStage;
      providerHttpStatus: number | null;
      /** Firebase's leading error identifier only — never its free text. */
      firebaseError: string | null;
      throttled: boolean;
    };

export function linkFailure(stage: LinkStage, providerHttpStatus: number | null = null, firebaseError: string | null = null): LinkResult {
  return { ok: false, stage, providerHttpStatus, firebaseError, throttled: false };
}

// Mints the verification link without sending Firebase's own email.
// returnOobLink:true is what makes Identity Toolkit hand the link back to us
// instead of mailing it, so the customer only ever receives the Resend copy.
export async function generateVerificationLink(email: string): Promise<LinkResult> {
  let emulatorHost: string | null;
  try {
    emulatorHost = authEmulatorHost();
  } catch {
    return linkFailure("config");
  }

  let projectId: string;
  try {
    // The service account's OWN project_id — see getAdminProjectId() in
    // lib/firebaseAdmin.ts. Never the client-config firebaseConfig.projectId.
    projectId = getAdminProjectId();
  } catch {
    return linkFailure("project-id");
  }

  const base = emulatorHost
    ? `http://${emulatorHost}/identitytoolkit.googleapis.com`
    : "https://identitytoolkit.googleapis.com";
  const endpoint = `${base}/v1/projects/${projectId}/accounts:sendOobCode`;

  let bearer: string;
  if (emulatorHost) {
    bearer = "owner";
  } else {
    const credential = getAdminApp().options.credential;
    if (!credential) return linkFailure("credential");
    try {
      // Never logged, never returned — only its presence is ever reported.
      const token = await credential.getAccessToken();
      if (!token?.access_token) return linkFailure("token");
      bearer = token.access_token;
    } catch {
      return linkFailure("token");
    }
  }

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${bearer}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        requestType: "VERIFY_EMAIL",
        email,
        returnOobLink: true,
        continueUrl: SITE_URL,
      }),
    });
  } catch {
    return linkFailure("request");
  }

  if (!response.ok) {
    // Identity Toolkit returns { error: { code, message, status } }. Only the
    // leading identifier of `message` is kept (e.g. TOO_MANY_ATTEMPTS_TRY_LATER).
    let rawMessage: unknown = null;
    try {
      const parsed = (await response.json()) as { error?: { message?: unknown } };
      rawMessage = parsed?.error?.message;
    } catch {
      rawMessage = null;
    }
    return {
      ok: false,
      stage: "request",
      providerHttpStatus: response.status,
      firebaseError: firebaseErrorIdentifier(rawMessage),
      throttled: isProviderThrottle(rawMessage),
    };
  }

  let data: { oobLink?: unknown };
  try {
    data = (await response.json()) as { oobLink?: unknown };
  } catch {
    return linkFailure("response", response.status);
  }

  if (typeof data.oobLink !== "string" || !data.oobLink) {
    return linkFailure("response", response.status);
  }

  return { ok: true, link: data.oobLink };
}

export function buildHtml(name: string | null, link: string): string {
  const greeting = name ? `Hello ${escapeHtml(name)},` : "Hello,";

  return `
  <div style="margin:0;padding:0;background:#f4f5f7;">
    <div style="max-width:560px;margin:0 auto;padding:32px 20px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
      <div style="background:linear-gradient(90deg,#16a34a,#2563eb);border-radius:20px;padding:28px 24px;text-align:center;">
        <div style="font-size:28px;font-weight:700;letter-spacing:1px;color:#ffffff;">YOMICO</div>
        <div style="margin-top:6px;font-size:13px;color:#e5f5ea;">Your trusted marketplace</div>
      </div>

      <div style="background:#ffffff;border-radius:20px;padding:32px 28px;margin-top:16px;">
        <p style="margin:0 0 16px;font-size:17px;font-weight:600;">${greeting}</p>

        <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#374151;">
          Welcome to YOMICO. We're glad to have you with us.
        </p>

        <p style="margin:0 0 26px;font-size:15px;line-height:1.6;color:#374151;">
          To finish setting up your account, please confirm this email address
          belongs to you. It keeps your account secure and lets us send you
          order updates.
        </p>

        <div style="text-align:center;margin:0 0 26px;">
          <a href="${link}"
             style="display:inline-block;background:#16a34a;color:#ffffff;text-decoration:none;font-size:16px;font-weight:700;padding:15px 38px;border-radius:12px;">
            Verify My Email
          </a>
        </div>

        <p style="margin:0 0 8px;font-size:13px;line-height:1.6;color:#6b7280;">
          If the button doesn't work, copy and paste this link into your browser:
        </p>
        <p style="margin:0 0 22px;font-size:12px;line-height:1.5;color:#2563eb;word-break:break-all;">
          ${link}
        </p>

        <p style="margin:0;padding-top:18px;border-top:1px solid #e5e7eb;font-size:13px;line-height:1.6;color:#6b7280;">
          If you didn't create a YOMICO account, you can safely ignore this
          email — no account will be activated without confirming.
        </p>
      </div>

      <div style="text-align:center;padding:22px 10px 0;font-size:12px;line-height:1.6;color:#9ca3af;">
        <div style="font-weight:600;color:#6b7280;">YOMICO</div>
        <div>This is an automated message, please don't reply to it.</div>
        <div style="margin-top:6px;">© ${new Date().getFullYear()} YOMICO. All rights reserved.</div>
      </div>
    </div>
  </div>`;
}
