import { verifyRequestUser } from "@/lib/serverAuth";
import { sellerEmailNotVerified } from "@/lib/sellerEmailVerification";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { Timestamp } from "firebase-admin/firestore";
import { mintSequential } from "@/lib/humanIds";
import { canSellerList, sellerListingBlockReason, type ListingProfileLike } from "@/lib/sellerTax";
import { readSellerApproval } from "@/lib/sellerApproval";
import {
  deriveDiscountPercent,
  validateSellerProductMoney,
  validateSellerProductPricing,
} from "@/lib/products/sellerProductValidation";
import { NEW_PRODUCT_MODERATION } from "@/lib/products/visibility";
import { unknownSellerProductFields } from "@/lib/products/sellerProductFields";
import { validateListingForCreate } from "@/lib/products/setContents";
import { setProductsEnabled } from "@/lib/products/setProductsFlag";
import { PRODUCT_TAX_PRIVATE_COLLECTION, comboHsnInputError, planComboTax } from "@/lib/products/comboTax";

// ---------------------------------------------------------------------------
// Server-authoritative product creation.
//
// Product creation moved here from the browser (app/seller/components/
// ProductForm.tsx used to addDoc directly) so the human-readable productNumber
// (PCT000001) is minted SERVER-SIDE from an atomic counter, in the same
// transaction that writes the product. firestore.rules now denies client
// `create` on products, so this route is the only creation path.
//
// Identity is taken from the verified token — vendorId is set here, and the
// storefront vendorName comes from the seller's own vendor record — and the
// body may carry ONLY the seller product fields (lib/products/
// sellerProductFields.ts): anything else is refused, not trimmed. The
// product's descriptive fields are persisted as the form built them (the same
// values the client wrote before this route existed); this change adds the
// server-minted number and server-owned identity, it does not re-open product
// validation.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

// One vendors record's GST listing profile, in the shape canSellerList reads.
function listingProfileOf(record: unknown): ListingProfileLike {
  const v = (record ?? {}) as {
    taxProfile?: { gstStatus?: unknown; gstin?: unknown };
    taxVerificationStatus?: unknown;
  };
  return {
    gstStatus: v.taxProfile?.gstStatus,
    gstin: v.taxProfile?.gstin,
    taxVerificationStatus: v.taxVerificationStatus,
  };
}

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) {
      return Response.json({ error: "Please sign in." }, { status: 401 });
    }
    // Seller routes require a server-verified email (lib/sellerEmailVerification.ts).
    const unverified = sellerEmailNotVerified(requester);
    if (unverified) return unverified;

    if (
      !(await isWithinRateLimit(
        "create-product",
        requester.uid,
        RATE_LIMIT_MAX,
        RATE_LIMIT_WINDOW_MS
      ))
    ) {
      return Response.json(
        { error: "Too many requests. Please try again shortly." },
        { status: 429 }
      );
    }

    let body: { product?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }

    if (!body.product || typeof body.product !== "object" || Array.isArray(body.product)) {
      return Response.json({ error: "Missing product data." }, { status: 400 });
    }

    // STRICT allow-list. Identity (vendorId, vendorName), the product number,
    // moderation and lifecycle flags, and the server-owned counters (sales,
    // rating, reviewCount, views, wishlistCount) and timestamps are never
    // accepted from the browser: a request carrying any key outside
    // lib/products/sellerProductFields.ts is refused, so a forged field can
    // never be stored.
    const productFields = body.product as Record<string, unknown>;
    const unknownFields = unknownSellerProductFields(productFields);
    if (unknownFields.length > 0) {
      return Response.json(
        {
          error: `These product fields can't be set: ${unknownFields.join(", ")}`,
          fields: unknownFields,
        },
        { status: 400 }
      );
    }

    // Listing type and set contents (lib/products/setContents.ts). Absent or
    // "single" is the existing single-product flow unchanged: neither field is
    // stored for it, and a single product may not carry setContents. A set
    // needs valid contents AND the server-side feature switch, which is OFF
    // by default (lib/products/setProductsFlag.ts). Every check below — price
    // policy, seller approval, GST listing — runs on a set exactly as on a
    // single product.
    const listing = validateListingForCreate(productFields);
    if (!listing.ok) {
      return Response.json(
        {
          error: listing.error,
          ...(listing.errors ? { errors: listing.errors } : {}),
          ...(listing.code ? { code: listing.code } : {}),
        },
        { status: listing.status }
      );
    }
    if (listing.listingType === "set" && !setProductsEnabled()) {
      return Response.json(
        { error: "Set products can't be listed yet.", code: "SET_PRODUCTS_DISABLED" },
        { status: 403 }
      );
    }
    // What is stored: the seller's fields with listingType / setContents
    // replaced by the validated, normalised values (none for a single product).
    const baseFields: Record<string, unknown> = { ...productFields };
    delete baseFields.listingType;
    delete baseFields.setContents;
    const listingFields: Record<string, unknown> =
      listing.listingType === "set" ? { listingType: "set", setContents: listing.setContents } : {};

    // Stage 5A — a Combo's seller-declared tax information is PRIVATE
    // (lib/products/comboTax.ts): its own hsn / gstRate and every item's
    // declaration go to productTaxPrivate/{id}, written in the SAME
    // transaction as the product, and never onto the public product. A single
    // product keeps hsn / gstRate on the product exactly as before.
    // gstPercent (a legacy mobile field the order lines copy) is not accepted
    // for a Combo, so no tax rate can reach its public document that way.
    const comboTaxInput: { hsn?: unknown; gstRate?: unknown } = {};
    if (listing.listingType === "set") {
      if (productFields.gstPercent !== undefined) {
        return Response.json(
          { error: "A Combo's GST rate is set with gstRate only.", code: "COMBO_TAX_FIELD_NOT_ALLOWED" },
          { status: 400 }
        );
      }
      // The Combo's own HSN is required at listing and uses the shared 4 / 6 /
      // 8 digit rule (lib/products/comboTax.ts comboHsnInputError). An absent,
      // empty or malformed value is refused — never stored as "".
      const comboHsnError = comboHsnInputError(productFields.hsn, null);
      if (comboHsnError) {
        return Response.json({ error: comboHsnError, code: "COMBO_HSN_INVALID" }, { status: 400 });
      }
      comboTaxInput.hsn = productFields.hsn;
      comboTaxInput.gstRate = productFields.gstRate;
      delete baseFields.hsn;
      delete baseFields.gstRate;
    }

    // PR #20: the seller's cost price is private — products are readable by
    // anyone, so it goes to the productPrivate/{id} companion (the seller +
    // admins only; lib/publicData/publicFieldPolicy.ts), written in the same
    // transaction, and never onto the public product. Validated below like
    // before (validateSellerProductMoney reads productFields).
    const costPrice = baseFields.costPrice;
    delete baseFields.costPrice;

    // Price / stock / GST fields are validated here, server-side — this route
    // writes with the Admin SDK, so firestore.rules' product checks never run
    // on it. Invalid values are refused, never coerced (a negative or zero
    // price, a fractional stock, a non-slab GST rate, a malformed variant).
    const moneyCheck = validateSellerProductMoney(productFields);
    if (!moneyCheck.ok) {
      return Response.json(
        { error: moneyCheck.errors.join("\n"), errors: moneyCheck.errors },
        { status: 400 }
      );
    }
    // MRP / selling-price policy (F-10): MRP mandatory, every price within
    // [₹499, MRP]. Always on create.
    const pricingCheck = validateSellerProductPricing(productFields, { checkLegacyPrice: true });
    if (!pricingCheck.ok) {
      return Response.json(
        { error: pricingCheck.errors.join("\n"), errors: pricingCheck.errors },
        { status: 400 }
      );
    }
    // The discount figure is the server's, derived from MRP and sellingPrice;
    // whatever the browser sent is never stored.
    const discount = deriveDiscountPercent(productFields.mrp, productFields.sellingPrice);

    const db = getAdminDb();

    const ref = db.collection("products").doc();

    type CreateOutcome =
      | { kind: "error"; status: number; body: Record<string, unknown> }
      | { kind: "created"; productNumber: string };

    const outcome = await db.runTransaction<CreateOutcome>(async (tx) => {
      // Seller-account status is enforced HERE, server-side — the seller
      // dashboard's own status gate (app/seller/layout.js) is client-only and a
      // valid token can reach this route directly. The canonical check
      // (lib/sellerApproval readSellerApproval — the same rule every order path
      // applies) judges EVERY vendors record for this uid, the legacy
      // vendors/{uid} document and the vendors_public mirror, and fails closed:
      // a Pending, Rejected, Blocked or status-less record, a mirror that
      // disagrees, or more records than can be checked all refuse, even if a
      // record still carries a previously admin-VERIFIED GST profile. Read
      // inside this transaction, so a block committed concurrently either lands
      // first (refused) or makes this transaction retry.
      const seller = await readSellerApproval(db, requester.uid, tx);
      if (seller.reason === "missing-uid" || seller.reason === "no-record") {
        return { kind: "error", status: 403, body: { error: "No seller account found for this login." } };
      }
      if (!seller.approved) {
        return {
          kind: "error",
          status: 403,
          body: { error: "Your seller account is not approved for listing products." },
        };
      }

      // GST listing eligibility — MANDATORY server-side gate (strict policy),
      // on top of the status check. Every record must be eligible to list, so
      // a duplicate record can never lend its verified GST profile to another.
      // Read from the vendor docs; the client cannot influence this.
      for (const record of seller.records) {
        const listingProfile = listingProfileOf(record);
        if (!canSellerList(listingProfile)) {
          return {
            kind: "error",
            status: 403,
            body: {
              error:
                sellerListingBlockReason(listingProfile) ||
                "Your GST profile does not allow listing yet.",
              code: "GST_LISTING_BLOCKED",
            },
          };
        }
      }

      // The storefront name comes from the first record, exactly as before
      // (all records are Approved and eligible by now).
      const vendor = seller.records[0] as { businessName?: unknown; fullName?: unknown };
      const vendorName =
        (typeof vendor.businessName === "string" && vendor.businessName) ||
        (typeof vendor.fullName === "string" && vendor.fullName) ||
        "";

      const number = await mintSequential(tx, db, "product");
      if (costPrice !== undefined) {
        tx.set(db.collection("productPrivate").doc(ref.id), { costPrice, vendorId: requester.uid, updatedAt: Timestamp.now() });
      }
      tx.set(ref, {
        ...baseFields,
        ...listingFields,
        discount,
        // Every new product starts pending admin review and hidden:
        // approvalStatus "pending", approved/active/featured false. Only
        // app/api/admin/products/[id]/moderation can publish it. This also
        // means deleting and re-creating a blocked product never makes it
        // live again.
        ...NEW_PRODUCT_MODERATION,
        vendorId: requester.uid, // server-authoritative identity
        // Shown on the storefront and copied onto order lines: always the
        // seller's own business name from their vendor record, never the body.
        vendorName,
        // Server-owned counters start at zero.
        sales: 0,
        rating: 0,
        reviewCount: 0,
        views: 0,
        wishlistCount: 0,
        productNumber: number,
        createdAt: Timestamp.now(),
      });
      // Stage 5A: the Combo's private tax record, atomically with the
      // product (one transaction: both documents or neither). vendorId is the
      // verified token's uid, never the body.
      if (listing.listingType === "set") {
        const plan = planComboTax({
          vendorId: requester.uid,
          existing: null,
          legacy: null,
          comboInput: comboTaxInput,
          items: listing.itemTax ?? [],
          now: Timestamp.now(),
          create: true,
        });
        tx.set(db.collection(PRODUCT_TAX_PRIVATE_COLLECTION).doc(ref.id), plan.doc);
      }
      return { kind: "created", productNumber: number };
    });

    if (outcome.kind === "error") {
      return Response.json(outcome.body, { status: outcome.status });
    }

    return Response.json({
      success: true,
      productId: ref.id,
      productNumber: outcome.productNumber,
    });
  } catch (error) {
    console.error("create-product failed:", error);
    return Response.json(
      { error: "Could not create the product. Please try again." },
      { status: 500 }
    );
  }
}
