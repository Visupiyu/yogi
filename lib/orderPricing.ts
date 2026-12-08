// SERVER-ONLY. Imports lib/firebaseAdmin, which must never be reachable from
// the browser bundle — do not import this file from a "use client" component.
//
// The single trusted pricing computation for an order. Extracted verbatim
// from app/api/create-order/route.ts's computeVerifiedOrderAmount() so the
// Razorpay (ONLINE) path, the Pay on Delivery (UPI Only) path, and the
// server-authoritative order writer still to come all price an order the
// same way instead of drifting apart.
//
// Nothing here reads a monetary value from the caller. The only inputs are
// which products, how many, which coupon code, and whether to spend points;
// every rupee figure is derived from Firestore via the Admin SDK.
//
// Deliberately does NOT import lib/shipping.ts or lib/commission.ts: both
// pull the client Firebase SDK (`@/lib/firebase`), whose reads are subject
// to security rules and are not usable from a trusted server context. The
// Admin-SDK readers below are their server twins. The shipping RULE itself
// is genuinely shared, via the dependency-free lib/shippingRules.ts, so the
// price shown in the cart and at checkout is the price charged here.
import { getAdminDb } from "@/lib/firebaseAdmin";
import { effectiveReturnDays } from "@/lib/returnEligibility";
import {
  COMBO_PRICE_BELOW_MINIMUM_MESSAGE,
  SET_SNAPSHOT_UNAVAILABLE_MESSAGE,
  comboLineBelowMinimum,
  comboPurchaseItemsOf,
  copySetSnapshot,
  setSnapshotForOrderLine,
  type SetComponent,
  type SetOrderSnapshot,
} from "@/lib/products/setContents";
import { orderComboItemsLineOf, type OrderComboItemsLine } from "@/lib/products/comboTax";
import { SET_PURCHASE_UNAVAILABLE_MESSAGE, isSetPurchaseBlocked } from "@/lib/products/setPurchaseGate";
import { isRewardsEligible } from "@/lib/rewards/eligibility";
import {
  REWARD_HOLD_ACTIVE_MESSAGE,
  REWARD_NONE_AVAILABLE_MESSAGE,
  REWARD_NOT_ELIGIBLE_MESSAGE,
  activeHeldPoints,
  redeemableValue,
  spendablePoints,
} from "@/lib/rewards/redemption";
// Dependency-free shipping rule, shared verbatim with the cart and checkout
// UI. Imported from lib/shippingRules (not lib/shipping) because that one
// pulls the client Firebase SDK, which must never reach a server route.
import {
  FREE_SHIPPING_THRESHOLD,
  STANDARD_SHIPPING_CHARGE,
  calculateShippingCharge,
} from "@/lib/shippingRules";
// Seller-borne delivery-cost config (concept B). Dependency-free, same
// sharing pattern as shippingRules — kept SEPARATE from the customer charge
// (standardShippingCharge, concept A) on purpose.
import { DEFAULT_DELIVERY_COST } from "@/lib/deliveryRules";
import { YOMICO_COMMISSION_AMOUNT, YOMICO_COMMISSION_RATE } from "@/lib/commissionPolicy";
import {
  findVariantById,
  variantAttributes,
  effectiveVariantPrice,
} from "@/lib/products/variantSelection";
import {
  hasStockBearingVariants,
  planVariantDecrements,
} from "@/lib/products/inventory";
import { isValidOrderQuantity, INVALID_QUANTITY_MESSAGE } from "@/lib/orderQuantity";
import { isProductVisible } from "@/lib/products/visibility";
import { findUnapprovedSellers, SELLER_NOT_APPROVED_MESSAGE } from "@/lib/sellerApproval";
import { evaluateCoupon, normalizeCouponCode } from "@/lib/coupons/couponRules";
import { loadCouponByCode, hasPriorCouponRedemption } from "@/lib/coupons/couponServer";
import { productBasePrice } from "@/lib/pricing/priceRules";

// size/color are variant intent, not money — the only client-supplied
// fields that survive into the order line, and neither affects pricing.
//
// variantId is the seller's own id for one attribute combination. It is a
// LOOKUP KEY, not data: the attributes written onto the order come from the
// product document, never from the request, so a client cannot invent a
// "Capacity: 5 L" that the seller never listed. Optional, because carts
// already in a customer's localStorage and the mobile app do not send one.
export type PricedItemInput = {
  id: string;
  qty: number;
  size?: string;
  color?: string;
  variantId?: string;
};

// One order line, rebuilt from the product document rather than from
// whatever the browser had cached. Field names and normalisation match
// lib/cart.ts's CartItem and app/product/[id]/page.tsx's
// normalizeProduct(), because order/invoice/email/seller code already reads
// items[].name / .price / .image / .vendorName off exactly this shape.
export type PricedLineItem = {
  id: string;
  name: string;
  price: number;
  mrp: number | null;
  image: string;
  qty: number;
  size: string;
  color: string;
  vendorId: string;
  vendorName: string;
  lineTotal: number;
  /** The return window this line was sold with (product's seller-set value or
   *  the platform default), snapshotted so a later product edit can't change it. */
  returnDays: number;

  // Present only when the line resolved to a real variant. `attributes`
  // carries every dimension — Capacity, RAM, Storage, Processor, Material,
  // Pack Size — which size/color alone could never express.
  variantId?: string;
  attributes?: Record<string, string>;

  // Present only when the line's product is a SET (lib/products/setContents.ts
  // setSnapshotForOrderLine): what the set contained when it was bought,
  // re-validated and copied from the server-read product. Single-product
  // lines carry neither field.
  listingType?: "set";
  setContents?: SetComponent[];
};

export type OrderPricing = {
  items: PricedLineItem[];
  vendorIds: string[];
  subtotal: number;
  shipping: number;
  // Delivery-cost snapshot (concepts B/C), additive and independent of
  // `shipping` (the customer charge, A). `deliveryCost` is the actual/base
  // delivery-company cost captured at order time so a later config change never
  // rewrites history; `freeDeliveryApplied` records whether the order shipped
  // free (the condition under which the seller — not the customer — bears
  // deliveryCost). Seller responsibility itself is derived in lib/vendorPayable.
  deliveryCost: number;
  freeDeliveryApplied: boolean;
  couponDiscount: number;
  rewardValue: number;
  /** couponDiscount + rewardValue, clamped to subtotal + shipping. */
  discountAmount: number;
  finalTotal: number;
  commissionRate: number;
  commission: number;
  sellerEarning: number;
  earnedPoints: number;
};

export type PricingResult =
  | {
      ok: true;
      pricing: OrderPricing;
      // Stage 5A, admin-only: each Combo line's items WITH their opaque item
      // ids, from the same product read as pricing.items (lineIndex = index in
      // pricing.items). Deliberately OUTSIDE pricing, so it is never copied
      // onto an order line; empty for a single-product cart.
      comboItems: OrderComboItemsLine[];
    }
  | { ok: false; error: string; status: number };

// Was 999/99 here while the client used 499/49 — a divergence that only
// stayed invisible because settings/global happens to define both fields.
// Both sides now share one definition, matching the configured production
// values, so the fallback path can no longer charge a different price than
// the configured one.
const FALLBACK_FREE_SHIPPING_THRESHOLD = FREE_SHIPPING_THRESHOLD;
const FALLBACK_STANDARD_SHIPPING_CHARGE = STANDARD_SHIPPING_CHARGE;

type GlobalSettings = {
  freeShippingThreshold: number;
  standardShippingCharge: number;
  deliveryCost: number;
  commissionRate: number;
};

/**
 * The commission rate a NEW order is stamped with: always 0. YOMICO charges
 * sellers no commission (lib/commissionPolicy.ts) — settings/global's legacy
 * commissionEnabled/commissionRate fields are deliberately IGNORED, so no
 * admin setting can create a seller commission. The parameter is kept only so
 * existing callers (the mobile order writers) compile unchanged.
 */
export function resolveCommissionRate(
  _data?: Record<string, unknown> | null
): number {
  void _data;
  return YOMICO_COMMISSION_RATE;
}

// settings/global carries both the shipping thresholds and the commission
// configuration, so it is read once per pricing call rather than once per
// concern. Every field fails toward the safe default independently: a
// malformed shipping value falls back to the constants above, and anything
// short of an explicitly enabled, well-formed rate yields 0% commission —
// the same direction lib/commission.ts's getEffectiveCommissionRate() fails
// in, matching YOMICO's zero-commission launch policy.
async function readGlobalSettings(): Promise<GlobalSettings> {
  try {
    const snap = await getAdminDb().collection("settings").doc("global").get();
    const data = snap.exists ? (snap.data() as Record<string, unknown>) : null;

    const commissionRate = resolveCommissionRate(data);

    return {
      freeShippingThreshold:
        typeof data?.freeShippingThreshold === "number"
          ? data.freeShippingThreshold
          : FALLBACK_FREE_SHIPPING_THRESHOLD,
      standardShippingCharge:
        typeof data?.standardShippingCharge === "number"
          ? data.standardShippingCharge
          : FALLBACK_STANDARD_SHIPPING_CHARGE,
      deliveryCost:
        typeof data?.deliveryCost === "number"
          ? data.deliveryCost
          : DEFAULT_DELIVERY_COST,
      commissionRate,
    };
  } catch (error) {
    console.error(
      "orderPricing: settings/global read failed, using defaults (0% commission):",
      error
    );
    return {
      freeShippingThreshold: FALLBACK_FREE_SHIPPING_THRESHOLD,
      standardShippingCharge: FALLBACK_STANDARD_SHIPPING_CHARGE,
      deliveryCost: DEFAULT_DELIVERY_COST,
      commissionRate: 0,
    };
  }
}

/** Admin-SDK twin of lib/shipping.ts's getShippingSettings(). */
export async function getAdminShippingSettings(): Promise<{
  freeShippingThreshold: number;
  standardShippingCharge: number;
}> {
  const { freeShippingThreshold, standardShippingCharge } =
    await readGlobalSettings();
  return { freeShippingThreshold, standardShippingCharge };
}

/** Admin-SDK twin of lib/commission.ts's getEffectiveCommissionRate(). */
export async function getAdminCommissionRate(): Promise<number> {
  return (await readGlobalSettings()).commissionRate;
}

export async function computeOrderPricing(
  items: PricedItemInput[],
  uid: string,
  couponCode: string | null,
  redeemPoints: boolean
): Promise<PricingResult> {
  const db = getAdminDb();

  let subtotal = 0;
  const pricedItems: PricedLineItem[] = [];

  // ---- Pass 1: validate the request and aggregate quantity per PRODUCT ----
  //
  // Stock is held per product, but lib/cart.ts keys cart lines on
  // id + size + color, so one product ordered in two sizes arrives as two
  // lines sharing an id. Checking each line's qty against the product's stock
  // independently let 3 + 3 of a product with 4 in stock pass, because
  // neither line alone exceeded it.
  //
  // Aggregating first is the same approach app/api/place-order and
  // lib/onlineOrder.ts already take for the authoritative check; this brings
  // the advisory pre-flight into line with them so the customer is not told
  // an order is fine that the authoritative check will refuse.
  const qtyByProduct = new Map<string, number>();
  // Per-(product, variant) demand for the advisory variant-stock check below —
  // mirrors the authoritative order-path rule (Strategy 1). Advisory only: the
  // real check + decrement happen in the order transaction; this just keeps the
  // customer from being told an order is fine that the transaction will refuse.
  const variantDemandByProduct = new Map<string, Map<string, number>>();
  const productHasNonVariantLine = new Set<string>();

  for (const item of items) {
    if (!item.id) {
      return { ok: false, error: "Invalid item in cart", status: 400 };
    }

    // Whole units only (lib/orderQuantity) — 0, negatives, NaN, Infinity and
    // fractions are refused, never rounded. This is the one check BOTH web
    // entry points (place-order COD, create-order ONLINE) pass through.
    if (!isValidOrderQuantity(item.qty)) {
      return { ok: false, error: INVALID_QUANTITY_MESSAGE, status: 400 };
    }

    qtyByProduct.set(
      item.id,
      (qtyByProduct.get(item.id) || 0) + Number(item.qty)
    );

    if (item.variantId) {
      let m = variantDemandByProduct.get(item.id);
      if (!m) { m = new Map(); variantDemandByProduct.set(item.id, m); }
      m.set(item.variantId, (m.get(item.variantId) || 0) + Number(item.qty));
    } else {
      productHasNonVariantLine.add(item.id);
    }
  }

  // ---- Pass 2: one read per product, checked against the aggregate ----
  //
  // Also removes a duplicate read: the previous loop fetched the same product
  // document once per cart line.
  const productById = new Map<string, any>();
  // The set snapshot of each product, from this same server read.
  const setFieldsById = new Map<string, SetOrderSnapshot | Record<string, never>>();

  for (const [productId, totalQty] of qtyByProduct) {
    const snap = await db.collection("products").doc(productId).get();

    if (!snap.exists) {
      return {
        ok: false,
        error: "One or more products are no longer available",
        status: 400,
      };
    }

    const product: any = snap.data();

    // Set purchase gate (lib/products/setPurchaseGate.ts, OFF by default): a
    // set is not orderable while it is OFF. Checked BEFORE the publication
    // gate — which also hides sets then — so the refusal is an explicit 409,
    // before any stock, order, intent, points-hold or Razorpay write.
    if (isSetPurchaseBlocked(product)) {
      return { ok: false, error: SET_PURCHASE_UNAVAILABLE_MESSAGE, status: 409 };
    }

    // Publication gate (lib/products/visibility.ts): not orderable while
    // pending review, rejected or blocked.
    if (!isProductVisible(product)) {
      return {
        ok: false,
        error: "One or more products are currently unavailable",
        status: 400,
      };
    }

    // Set contents (lib/products/setContents.ts): a product marked "set"
    // whose stored contents are missing or invalid is not orderable — refused
    // here, in the pricing pass both web entry points share, so before any
    // stock, order, intent, points-hold or Razorpay write. Single products
    // yield no fields and are unaffected.
    const setSnapshot = setSnapshotForOrderLine(product);
    if (!setSnapshot.ok) {
      return { ok: false, error: SET_SNAPSHOT_UNAVAILABLE_MESSAGE, status: 409 };
    }
    setFieldsById.set(productId, setSnapshot.fields);

    // ---- Strategy 1 invariant: variant products are variant-ordered ONLY ----
    //
    // If the product's stock lives on its variants, every line for it must name
    // a variantId. Previously a line without one silently fell through to the
    // product-level branch below, which decrements product.stock and leaves the
    // variants untouched — and because the variant path SETS product.stock to
    // the variant sum, the next variant purchase overwrote (restored) that
    // decrement, so units could be sold twice.
    //
    // Refused here, in the one pricing pass BOTH pre-payment web entry points
    // share (app/api/place-order for COD and app/api/create-order for Razorpay),
    // so it is rejected before any stock mutation or order write, and before a
    // card is ever charged. finalizeOnlineOrder deliberately does NOT re-price
    // (it uses the stored intent snapshot), so this can never strand a captured
    // payment.
    if (
      hasStockBearingVariants(product.variants) &&
      productHasNonVariantLine.has(productId)
    ) {
      return {
        ok: false,
        error:
          "Please choose an option (such as size or colour) for every item in your cart before checking out.",
        status: 409,
      };
    }

    const variantDemand = variantDemandByProduct.get(productId);
    const useVariantPath =
      Array.isArray(product.variants) &&
      product.variants.length > 0 &&
      !!variantDemand &&
      !productHasNonVariantLine.has(productId);

    if (useVariantPath) {
      // Selected-variant stock is authoritative — check each chosen variant,
      // not just the product aggregate, so a 0-stock variant on an otherwise
      // in-stock product is caught here too.
      const plan = planVariantDecrements(product.variants, variantDemand!);
      if (!plan.allSatisfied) {
        return {
          ok: false,
          error: `${product.title || "A product"} is out of stock in the option you chose`,
          status: 409,
        };
      }
    } else if ((product.stock ?? 0) < totalQty) {
      // totalQty, not the individual line's qty — the whole point of the fix.
      return {
        ok: false,
        error: `${product.title || "A product"} has insufficient stock`,
        status: 400,
      };
    }

    productById.set(productId, product);
  }

  // ---- Pass 3: price each CART LINE, preserving size/color ----
  //
  // Still one priced line per cart line, in the order received. Aggregation
  // above governs the stock check only; it must not collapse two variants of
  // the same product into a single order line.
  for (const item of items) {
    const product: any = productById.get(item.id);
    const qty = Number(item.qty);

    // Re-resolve the variant against the seller's own product document. A
    // variantId that does not exist on the product is refused rather than
    // silently dropped: it means the cart is stale (the seller deleted or
    // edited that variant) or the request was tampered with, and shipping
    // "whichever variant" is exactly the ambiguity this must prevent.
    const resolvedVariant = item.variantId
      ? findVariantById(
          Array.isArray(product.variants) ? product.variants : [],
          item.variantId
        )
      : null;

    if (item.variantId && !resolvedVariant) {
      return {
        ok: false,
        error:
          "One of the items in your cart is no longer available in the option you chose. Please remove it and select again.",
        status: 409,
      };
    }

    // Effective unit price — the single authoritative rule, applied here on
    // the SERVER from the seller's own Firestore product document, never from
    // anything the client sent:
    //   - a resolved variant with a numeric price > 0  -> that variant's price
    //   - otherwise (no variant, or variant price 0/absent) -> the base price
    // The `> 0` fallback is deliberate: the Color+Size seller flow stores
    // variant.price = 0 and relies on the main sellingPrice, so a zero must
    // never charge zero. resolvedVariant is already validated above (a stale/
    // unknown variantId was refused), so this only ever reads a real variant.
    // Base price by the shared rule (lib/pricing/priceRules.ts): sellingPrice,
    // else the legacy price field — the same rule both mobile routes use.
    const basePrice = productBasePrice(product);
    // Single shared rule (lib/products/variantSelection.ts#effectiveVariantPrice):
    // the resolved variant's own price when > 0, else the base price.
    // Behavior is unchanged — this replaces the identical inline computation so
    // the web and the mobile order routes cannot drift.
    const price = effectiveVariantPrice(basePrice, resolvedVariant);

    subtotal += price * qty;

    pricedItems.push({
      id: item.id,
      // Same precedence normalizeProduct() uses, so a line written here is
      // indistinguishable from one the cart produced.
      name: product.title || product.name || "",
      price,
      mrp: typeof product.mrp === "number" ? product.mrp : null,
      image:
        product.thumbnail ||
        product.image ||
        (Array.isArray(product.images) ? product.images[0] : "") ||
        "",
      qty,
      size: typeof item.size === "string" ? item.size : "",
      color: typeof item.color === "string" ? item.color : "",
      vendorId: typeof product.vendorId === "string" ? product.vendorId : "",
      vendorName: typeof product.vendorName === "string" ? product.vendorName : "",
      lineTotal: price * qty,
      // From the server-read product, never the client (lib/returnEligibility).
      returnDays: effectiveReturnDays(product),
      ...(resolvedVariant
        ? {
            variantId: resolvedVariant.id,
            attributes: variantAttributes(resolvedVariant),
          }
        : {}),
      // Set snapshot — nothing at all for a single product. A fresh copy per
      // line, so two lines of one set never share an array.
      ...copySetSnapshot(setFieldsById.get(item.id)),
    });
  }

  // Rs 499 order-time minimum on COMBO lines only (lib/products/setContents.ts
  // comboLineBelowMinimum), on the server-computed unit price — before any
  // stock, order, intent, points-hold or Razorpay write. Single lines are not
  // checked here, so legacy single listings order exactly as before.
  if (pricedItems.some(comboLineBelowMinimum)) {
    return { ok: false, error: COMBO_PRICE_BELOW_MINIMUM_MESSAGE, status: 409 };
  }

  // Every seller in the cart must be Approved right now (lib/sellerApproval).
  // Checked from the live product vendorId — a line with none is refused too.
  // Runs before the coupon/points evaluation and before any caller reserves
  // points or creates a Razorpay order, so a refusal here mutates nothing.
  if ((await findUnapprovedSellers(db, pricedItems.map((i) => i.vendorId))).length > 0) {
    return { ok: false, error: SELLER_NOT_APPROVED_MESSAGE, status: 409 };
  }

  const settings = await readGlobalSettings();

  const shipping = calculateShippingCharge(subtotal, settings);

  // Delivery-cost snapshot. `freeDeliveryApplied` is the exact condition under
  // which the SELLER (not the customer) bears the forward delivery cost, and is
  // recorded so historical seller payables never shift when ₹499/₹49 change.
  // `deliveryCost` is the base cost (B) snapshotted from config at order time.
  const freeDeliveryApplied = subtotal >= settings.freeShippingThreshold;
  const deliveryCost = settings.deliveryCost;

  // ---- Coupon: the one shared evaluator (lib/coupons/couponRules.ts) ----
  // The same rules the mobile routes and the web checkout preview apply: the
  // admin coupon format { code, discount (percent), active: true }, applied
  // to the pre-shipping subtotal. A code this customer already redeemed is
  // rejected here; the order transaction then claims
  // couponRedemptions/{uid}_{CODE} atomically. Rejecting rather than silently
  // dropping the discount matters — dropping it would charge more than the
  // page displayed.
  let couponDiscount = 0;

  if (couponCode) {
    const code = normalizeCouponCode(couponCode);
    const couponDoc = code ? await loadCouponByCode(db, code) : null;
    const evaluated = evaluateCoupon(couponDoc, subtotal);

    if (!evaluated.ok) {
      return { ok: false, error: evaluated.message, status: 400 };
    }

    if (await hasPriorCouponRedemption(db, uid, code!)) {
      return {
        ok: false,
        error: "You've already used this coupon.",
        status: 400,
      };
    }

    couponDiscount = evaluated.discountAmount;
  }

  // ---- Reward points: the authenticated user's real stored balance ----
  // The caller passes only a boolean — never a balance or an amount. The
  // customer must be Rewards-eligible (a completed qualifying purchase; a
  // referral-only balance is not enough), and what is applied is capped by
  // lib/rewards/redemption: the spendable balance (stored balance less any
  // points held by an unpaid online intent), the post-coupon merchandise
  // value (points never pay for shipping) and "leave at least ₹1 payable".
  // The order transaction re-checks all of it against the live balance.
  let rewardValue = 0;

  if (redeemPoints) {
    const [userSnap, holdSnap] = await Promise.all([
      db.collection("users").doc(uid).get(),
      db.collection("pointsHolds").doc(uid).get(),
    ]);
    const eligible = isRewardsEligible(userSnap.exists ? userSnap.data() : null);

    if (!eligible) {
      return { ok: false, error: REWARD_NOT_ELIGIBLE_MESSAGE, status: 403 };
    }

    const held = activeHeldPoints(holdSnap.exists ? holdSnap.data() : null, Date.now());
    const spendable = spendablePoints(userSnap.data()?.rewardPoints, held);

    rewardValue = redeemableValue({ eligible, spendable, subtotal, couponDiscount, shipping });

    if (rewardValue <= 0) {
      return {
        ok: false,
        error: held > 0 ? REWARD_HOLD_ACTIVE_MESSAGE : REWARD_NONE_AVAILABLE_MESSAGE,
        status: 409,
      };
    }
  }

  const rawTotal = subtotal + shipping;

  // Both components are server-derived, so the clamp is a floor guard
  // against rounding rather than the only thing standing between the
  // customer and an arbitrary price.
  const discountAmount = Math.min(couponDiscount + rewardValue, rawTotal);

  const finalTotal = Math.max(1, Math.round(rawTotal - discountAmount));

  // buildOrderData()'s formulas, unchanged: commission rounds against the
  // final charged amount and the seller keeps the remainder.
  // Commission is permanently ₹0 (lib/commissionPolicy.ts). sellerEarning is
  // the legacy whole-order display field and is therefore finalTotal.
  const commission = YOMICO_COMMISSION_AMOUNT;
  // Points are funded by YOMICO (REWARD_FUNDED_BY_YOMICO), so the whole-order
  // figure adds the points value back: the seller is paid as if the customer
  // had paid it all in cash. The coupon is YOMICO-funded too (H3: every order
  // with a coupon is stamped couponFundedBy "yomico" by its writer), so it is
  // added back the same way. Display figure only — payouts read
  // computeVendorShare.
  const sellerEarning = finalTotal + rewardValue + couponDiscount - commission;

  // applyPostOrderEffects()'s formula, unchanged.
  const earnedPoints = Math.floor(finalTotal / 100);

  // Mirrors vendorIdsForOrder(), but from live products rather than cart
  // data — this array is what the orders read rule and every seller query
  // key off, so it must never be client-declared.
  const vendorIds = [...new Set(pricedItems.map((i) => i.vendorId).filter(Boolean))];

  const comboItems = pricedItems
    .map((line, i) => orderComboItemsLineOf(i, line.id, comboPurchaseItemsOf(productById.get(line.id)), line))
    .filter((l): l is OrderComboItemsLine => l !== null);

  return {
    ok: true,
    comboItems,
    pricing: {
      items: pricedItems,
      vendorIds,
      subtotal,
      shipping,
      deliveryCost,
      freeDeliveryApplied,
      couponDiscount,
      rewardValue,
      discountAmount,
      finalTotal,
      commissionRate: settings.commissionRate,
      commission,
      sellerEarning,
      earnedPoints,
    },
  };
}
