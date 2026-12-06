import { getAdminApp, getAdminProjectId } from "@/lib/firebaseAdmin";
import { authEmulatorHost } from "@/lib/firebaseAdminEmulatorConfig";

// SERVER-ONLY. Looks a Firebase Auth account up BY EMAIL with the service
// account's own credentials (Identity Toolkit REST, project-scoped) — the same
// mechanism app/api/auth/send-verification-email uses, and for the same reason:
// firebase-admin/auth is never imported in this codebase (see
// lib/firebaseAdmin.ts). Used by the owner-only admin grant flow so the role is
// keyed on the account's real uid, never on an email the caller typed.
//
// Under the local Auth emulator (FIREBASE_AUTH_EMULATOR_HOST, never set in a
// deployment) the emulator's endpoint is used with its fixed "owner" token.

export type AuthAccount = {
  uid: string;
  email: string;
  emailVerified: boolean;
  disabled: boolean;
};

export async function lookupAuthAccountByEmail(email: string): Promise<AuthAccount | null> {
  const projectId = getAdminProjectId();
  const emulatorHost = authEmulatorHost();

  let base: string;
  let bearer: string;
  if (emulatorHost) {
    base = `http://${emulatorHost}/identitytoolkit.googleapis.com`;
    bearer = "owner";
  } else {
    base = "https://identitytoolkit.googleapis.com";
    const credential = getAdminApp().options.credential;
    if (!credential) throw new Error("Admin credential unavailable.");
    const token = await credential.getAccessToken();
    if (!token?.access_token) throw new Error("Admin access token unavailable.");
    bearer = token.access_token;
  }

  const response = await fetch(`${base}/v1/projects/${projectId}/accounts:lookup`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ email: [email] }),
  });
  if (!response.ok) throw new Error(`Account lookup failed (HTTP ${response.status}).`);

  const data = (await response.json()) as {
    users?: { localId?: string; email?: string; emailVerified?: boolean; disabled?: boolean }[];
  };
  const user = data.users?.[0];
  if (!user?.localId || typeof user.email !== "string") return null;
  return {
    uid: user.localId,
    email: user.email.toLowerCase(),
    emailVerified: user.emailVerified === true,
    disabled: user.disabled === true,
  };
}

/** An Auth account found by uid. `email` is null when the account has none. */
export type AuthAccountByUid = {
  uid: string;
  email: string | null;
  emailVerified: boolean;
  disabled: boolean;
};

/** Identity Toolkit accounts:lookup accepts at most this many localIds per call. */
export const MAX_UID_LOOKUP = 100;

// SERVER-ONLY. Looks Firebase Auth accounts up BY UID (localId), with the same
// credentials and emulator branch as lookupAuthAccountByEmail above. Used by
// the admin seller verification-email routes so an admin acts on a seller's
// uid and the recipient is always the account's REGISTERED address — never an
// address typed by the caller. Uids with no account are simply absent from
// the returned map. Throws on a failed lookup (callers answer generically).
export async function lookupAuthAccountsByUid(uids: string[]): Promise<Map<string, AuthAccountByUid>> {
  const found = new Map<string, AuthAccountByUid>();
  const unique = [...new Set(uids)];
  if (unique.length === 0) return found;
  if (unique.length > MAX_UID_LOOKUP) throw new Error("Too many uids for one lookup.");

  const projectId = getAdminProjectId();
  const emulatorHost = authEmulatorHost();

  let base: string;
  let bearer: string;
  if (emulatorHost) {
    base = `http://${emulatorHost}/identitytoolkit.googleapis.com`;
    bearer = "owner";
  } else {
    base = "https://identitytoolkit.googleapis.com";
    const credential = getAdminApp().options.credential;
    if (!credential) throw new Error("Admin credential unavailable.");
    const token = await credential.getAccessToken();
    if (!token?.access_token) throw new Error("Admin access token unavailable.");
    bearer = token.access_token;
  }

  const response = await fetch(`${base}/v1/projects/${projectId}/accounts:lookup`, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
    body: JSON.stringify({ localId: unique }),
  });
  if (!response.ok) throw new Error(`Account lookup failed (HTTP ${response.status}).`);

  const data = (await response.json()) as {
    users?: { localId?: string; email?: string; emailVerified?: boolean; disabled?: boolean }[];
  };
  for (const user of data.users ?? []) {
    if (typeof user.localId !== "string" || !unique.includes(user.localId)) continue;
    found.set(user.localId, {
      uid: user.localId,
      email: typeof user.email === "string" && user.email ? user.email.toLowerCase() : null,
      emailVerified: user.emailVerified === true,
      disabled: user.disabled === true,
    });
  }
  return found;
}
