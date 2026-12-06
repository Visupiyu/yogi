import { Timestamp } from "firebase-admin/firestore";
import { verifyRequestUser } from "@/lib/serverAuth";
import { sellerEmailNotVerified } from "@/lib/sellerEmailVerification";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { findSellerVendor } from "@/lib/sellerBusinessServer";
import { buildLowStockReport, lowStockItemsFor, validateLowStockThreshold } from "@/lib/products/lowStock";

// ---------------------------------------------------------------------------
// Smart Low-Stock Alerts (V1).
//
//   GET  — this seller's low / out-of-stock products and variants
//          (lib/products/lowStock.ts: variant stock is checked per variant,
//          never via the aggregate product.stock). Read-only.
//   POST { productId, threshold } — set one product's alert level (its
//          existing `minStock`). Writes only minStock (+ updatedAt); stock,
//          orders and checkout are never touched.
//
// Identity is the verified token; products are read by vendorId == uid, and a
// threshold change re-checks the stored product's vendorId inside the
// transaction (another seller's product or an unknown id: the same 404).
// Changing a threshold needs an Approved seller account, like any product edit
// (app/api/seller/update-product). minStock is not reviewed content, so the
// product's approval state is unchanged.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 120;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const NOT_FOUND = "Product not found in your products.";

// The cause (gRPC code + message), never a bare error name.
function logFailure(label: string, error: unknown) {
  const e = (error && typeof error === "object" ? error : {}) as { code?: unknown; message?: unknown };
  console.error(label, { code: e.code ?? null, message: String(e.message ?? error).slice(0, 300) });
}

async function sellerGate(request: Request, needApproved: boolean) {
  const requester = await verifyRequestUser(request);
  if (!requester) return { error: Response.json({ error: "Please sign in." }, { status: 401 }) };
  // Seller routes require a server-verified email (lib/sellerEmailVerification.ts).
  const unverified = sellerEmailNotVerified(requester);
  if (unverified) return { error: unverified };
  if (!(await isWithinRateLimit("seller-low-stock", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
    return { error: Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 }) };
  }
  const db = getAdminDb();
  const lookup = await findSellerVendor(db, requester.uid);
  if (lookup.kind !== "ok") {
    return {
      error: Response.json(
        { error: lookup.kind === "duplicate" ? "Your seller account has more than one record. Please contact YOMICO support." : "No seller account found for this login." },
        { status: 403 }
      ),
    };
  }
  if (needApproved && (lookup.data as { status?: unknown }).status !== "Approved") {
    return { error: Response.json({ error: "Your seller account is not approved to change products." }, { status: 403 }) };
  }
  return { uid: requester.uid, db };
}

export async function GET(request: Request) {
  try {
    const gate = await sellerGate(request, false);
    if ("error" in gate) return gate.error;
    const snap = await gate.db.collection("products").where("vendorId", "==", gate.uid).get();
    return Response.json(buildLowStockReport(snap.docs.map((d) => ({ id: d.id, data: d.data() }))));
  } catch (error) {
    logFailure("seller low-stock list failed:", error);
    return Response.json({ error: "Could not load low-stock alerts. Please try again." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  try {
    const gate = await sellerGate(request, true);
    if ("error" in gate) return gate.error;

    let body: { productId?: unknown; threshold?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }
    const productId = typeof body?.productId === "string" ? body.productId : "";
    if (!productId || productId.includes("/") || productId.length > 200) {
      return Response.json({ error: "Missing product id." }, { status: 400 });
    }
    const checked = validateLowStockThreshold(body.threshold);
    if (!checked.ok) return Response.json({ error: checked.error }, { status: 400 });

    const { db, uid } = gate;
    const ref = db.collection("products").doc(productId);
    const result = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const product = snap.exists ? (snap.data() as Record<string, unknown>) : null;
      if (!product || product.vendorId !== uid) return { status: 404 as const };
      if (product.minStock !== checked.threshold) {
        tx.update(ref, { minStock: checked.threshold, updatedAt: Timestamp.now() });
      }
      return { status: 200 as const, items: lowStockItemsFor(productId, { ...product, minStock: checked.threshold }) };
    });
    if (result.status === 404) return Response.json({ error: NOT_FOUND }, { status: 404 });
    return Response.json({ success: true, productId, threshold: checked.threshold, items: result.items });
  } catch (error) {
    logFailure("seller low-stock threshold failed:", error);
    return Response.json({ error: "Could not save the alert level. Please try again." }, { status: 500 });
  }
}
