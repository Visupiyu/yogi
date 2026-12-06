// ==========================================
// YOMICO Marketplace
// lib/adminLoginGate.ts
// ==========================================
//
// The admin-login email-verification gate (app/admin-login/page.tsx).
//
// An unverified account is ALWAYS signed out here and NO verification email
// is sent automatically — the earlier automatic send awaited a call that now
// refuses repeats (the server-side cooldown in lib/verificationEmailPolicy.ts)
// and its throw skipped the sign-out, leaving the account signed in.
//
// Admin authorization is unchanged: being verified is necessary, never
// sufficient — a verified account is still checked by /api/admin/whoami and
// by firestore.rules' isAdmin(). Dependency-free (sign-out is passed in), so
// it can be tested without Firebase.

export type UnverifiedAdminOutcome = "NOT_ADMIN" | "VERIFY_PENDING";

export const ADMIN_VERIFY_PENDING_MESSAGE =
  "This admin account's email address isn't verified yet, which admin access requires. " +
  "Open the verification link that was emailed to this address (check your spam or junk folder too), " +
  "then log in again here.";

/** Sign out without ever throwing; reports whether it succeeded. */
export async function signOutSafely(signOut: () => Promise<void>): Promise<boolean> {
  try {
    await signOut();
    return true;
  } catch {
    return false;
  }
}

/**
 * Decide what an UNVERIFIED sign-in sees, after signing it out. Only the owner
 * address can be a would-be admin at this point (granted admins must already
 * be verified), so anyone else gets the same answer as any non-admin.
 */
export async function gateUnverifiedAdmin(params: {
  email: string;
  ownerEmail: string;
  signOut: () => Promise<void>;
}): Promise<{ outcome: UnverifiedAdminOutcome; signedOut: boolean }> {
  const outcome: UnverifiedAdminOutcome =
    params.email.trim().toLowerCase() === params.ownerEmail.trim().toLowerCase() ? "VERIFY_PENDING" : "NOT_ADMIN";
  const signedOut = await signOutSafely(params.signOut);
  return { outcome, signedOut };
}
