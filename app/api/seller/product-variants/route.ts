import crypto from "node:crypto";
import { verifyRequestUser } from "@/lib/serverAuth";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { findSellerVendor } from "@/lib/sellerBusinessServer";
import { planSellerProductEdit, writeSellerProductEdit } from "@/lib/products/sellerProductUpdate";
import {
  diffMatrix,
  matchesBase,
  matrixDimensions,
  matrixSupport,
  storedMatrixVariants,
  validateMatrix,
  type MatrixChange,
} from "@/lib/products/variantMatrix";

// ---------------------------------------------------------------------------
// Variant Matrix (V1) — save every variant of one product at once.
//
// Same gates as app/api/seller/update-product: a verified seller whose ONE
// vendor record is Approved, editing a product whose stored vendorId is that
// seller (another seller's product or an unknown id: the same 404, never
// touched). The grid rows are checked by lib/products/variantMatrix (existing
// variants keep their id and options, same dimensions everywhere, no
// duplicates, whole-unit stock, price 0 = product price), new variants get a
// server-generated id, and product.stock is set to the variant total
// (Strategy 1, lib/products/inventory.ts) — never the other way round. The
// write then goes through the SAME seller edit as the product form
// (lib/products/sellerProductUpdate): money validation, the ₹499 / MRP policy
// for priced variants, the derived discount, and the re-review of a live
// product whose variants were added or removed.
//
// Stale saves are refused: the request carries the variants and stock the
// grid was opened with, and if an order or another edit changed them in the
// meantime the save is rejected (409) so live stock is never overwritten.
// Everything is decided inside one transaction on the product as stored.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const NOT_FOUND = "Product not found in your products.";

type Outcome =
  | { kind: "saved"; changes: MatrixChange[]; reReview: string[]; stock: number }
  | { kind: "unchanged" }
  | { kind: "error"; status: number; error: string; errors?: string[]; rowErrors?: Record<number, string[]> };

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });

    if (!(await isWithinRateLimit("product-variants", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }

    let body: { productId?: unknown; base?: unknown; variants?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }
    const productId = typeof body?.productId === "string" ? body.productId : "";
    if (!productId || productId.includes("/") || productId.length > 200) {
      return Response.json({ error: "Missing product id." }, { status: 400 });
    }

    const db = getAdminDb();
    const lookup = await findSellerVendor(db, requester.uid);
    if (lookup.kind !== "ok") {
      return Response.json(
        {
          error:
            lookup.kind === "duplicate"
              ? "Your seller account has more than one record. Please contact YOMICO support."
              : "No seller account found for this login.",
        },
        { status: 403 }
      );
    }
    if ((lookup.data as { status?: unknown }).status !== "Approved") {
      return Response.json({ error: "Your seller account is not approved to change products." }, { status: 403 });
    }

    const ref = db.collection("products").doc(productId);
    const outcome = await db.runTransaction<Outcome>(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.exists ? (snap.data() as Record<string, unknown>) : null;
      // Owner only — identity from the verified token, never the body.
      if (!existing || existing.vendorId !== requester.uid) return { kind: "error", status: 404, error: NOT_FOUND };

      const support = matrixSupport(existing);
      if (!support.ok) return { kind: "error", status: 400, error: support.reason };

      // Saved against what the grid was opened with (orders decrement
      // variant stock; never overwrite it with an older figure).
      if (!matchesBase(existing, body.base)) {
        return {
          kind: "error",
          status: 409,
          error: "This product's variants changed since you opened this page (for example, an order was placed). Reload to see the latest stock, then make your changes again.",
        };
      }

      const dims = matrixDimensions(existing);
      const stored = storedMatrixVariants(existing);
      const checked = validateMatrix(stored, body.variants, dims);
      if (!checked.ok) {
        return { kind: "error", status: 400, error: checked.errors[0] || "Some variants need fixing.", errors: checked.errors, rowErrors: checked.rowErrors };
      }

      // Existing variants keep every stored field (only price / stock change);
      // new ones get a server id.
      const rawById = new Map(
        (Array.isArray(existing.variants) ? (existing.variants as Record<string, unknown>[]) : [])
          .filter((v) => v && typeof v.id === "string")
          .map((v) => [v.id as string, v])
      );
      const next = checked.variants.map((v) =>
        v.id
          ? { ...rawById.get(v.id), id: v.id, attributes: v.attributes, stock: v.stock, price: v.price }
          : { id: crypto.randomUUID(), attributes: v.attributes, stock: v.stock, price: v.price }
      );
      const changes = diffMatrix(stored, checked.variants, dims);
      if (changes.length === 0) return { kind: "unchanged" };

      const stock = next.reduce((sum, v) => sum + v.stock, 0);
      const plan = planSellerProductEdit(existing, { variants: next, stock });
      if (!plan.ok) return { kind: "error", status: plan.status, error: plan.error, ...(plan.errors ? { errors: plan.errors } : {}) };

      writeSellerProductEdit(tx, db, ref, existing, plan);
      return { kind: "saved", changes, reReview: plan.reReview, stock };
    });

    if (outcome.kind === "error") {
      return Response.json(
        {
          error: outcome.error,
          ...(outcome.errors ? { errors: outcome.errors } : {}),
          ...(outcome.rowErrors ? { rowErrors: outcome.rowErrors } : {}),
        },
        { status: outcome.status }
      );
    }
    if (outcome.kind === "unchanged") return Response.json({ success: true, unchanged: true });
    return Response.json({
      success: true,
      changes: outcome.changes,
      stock: outcome.stock,
      reReview: outcome.reReview.length > 0,
      reReviewFields: outcome.reReview,
    });
  } catch (error) {
    console.error("product-variants failed:", error);
    return Response.json({ error: "Could not save the variants. Please try again." }, { status: 500 });
  }
}
