import { verifyRequestUser } from "@/lib/serverAuth";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { Timestamp } from "firebase-admin/firestore";
import { planAdminPriceCategoryEdit } from "@/lib/products/adminPriceCategoryEdit";

// ---------------------------------------------------------------------------
// ADMIN price / category change (Stage 6A closure, P1):
//   POST /api/admin/products/[id]/price-category
//     { sellingPrice?, price?, variantPrices?, categoryId?, subCategoryId?, leafCategoryId? }
//
// The admin browser may no longer write these directly (firestore.rules).
// Admin only (verified token). The product is read inside the transaction and
// lib/products/adminPriceCategoryEdit decides: a product on sale must still
// meet the approval requirements (₹499 on every chargeable price; a Combo not
// in Grocery and with orderable contents) after the change, or nothing is
// written (409). The change and its audit entry commit together.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 120;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

type Outcome =
  | { status: 200; changes: Record<string, unknown> }
  | { status: 400 | 404 | 409; error: string; code?: string; errors?: string[] };

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Not authorized." }, { status: 403 });
    if (
      !(await isWithinRateLimit("admin-product-price-category", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))
    ) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }

    const { id } = await ctx.params;
    const productId = typeof id === "string" ? id : "";
    if (!productId || productId.includes("/") || productId.length > 200) {
      return Response.json({ error: "Missing product id." }, { status: 400 });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }

    const db = getAdminDb();
    const ref = db.collection("products").doc(productId);

    const outcome: Outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { status: 404, error: "Product not found." };
      const product = snap.data() || {};
      const plan = planAdminPriceCategoryEdit(product, body);
      if (!plan.ok) return { status: plan.status, error: plan.error, code: plan.code, errors: plan.errors };

      const now = Timestamp.now();
      tx.update(ref, { ...plan.changes, updatedAt: now });
      tx.set(db.collection("audit_logs").doc(), {
        actorUid: requester.uid,
        actorEmail: requester.email || "",
        action: "product_price_category_update",
        targetId: productId,
        details: {
          title: typeof product.title === "string" ? product.title : "",
          vendorId: typeof product.vendorId === "string" ? product.vendorId : "",
          previous: plan.previous,
          next: plan.changes,
          requirementsChecked: plan.checked,
        },
        createdAt: now,
      });
      return { status: 200, changes: plan.changes };
    });

    if (outcome.status !== 200) {
      return Response.json(
        {
          error: outcome.error,
          ...(outcome.code ? { code: outcome.code } : {}),
          ...(outcome.errors ? { errors: outcome.errors } : {}),
        },
        { status: outcome.status }
      );
    }
    return Response.json({ success: true, productId, changes: Object.keys(outcome.changes) });
  } catch (error) {
    console.error("admin product price/category update failed:", error);
    return Response.json({ error: "Could not update the product. Please try again." }, { status: 500 });
  }
}
