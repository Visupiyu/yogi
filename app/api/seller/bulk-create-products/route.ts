import { verifyRequestUser } from "@/lib/serverAuth";
import { sellerEmailNotVerified } from "@/lib/sellerEmailVerification";
import { autoSkuProductDocId, bulkProductDocId, generateBulkSku, withVariantIds } from "@/lib/products/bulkUploadServer";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { Timestamp } from "firebase-admin/firestore";
import { mintSequential } from "@/lib/humanIds";
import { canSellerList, sellerListingBlockReason } from "@/lib/sellerTax";
import { deriveDiscountPercent } from "@/lib/products/sellerProductValidation";
import { NEW_PRODUCT_MODERATION } from "@/lib/products/visibility";
import { findSellerVendor } from "@/lib/sellerBusinessServer";
import { selectFirebaseConfig } from "@/lib/firebaseConfig";
import {
  MAX_BULK_ROWS,
  blankSkuMatchError,
  blankSkuMatches,
  checkSubmittedBulkProduct,
  duplicateMessage,
  normalizeSku,
  productFingerprint,
  summarize,
  type BulkMode,
  type BulkRowResult,
} from "@/lib/products/bulkUpload";

// ---------------------------------------------------------------------------
// Bulk Product Upload (V1) — server-authoritative creation of up to
// MAX_BULK_ROWS products, with or without variants, from one Excel upload.
//
// Same gates as app/api/seller/create-product, applied once per request:
// verified identity, an admin-Approved seller (one vendor record — duplicates
// are refused, lib/sellerBusinessServer), GST listing eligibility. Each row is
// then checked and REBUILT by lib/products/bulkUpload (only bulk product
// fields, the existing money rules incl. the ₹499 floor, a real category,
// specifications and variants that category allows, stock equal to the
// variants' total, photos this seller uploaded) — the browser's object is
// never stored as sent. Variant ids are created here, never by the browser.
//
//   mode "check"  — validate only (photos not required yet); nothing written.
//   mode "import" — create every valid row; each row independently, so one
//                   bad row never blocks the others (partial success).
//
// Duplicates: a product's document id is derived from (seller, SKU) — or, when
// the SKU cell is blank, from (seller, title + brand + model + leaf category;
// productFingerprint) — and the row is written with a create-only transaction,
// so a double click, a retry after a dropped connection, or re-uploading an
// unchanged row never creates a second product from a row that already created
// one (while that product exists) — the second attempt reports "duplicate"
// with the existing product's id, SKU and number. A SKU the seller currently
// uses on any other product (e.g. one added with the form), or a blank-SKU row
// currently matching any product they have, is a duplicate too. That second
// kind of match reserves nothing: if that product's SKU / matching details
// change later, the same row can create a product. A blank-SKU row matching
// another row of the same upload is refused.
//
// A blank SKU is generated here, from the product number minted in the same
// transaction (generateBulkSku); the browser never chooses it. Every created product starts exactly like a form-created
// one: pending admin review and hidden (NEW_PRODUCT_MODERATION), vendorId and
// vendorName from the server, counters at zero, a freshly minted
// productNumber, and the server-derived discount.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) {
      return Response.json({ error: "Please sign in." }, { status: 401 });
    }
    // Seller routes require a server-verified email (lib/sellerEmailVerification.ts).
    const unverified = sellerEmailNotVerified(requester);
    if (unverified) return unverified;

    if (!(await isWithinRateLimit("bulk-create-products", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many uploads. Please wait a few minutes and try again." }, { status: 429 });
    }

    let body: { mode?: unknown; rows?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }

    const mode = body.mode;
    if (mode !== "check" && mode !== "import") {
      return Response.json({ error: "Invalid mode." }, { status: 400 });
    }
    const rows = body.rows;
    if (!Array.isArray(rows) || rows.length === 0) {
      return Response.json({ error: "No products to upload." }, { status: 400 });
    }
    if (rows.length > MAX_BULK_ROWS) {
      return Response.json({ error: `Upload at most ${MAX_BULK_ROWS} products at a time.` }, { status: 400 });
    }
    const rowNumbers = new Set<number>();
    for (const row of rows) {
      const n = (row as { rowNumber?: unknown })?.rowNumber;
      if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || rowNumbers.has(n)) {
        return Response.json({ error: "Each product needs its own row number." }, { status: 400 });
      }
      rowNumbers.add(n);
    }

    const db = getAdminDb();

    // ---- seller gates (once per request; same as create-product) ----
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
    const vendor = lookup.data as {
      status?: string;
      businessName?: string;
      fullName?: string;
      taxProfile?: { gstStatus?: string; gstin?: string };
      taxVerificationStatus?: string;
    };
    if (vendor.status !== "Approved") {
      return Response.json({ error: "Your seller account is not approved for listing products." }, { status: 403 });
    }
    const listingProfile = {
      gstStatus: vendor.taxProfile?.gstStatus,
      gstin: vendor.taxProfile?.gstin,
      taxVerificationStatus: vendor.taxVerificationStatus,
    };
    if (!canSellerList(listingProfile)) {
      return Response.json(
        {
          error: sellerListingBlockReason(listingProfile) || "Your GST profile does not allow listing yet.",
          code: "GST_LISTING_BLOCKED",
        },
        { status: 403 }
      );
    }

    // ---- per-row checks (nothing written yet) ----
    const imagePolicy = {
      bucket: selectFirebaseConfig().storageBucket,
      allowEmulator: process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === "true",
    };
    type Checked = {
      rowNumber: number;
      /** As submitted; "" = generate one. */
      sku: string;
      product?: Record<string, unknown>;
      errors: string[];
    };
    const checked: Checked[] = (rows as { rowNumber: number; product?: unknown }[]).map((row) => {
      const result = checkSubmittedBulkProduct(row.product, {
        uid: requester.uid,
        requireImages: mode === "import",
        images: imagePolicy,
      });
      const rawSku = (row.product as { sku?: unknown } | undefined)?.sku;
      const sku = result.ok ? String(result.product.sku) : typeof rawSku === "string" ? rawSku.trim() : "";
      return result.ok
        ? { rowNumber: row.rowNumber, sku, product: result.product, errors: [] }
        : { rowNumber: row.rowNumber, sku, errors: result.errors };
    });

    // The same SKU twice in one upload: neither row is created.
    const rowsBySku = new Map<string, number[]>();
    for (const c of checked) {
      const key = normalizeSku(c.sku);
      if (key) rowsBySku.set(key, [...(rowsBySku.get(key) || []), c.rowNumber]);
    }
    for (const c of checked) {
      const same = rowsBySku.get(normalizeSku(c.sku)) || [];
      if (same.length > 1) {
        c.errors.push(`SKU "${c.sku}" is also used in row ${same.filter((r) => r !== c.rowNumber).join(", ")}. Each SKU can be used only once.`);
        c.product = undefined;
      }
    }

    // Blank-SKU rows that match another row of this upload. An invalid row
    // still counts as the other row, so the outcome doesn't depend on it.
    const matchingRows = blankSkuMatches(
      checked.map((c, i) => {
        const raw = (rows[i] as { product?: unknown }).product;
        const fallback = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        return { rowNumber: c.rowNumber, sku: c.sku, product: c.product ?? fallback };
      })
    );

    // Every product this seller has (form-created ones too), by document id
    // (which still matches after the product was edited), SKU and fingerprint.
    type Existing = { productId: string; sku: string; productNumber?: string };
    const existingById = new Map<string, { found: Existing; skuKey: string; fingerprint: string }>();
    const existingBySku = new Map<string, Existing>();
    const existingByFingerprint = new Map<string, Existing>();
    const toExisting = (productId: string, data: Record<string, unknown>): Existing => ({
      productId,
      sku: typeof data.sku === "string" ? data.sku : "",
      ...(typeof data.productNumber === "string" ? { productNumber: data.productNumber } : {}),
    });
    const existing = await db
      .collection("products")
      .where("vendorId", "==", requester.uid)
      .select("sku", "productNumber", "title", "brand", "model", "leafCategoryId")
      .get();
    for (const doc of existing.docs) {
      const data = doc.data();
      const found = toExisting(doc.id, data);
      const skuKey = normalizeSku(data.sku);
      const fingerprint = productFingerprint(data);
      existingById.set(doc.id, { found, skuKey, fingerprint });
      if (skuKey && !existingBySku.has(skuKey)) existingBySku.set(skuKey, found);
      if (fingerprint && !existingByFingerprint.has(fingerprint)) existingByFingerprint.set(fingerprint, found);
    }

    // SKUs a generated one must not equal: the seller's existing ones and
    // every SKU typed in this upload (its row may be created after a blank one).
    const takenSkus = new Set<string>([...existingBySku.keys(), ...rowsBySku.keys()]);

    const results: BulkRowResult[] = [];
    const vendorName = vendor.businessName || vendor.fullName || "";

    for (const c of checked) {
      if (!c.product || c.errors.length) {
        results.push({ rowNumber: c.rowNumber, sku: c.sku, status: "error", errors: c.errors });
        continue;
      }
      const product = c.product;
      const blankSku = !normalizeSku(c.sku);
      const fingerprint = blankSku ? productFingerprint(product) : "";
      const docId = blankSku
        ? autoSkuProductDocId(requester.uid, fingerprint)
        : bulkProductDocId(requester.uid, c.sku);
      const ref = db.collection("products").doc(docId);
      const duplicateOf = (found: Existing): BulkRowResult => ({
        rowNumber: c.rowNumber,
        status: "duplicate",
        ...found,
        message: duplicateMessage(blankSku),
      });

      // Which product to report: (1) this row's own product (its document id)
      // while it still matches, so a retry names the product it created; (2)
      // any other product that matches now; (3) its own product, since edited.
      const skuKey = normalizeSku(c.sku);
      const own = existingById.get(docId);
      const ownStillMatches = own !== undefined && (blankSku ? own.fingerprint === fingerprint : own.skuKey === skuKey);
      const current = blankSku ? existingByFingerprint.get(fingerprint) : existingBySku.get(skuKey);
      const found = ownStillMatches ? own.found : current ?? own?.found;
      if (found) {
        results.push(duplicateOf(found));
        continue;
      }
      // After the existing-product check: a product already added must be
      // reported as such, not as needing a SKU (which would add it again).
      const sameAs = matchingRows.get(c.rowNumber);
      if (sameAs) {
        results.push({ rowNumber: c.rowNumber, sku: c.sku, status: "error", errors: [blankSkuMatchError(sameAs)] });
        continue;
      }
      if (mode === "check") {
        results.push({ rowNumber: c.rowNumber, sku: c.sku, status: "ready" });
        continue;
      }

      try {
        const outcome = await db.runTransaction(async (tx) => {
          // All reads before any write: the row's own document, then the
          // product counter (mintSequential reads, then writes it).
          const snap = await tx.get(ref);
          if (snap.exists) return { created: false as const, found: toExisting(ref.id, snap.data() || {}) };
          const productNumber = await mintSequential(tx, db, "product");
          const sku = blankSku ? generateBulkSku(product, productNumber, takenSkus) : c.sku;
          // Exactly the server-owned fields app/api/seller/create-product
          // stores (the bulk-upload harness compares the two key sets). The
          // seller's cost price, like there, goes to the seller+admin-only
          // productPrivate/{id} companion — never the public product.
          const { costPrice, ...publicProduct } = product as Record<string, unknown> & typeof product;
          if (costPrice !== undefined) {
            tx.set(db.collection("productPrivate").doc(ref.id), { costPrice, vendorId: requester.uid, updatedAt: Timestamp.now() });
          }
          tx.create(ref, {
            ...publicProduct,
            sku,
            variants: withVariantIds(product.variants),
            discount: deriveDiscountPercent(product.mrp, product.sellingPrice),
            ...NEW_PRODUCT_MODERATION,
            vendorId: requester.uid,
            vendorName,
            sales: 0,
            rating: 0,
            reviewCount: 0,
            views: 0,
            wishlistCount: 0,
            productNumber,
            createdAt: Timestamp.now(),
          });
          return { created: true as const, productNumber, sku };
        });
        if (outcome.created) {
          takenSkus.add(normalizeSku(outcome.sku));
          results.push({ rowNumber: c.rowNumber, sku: outcome.sku, status: "created", productId: ref.id, productNumber: outcome.productNumber });
        } else {
          results.push(duplicateOf(outcome.found));
        }
      } catch (error) {
        console.error("bulk-create-products row failed:", c.rowNumber, error);
        results.push({ rowNumber: c.rowNumber, sku: c.sku, status: "error", errors: ["Could not save this product. Please try again."] });
      }
    }

    return Response.json({ mode: mode as BulkMode, results, summary: summarize(results) });
  } catch (error) {
    console.error("bulk-create-products failed:", error);
    return Response.json({ error: "Could not process the upload. Please try again." }, { status: 500 });
  }
}
