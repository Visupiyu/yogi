import { verifyRequestUser } from "@/lib/serverAuth";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { isValidDocId } from "@/lib/customerAccount/customerGuards";
import { lookupAuthAccountsByUid } from "@/lib/authUserLookup";
import { MAX_STATUS_UIDS, type SellerEmailState } from "@/lib/adminSellerVerification";

// ---------------------------------------------------------------------------
// POST /api/admin/sellers/verification-status   { uids: string[] }
//
// Admin only. For up to MAX_STATUS_UIDS seller uids, the Firebase Auth email
// verification state, so the Admin Vendors page shows "Resend Verification
// Email" only for sellers who are not verified yet. Read-only: nothing is
// written except the admin's own request budget. Uids without a vendors
// record are left out (sellers only), and the response never contains an
// email address — only a state per uid.
// ---------------------------------------------------------------------------

const ADMIN_RATE_LIMIT_MAX = 120;
const ADMIN_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
// Firestore "in" queries accept at most 30 values.
const IN_QUERY_MAX = 30;

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Not authorized." }, { status: 403 });
    if (!(await isWithinRateLimit("admin-seller-verify-status", requester.uid, ADMIN_RATE_LIMIT_MAX, ADMIN_RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }

    const body = (await request.json().catch(() => null)) as { uids?: unknown } | null;
    const raw = body?.uids;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_STATUS_UIDS || !raw.every(isValidDocId)) {
      return Response.json({ error: `uids must be 1 to ${MAX_STATUS_UIDS} valid ids.` }, { status: 400 });
    }
    const uids = [...new Set(raw as string[])];

    // Sellers only: keep the uids that own a vendors record.
    const db = getAdminDb();
    const sellerUids = new Set<string>();
    for (let i = 0; i < uids.length; i += IN_QUERY_MAX) {
      const snap = await db.collection("vendors").where("uid", "in", uids.slice(i, i + IN_QUERY_MAX)).get();
      for (const d of snap.docs) {
        const u = d.data().uid;
        if (typeof u === "string") sellerUids.add(u);
      }
    }

    const accounts = sellerUids.size ? await lookupAuthAccountsByUid([...sellerUids]) : new Map();
    const statuses: Record<string, SellerEmailState> = {};
    for (const uid of sellerUids) {
      const a = accounts.get(uid);
      statuses[uid] = !a ? "NO_ACCOUNT" : a.disabled ? "DISABLED" : !a.email ? "NO_EMAIL" : a.emailVerified ? "VERIFIED" : "UNVERIFIED";
    }
    return Response.json({ statuses });
  } catch (error) {
    console.error("admin seller verification status failed:", error instanceof Error ? error.name : "error");
    return Response.json({ error: "Could not load verification status." }, { status: 500 });
  }
}
