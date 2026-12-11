import { sendOrderStatusEmail } from "@/lib/orderStatusEmail";
import { verifyRequestUser } from "@/lib/serverAuth";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { emitOrderPlacedNotifications } from "@/lib/orderNotifications";
import { computeOrderPricing, type PricedItemInput } from "@/lib/orderPricing";
import { YOMICO_COMMISSION_AMOUNT, YOMICO_COMMISSION_RATE, commissionOrderStamp } from "@/lib/commissionPolicy";
import { sellerChargesStamp } from "@/lib/sellerCharges";
import { ADDRESS_ID_PATTERN, resolveDeliveryAddress, type DeliveryAddressSnapshot } from "@/lib/orders/deliveryAddress";
import { PAY_ON_DELIVERY_UPI } from "@/lib/upiPayment";
import { isProductVisible } from "@/lib/products/visibility";
import { comboPurchaseItemsOf, setSnapshotForOrderLine, setSnapshotKey } from "@/lib/products/setContents";
import {
  ORDER_COMBO_ITEMS_PRIVATE_COLLECTION,
  orderComboItemsLineOf,
  type OrderComboItemsLine,
} from "@/lib/products/comboTax";
import {
  SELLER_NOT_APPROVED_MESSAGE,
  findUnapprovedSellers,
  sellerIdOf,
} from "@/lib/sellerApproval";
import { mintNumbers } from "@/lib/humanIds";
import { applyPointsMovements, pointsLedgerId } from "@/lib/points/pointsLedger";
import { isRewardsEligible } from "@/lib/rewards/eligibility";
import { couponFundingStamp } from "@/lib/coupons/couponRules";
import {
  REWARD_BALANCE_CHANGED_MESSAGE,
  REWARD_FUNDED_BY_YOMICO,
  REWARD_NOT_ELIGIBLE_MESSAGE,
  activeHeldPoints,
  spendablePoints,
} from "@/lib/rewards/redemption";
import {
  hasStockBearingVariants,
  planVariantDecrements,
  sumVariantStock,
  type VariantStockEntry,
} from "@/lib/products/inventory";
import { FieldValue, Timestamp, type Transaction } from "firebase-admin/firestore";

// ---------------------------------------------------------------------------
// Server-authoritative order creation — Pay on Delivery (UPI Only) only.
//
// Replaces the client-side COD path in app/checkout/page.tsx, where the order
// document was assembled in the browser by buildOrderData() and written by
// reserveStock(). Every financial field on that document — items[].price,
// total, discount, rewardValue, shippingCharge, commission, sellerEarning,
// vendorIds, and the earned-points credit — came from browser state. Only
// finalTotal was server-verified.
//
// The request now carries order INTENT only: which products, how many, which
// coupon code, whether to spend points, and where to deliver. Every rupee is
// derived here from Firestore by lib/orderPricing.ts.
//
// Razorpay is deliberately NOT migrated yet: payNow() still builds and writes
// its own order. Firestore rules still permit client order creation, so both
// paths work side by side. Tightening them comes after ONLINE moves too.
// ---------------------------------------------------------------------------

// Same rateLimits collection / window-count shape as create-order and
// cancel-order. That helper is module-local and unexported in each, so it is
// duplicated by convention under its own key namespace. The ceiling is a
// little higher than create-order's 15 because a failed COD submit is
// expected to be retried, and an idempotent retry must not be punished.
const PLACE_ORDER_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const PLACE_ORDER_RATE_LIMIT_MAX = 20;

async function isWithinPlaceOrderRateLimit(uid: string): Promise<boolean> {
  const ref = getAdminDb().collection("rateLimits").doc(`place-order_${uid}`);
  const now = Date.now();

  return getAdminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists
      ? (snap.data() as { windowStart: number; count: number })
      : null;

    if (!data || now - data.windowStart > PLACE_ORDER_RATE_LIMIT_WINDOW_MS) {
      tx.set(ref, { windowStart: now, count: 1 });
      return true;
    }

    if (data.count >= PLACE_ORDER_RATE_LIMIT_MAX) return false;

    tx.update(ref, { count: data.count + 1 });
    return true;
  });
}

// Firestore document ids may not contain '/' and are capped at 1500 bytes.
// The uid prefix scopes the key to its owner, so one customer's key can never
// collide with — or overwrite — another's order.
function orderIdFor(uid: string, idempotencyKey: string): string {
  return `${uid}_${idempotencyKey}`;
}

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

// No "+5 days" deliveryDate is written any more: it was the same invented date
// for every customer and destination. Delivery dates come from the real SLA —
// see lib/deliveryEstimate.ts.

type PlaceOutcome =
  | { kind: "error"; status: number; error: string }
  | { kind: "existing"; orderId: string; paymentAmount: number }
  | { kind: "created"; orderId: string; paymentAmount: number };

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);

    if (!requester) {
      return Response.json({ error: "Please sign in to place an order." }, { status: 401 });
    }

    if (!(await isWithinPlaceOrderRateLimit(requester.uid))) {
      return Response.json(
        { error: "Too many order attempts. Please wait a few minutes and try again." },
        { status: 429 }
      );
    }

    let body: any;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }

    if (typeof body !== "object" || body === null) {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }

    // ---- Order intent only. No price, subtotal, discount, rewardValue,
    // shipping, total, commission, sellerEarning, vendorId, stock, sales or
    // earned-points field is read from the request, here or anywhere below.
    const paymentMethod = body.paymentMethod;

    if (paymentMethod !== PAY_ON_DELIVERY_UPI) {
      return Response.json(
        { error: "This endpoint currently handles Pay on Delivery orders only." },
        { status: 400 }
      );
    }

    const idempotencyKey =
      typeof body.idempotencyKey === "string" ? body.idempotencyKey : "";

    if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
      return Response.json({ error: "A valid idempotencyKey is required." }, { status: 400 });
    }

    const rawItems = Array.isArray(body.items) ? body.items : [];

    if (rawItems.length === 0) {
      return Response.json({ error: "No items provided" }, { status: 400 });
    }

    if (rawItems.length > 100) {
      return Response.json({ error: "Too many items in cart" }, { status: 400 });
    }

    const items: PricedItemInput[] = rawItems.map((i: any) => ({
      id: typeof i?.id === "string" ? i.id : "",
      // Passed through as sent — NOT Number()-coerced — so computeOrderPricing's
      // whole-number check (lib/orderQuantity) sees exactly what the client
      // sent and refuses "2", 1.5, 0.01, 0 and negatives alike.
      qty: i?.qty,
      size: typeof i?.size === "string" ? i.size : undefined,
      color: typeof i?.color === "string" ? i.color : undefined,
      // A lookup key only — computeOrderPricing resolves it against the
      // product document and takes the attributes from there.
      variantId: typeof i?.variantId === "string" ? i.variantId : undefined,
    }));

    // Delivery address. The checkout sends the id of the customer's SAVED
    // address; the server resolves it below (after the idempotent fast path,
    // so a retry is never refused over a later address edit) from the
    // customer's own address book, and derives the name, phone, address and
    // GST delivery state from it — any of those fields in the request are
    // then ignored (lib/orders/deliveryAddress).
    //
    // A request WITHOUT an addressId (a checkout page loaded before this
    // change) keeps the previous behaviour — the typed fields, exactly as
    // validated before — but records no validated delivery state, so the
    // order's GST TCS classification goes to review instead of being guessed.
    const addressIdInput = body.addressId;
    if (addressIdInput !== undefined && addressIdInput !== null &&
        (typeof addressIdInput !== "string" || !ADDRESS_ID_PATTERN.test(addressIdInput))) {
      return Response.json({ error: "Please choose a delivery address." }, { status: 400 });
    }
    const addressId: string | null = typeof addressIdInput === "string" ? addressIdInput : null;

    let customerName = typeof body.customerName === "string" ? body.customerName.trim() : "";
    let phone = typeof body.phone === "string" ? body.phone.trim() : "";
    let address = typeof body.address === "string" ? body.address.trim() : "";

    if (!addressId) {
      if (!customerName || !address) {
        return Response.json({ error: "Fill all checkout fields" }, { status: 400 });
      }

      if (!/^\d{10}$/.test(phone)) {
        return Response.json({ error: "Enter valid 10 digit phone number" }, { status: 400 });
      }
    }

    const rawCode = typeof body.couponCode === "string" ? body.couponCode.trim() : "";
    const couponCode = rawCode && rawCode.length <= 50 ? rawCode.toUpperCase() : null;

    const db = getAdminDb();
    const orderId = orderIdFor(requester.uid, idempotencyKey);
    const orderRef = db.collection("orders").doc(orderId);

    // Fast path: a retry of an already-committed request never re-prices,
    // never re-reserves stock and never re-spends points.
    const existing = await orderRef.get();
    if (existing.exists) {
      const data = existing.data() as { finalTotal?: unknown };
      return Response.json({
        success: true,
        alreadyPlaced: true,
        orderId,
        paymentAmount: Number(data?.finalTotal || 0),
      });
    }

    // A blocked customer can still hold a live session from before they were
    // blocked. Checked before pricing so nothing is computed for them.
    const userSnap = await db.collection("users").doc(requester.uid).get();
    if (userSnap.exists && userSnap.data()?.status === "Blocked") {
      return Response.json(
        { error: "Your account has been blocked. Please contact support." },
        { status: 403 }
      );
    }

    // The saved address, owned by THIS customer, validated on the server.
    let deliveryAddress: DeliveryAddressSnapshot | null = null;
    if (addressId) {
      const resolved = await resolveDeliveryAddress(db, requester, addressId);
      if (!resolved.ok) {
        return Response.json({ error: resolved.error }, { status: resolved.status });
      }
      deliveryAddress = resolved.address;
      customerName = deliveryAddress.fullName;
      phone = deliveryAddress.phone;
      address = deliveryAddress.formatted;
    }

    // Reward points: the request carries only a boolean. Eligibility, the
    // spendable balance and the rupee value applied are all decided by
    // computeOrderPricing from the verified uid's own users/{uid} document —
    // and re-checked below inside the order transaction. YOMICO funds the
    // points (rewardFundedBy), so the seller's payout basis is unchanged.
    const redeemPoints = body.redeemPoints === true;

    // ---- The one trusted pricing pass (products, shipping, coupon, points).
    const priced = await computeOrderPricing(
      items,
      requester.uid,
      couponCode,
      redeemPoints
    );

    if (!priced.ok) {
      return Response.json({ error: priced.error }, { status: priced.status });
    }

    const pricing = priced.pricing;

    // The set snapshot each product's lines were priced with ("" = single
    // product). Every line of one product carries the same snapshot.
    const pricedSetKeyByProduct = new Map<string, string>(
      pricing.items.map((line) => [line.id, setSnapshotKey(line)])
    );

    const normalizedCode = couponCode;
    const couponRef = normalizedCode
      ? db.collection("couponRedemptions").doc(`${requester.uid}_${normalizedCode}`)
      : null;

    // ---- Stock reservation, order creation, coupon claim and the reward
    // balance change, all in ONE transaction. The old COD path already had
    // this property via reserveStock(); the points update was the exception,
    // applied afterwards in a separate client transaction where a failure
    // left an order priced with a discount the customer never paid for.
    const outcome = await db.runTransaction<PlaceOutcome>(async (tx: Transaction) => {
      // ---- ALL READS FIRST (Firestore transaction requirement) ----
      const orderSnap = await tx.get(orderRef);

      // Re-checked inside the transaction: two concurrent submits with the
      // same key must not both proceed to reserve stock.
      if (orderSnap.exists) {
        const data = orderSnap.data() as { finalTotal?: unknown };
        return {
          kind: "existing",
          orderId,
          paymentAmount: Number(data?.finalTotal || 0),
        };
      }

      // Inventory is per PRODUCT, not per order line. lib/cart.ts keys cart
      // lines on id + size + color, so one product in two sizes arrives as
      // two lines sharing an id. Checking and writing per line would test
      // each quantity separately against the same stock (2 x 6 both pass
      // against 10) and issue two updates to one document in a single
      // transaction. Aggregate first; the order document still carries the
      // individual lines untouched.
      const qtyByProduct = new Map<string, number>();
      const nameByProduct = new Map<string, string>();
      for (const line of pricing.items) {
        qtyByProduct.set(line.id, (qtyByProduct.get(line.id) || 0) + line.qty);
        if (!nameByProduct.has(line.id)) nameByProduct.set(line.id, line.name);
      }

      // Per-(product, variant) demand — Strategy 1. A product is decremented
      // per variant (and its product.stock DERIVED from the variant totals)
      // only when it actually has variants AND every ordered line for it
      // carries a variantId. A product with no variants, or any line lacking a
      // variantId (a legacy cart), keeps the product-level path unchanged.
      const variantDemandByProduct = new Map<string, Map<string, number>>();
      const productHasNonVariantLine = new Set<string>();
      for (const line of pricing.items) {
        if (line.variantId) {
          let m = variantDemandByProduct.get(line.id);
          if (!m) { m = new Map(); variantDemandByProduct.set(line.id, m); }
          m.set(line.variantId, (m.get(line.variantId) || 0) + line.qty);
        } else {
          productHasNonVariantLine.add(line.id);
        }
      }

      const productIds = [...qtyByProduct.keys()];
      const productRefs = productIds.map((id) => db.collection("products").doc(id));
      const productSnaps = await Promise.all(productRefs.map((ref) => tx.get(ref)));

      const txUserSnap = await tx.get(db.collection("users").doc(requester.uid));
      const txHoldSnap = pricing.rewardValue > 0
        ? await tx.get(db.collection("pointsHolds").doc(requester.uid))
        : null;

      // Deterministic id, so the claim can be read inside the transaction —
      // transactions cannot run the legacy random-id query. That query
      // already ran during pricing, outside.
      const couponSnap = couponRef ? await tx.get(couponRef) : null;

      // ---- Validation against the state just read ----
      // Products that took the variant-authoritative path keep their computed
      // decrement plan here, so the write loop below applies the exact same
      // plan derived from the exact same snapshot (one read, atomic).
      const variantPlanByProduct = new Map<
        string,
        ReturnType<typeof planVariantDecrements>
      >();
      for (let i = 0; i < productIds.length; i++) {
        const id = productIds[i];
        const snap = productSnaps[i];
        const label = nameByProduct.get(id) || "A product";
        const wanted = qtyByProduct.get(id) || 0;

        if (!snap.exists) {
          return {
            kind: "error",
            status: 409,
            error: `${label} is no longer available.`,
          };
        }

        const product = snap.data() as {
          active?: unknown;
          approvalStatus?: unknown;
          stock?: unknown;
          variants?: VariantStockEntry[];
        };

        // Same publication gate computeOrderPricing applied, re-checked on
        // the transactional snapshot that governs the write.
        if (!isProductVisible(product)) {
          return {
            kind: "error",
            status: 409,
            error: `${label} is currently unavailable.`,
          };
        }

        // Set contents (lib/products/setContents.ts): the order lines were
        // priced from a read made BEFORE this transaction. The snapshot this
        // transactional read yields must be the SAME one those lines carry —
        // a set whose contents changed in between (or became invalid) is
        // refused, never ordered with contents the product no longer has.
        // Compares the set fields only; single products yield "" on both
        // sides and are unaffected.
        const txSetSnapshot = setSnapshotForOrderLine(product);
        if (
          !txSetSnapshot.ok ||
          setSnapshotKey(txSetSnapshot.fields) !== (pricedSetKeyByProduct.get(id) ?? "")
        ) {
          return {
            kind: "error",
            status: 409,
            error: `${label} has changed since you started checking out. Please review your cart and try again.`,
          };
        }

        // Strategy 1 invariant, enforced again on the authoritative snapshot:
        // a product whose stock lives on its variants may only be ordered
        // through the variant path. computeOrderPricing already refused this
        // earlier in the request; repeating it here means the guarantee holds
        // on the transactional read that actually governs the write, and this
        // runs before every product/order mutation below.
        if (
          hasStockBearingVariants(product.variants) &&
          productHasNonVariantLine.has(id)
        ) {
          return {
            kind: "error",
            status: 409,
            error: `Please choose an option (such as size or colour) for ${label} before checking out.`,
          };
        }

        const variantDemand = variantDemandByProduct.get(id);
        const useVariantPath =
          Array.isArray(product.variants) &&
          product.variants.length > 0 &&
          !!variantDemand &&
          !productHasNonVariantLine.has(id);

        if (useVariantPath) {
          // Selected-variant stock is authoritative. Reject if any chosen
          // variant lacks the requested quantity — the check and the decrement
          // below run on the same transactional snapshot, so two concurrent
          // orders for the last unit cannot both pass.
          const plan = planVariantDecrements(product.variants!, variantDemand!);
          if (!plan.allSatisfied) {
            const sf = plan.shortfalls[0];
            return {
              kind: "error",
              status: 409,
              error: `${label} has only ${sf.available} left in the option you chose.`,
            };
          }
          variantPlanByProduct.set(id, plan);
        } else {
          // No variants, or a legacy line without a variantId: unchanged
          // product-level check against the SUM across every line.
          const stock = Number(product.stock ?? 0);
          if (stock < wanted) {
            return {
              kind: "error",
              status: 409,
              error: `${label} has only ${stock} item(s) left in stock.`,
            };
          }
        }
      }

      // Seller approval, re-checked inside the transaction from the sellers of
      // the product snapshots just read (lib/sellerApproval). The pricing pass
      // above already checked once; this read locks the seller records, so a
      // block that lands between the two cannot slip an order through. Runs
      // before every stock/order/coupon/points write below.
      const unapprovedSellers = await findUnapprovedSellers(
        db,
        productSnaps.map((snap) => sellerIdOf(snap.data())),
        tx
      );
      if (unapprovedSellers.length > 0) {
        return { kind: "error", status: 409, error: SELLER_NOT_APPROVED_MESSAGE };
      }

      if (couponSnap?.exists) {
        return {
          kind: "error",
          status: 409,
          error: "This coupon has already been used. Please remove it and try again.",
        };
      }

      // finalTotal was computed assuming pricing.rewardValue is spendable. The
      // live document decides: still Rewards-eligible, and the balance — less
      // any points reserved by an unpaid online payment — still covers it.
      // If not (another tab, a concurrent order), committing anyway would hand
      // out a discount the customer cannot pay for. No money has been captured
      // on a COD order, so refusing is free.
      if (pricing.rewardValue > 0) {
        if (!isRewardsEligible(txUserSnap.exists ? txUserSnap.data() : null)) {
          return { kind: "error", status: 403, error: REWARD_NOT_ELIGIBLE_MESSAGE };
        }
        const spendable = spendablePoints(
          txUserSnap.data()?.rewardPoints,
          activeHeldPoints(txHoldSnap?.exists ? txHoldSnap.data() : null, Date.now())
        );
        if (pricing.rewardValue > spendable) {
          return { kind: "error", status: 409, error: REWARD_BALANCE_CHANGED_MESSAGE };
        }
      }

      // Stage 5A: what each Combo line contains, WITH its opaque item ids,
      // from the same transactional product read whose contents were just
      // proven equal to the line's (setSnapshotKey above). Kept off the public
      // order line; written below, in this transaction, to the admin-only
      // orderComboItemsPrivate/{orderId} for confirm-order. Pure — no read or
      // write here. Single-product orders produce nothing.
      const purchasedByProduct = new Map(productIds.map((pid, i) => [pid, comboPurchaseItemsOf(productSnaps[i].data())]));
      const comboItemLines = pricing.items
        .map((line, i) => orderComboItemsLineOf(i, line.id, purchasedByProduct.get(line.id), line))
        .filter((l): l is OrderComboItemsLine => l !== null);

      // Human-readable numbers, minted after all reads/validation above and
      // BEFORE the first write below. mintNumbers reads its counters (tx.get)
      // and then writes them, so it must run before any product/order write or
      // Firestore rejects the transaction ("all reads before all writes").
      // Display only — orderRef.id stays the document key.
      const [orderNumber, paymentNumber] = await mintNumbers(tx, db, [
        { kind: "daily", daily: "order", at: new Date() },
        { kind: "seq", counter: "payment" },
      ]);

      // ---- WRITES ----
      // Exactly one update per product document. A variant-path product writes
      // the decremented variants[] array AND a product.stock DERIVED from the
      // new variant totals together, so the two ledgers can never drift. A
      // product-level product moves stock/sales in equal and opposite
      // directions as before, conserving stock + sales for the legacy shape.
      for (let i = 0; i < productIds.length; i++) {
        const id = productIds[i];
        const wanted = qtyByProduct.get(id) || 0;
        const plan = variantPlanByProduct.get(id);
        if (plan) {
          tx.update(productRefs[i], {
            variants: plan.newVariants,
            stock: sumVariantStock(plan.newVariants),
            sales: FieldValue.increment(plan.totalTaken),
          });
        } else {
          tx.update(productRefs[i], {
            stock: FieldValue.increment(-wanted),
            sales: FieldValue.increment(wanted),
          });
        }
      }

      // Field-for-field the document buildOrderData() produced, with every
      // monetary value replaced by its server-computed equivalent. Seller
      // orders, analytics, invoices, wallet, payouts and computeVendorShare()
      // all read this exact shape.
      // ONE trusted server instant for this order: its createdAt AND the instant
      // its commission rate is decided from (lib/commissionPolicy) — the moment
      // the server accepts the COD order.
      const acceptedAt = Timestamp.now();
      tx.set(orderRef, {
        orderNumber,
        paymentNumber,
        customerName,
        phone,
        address,
        // Immutable, server-validated delivery address (absent on a legacy
        // request that sent no addressId).
        ...(deliveryAddress ? { deliveryAddress } : {}),
        userEmail: requester.email,
        userId: requester.uid,
        vendorIds: pricing.vendorIds,
        items: pricing.items,
        total: pricing.subtotal,
        status: "Pending",
        paymentMethod,
        paymentStatus: "Pending",
        shippingCharge: pricing.shipping,
        // Delivery-cost snapshot (concepts B/C), additive and distinct from
        // shippingCharge (A). Seller responsibility is derived from these in
        // lib/vendorPayable; they are admin/server-written only (the seller
        // order-update rule's affectedKeysOnly allowlist excludes them).
        deliveryCost: pricing.deliveryCost,
        freeDeliveryApplied: pricing.freeDeliveryApplied,
        finalTotal: pricing.finalTotal,
        commission: pricing.commission,
        sellerEarning: pricing.sellerEarning,
        // Permanently 0% / ₹0 (lib/commissionPolicy.ts), server-stamped.
        commissionRate: YOMICO_COMMISSION_RATE,
        commissionAmount: YOMICO_COMMISSION_AMOUNT,
        // Commission terms for this order (lib/commissionPolicy): the rate is
        // fixed now; the amount is settled only once the sale is successful.
        ...commissionOrderStamp(acceptedAt.toDate(), "cod-order-accepted"),
        // Seller charges policy (fixed ₹49 courier legs, 0.5% GST TCS), stamped once.
        ...sellerChargesStamp(),
        couponCode: normalizedCode || "",
        discount: pricing.couponDiscount,
        rewardValue: pricing.rewardValue,
        // Points are YOMICO's cost, not the seller's (computeVendorShare).
        ...(pricing.rewardValue > 0 ? { rewardFundedBy: REWARD_FUNDED_BY_YOMICO } : {}),
        // The coupon is YOMICO's cost too (H3, lib/coupons/couponRules.ts).
        ...couponFundingStamp(pricing.couponDiscount),
        createdAt: acceptedAt,
        paymentAmount: pricing.finalTotal,

        // Opts this order into deferred reward crediting. Points are NOT
        // granted here; app/api/credit-reward-points moves them once the
        // order is delivered, paid and past its return window. The absence
        // of this field means an order predates the rule and was already
        // credited at creation — see lib/rewardCredit.ts.
        rewardPointsStatus: "pending",
      });

      if (comboItemLines.length > 0) {
        tx.set(db.collection(ORDER_COMBO_ITEMS_PRIVATE_COLLECTION).doc(orderId), {
          orderId,
          capturedAt: Timestamp.now(),
          lines: comboItemLines,
        });
      }

      if (couponRef && normalizedCode) {
        tx.set(couponRef, {
          userId: requester.uid,
          userEmail: requester.email,
          code: normalizedCode,
          orderId,
          createdAt: Timestamp.now(),
        });
      }

      // Redemption only. What the customer SPENDS still leaves the balance
      // here, atomically with the order — they are using those points right
      // now. What the order EARNS is no longer added: an order that has only
      // just been placed has not been delivered, paid for, or survived its
      // return window, so its points are not earned yet.
      // The balance and its "Redeemed" ledger row (redeem_{orderId}) move
      // together (lib/points). No shortfall is possible: the balance was
      // checked against pricing.rewardValue above.
      if (pricing.rewardValue > 0) {
        applyPointsMovements(
          tx,
          db,
          {
            ref: db.collection("users").doc(requester.uid),
            snap: txUserSnap,
            uid: requester.uid,
            email: requester.email,
            write: "merge",
          },
          [
            {
              kind: "checkout_redeem",
              id: pointsLedgerId.redeem(orderId),
              requested: -pricing.rewardValue,
              refs: { orderId },
            },
          ]
        );
      }

      return { kind: "created", orderId, paymentAmount: pricing.finalTotal };
    });

    if (outcome.kind === "error") {
      return Response.json({ error: outcome.error }, { status: outcome.status });
    }

    if (outcome.kind === "existing") {
      return Response.json({
        success: true,
        alreadyPlaced: true,
        orderId: outcome.orderId,
        paymentAmount: outcome.paymentAmount,
      });
    }

    // ---- Best-effort, outside the transaction. None of these may fail an
    // order that has already committed. The reward ledger row is no longer
    // written here: it moved into the transaction above, atomically with the
    // balance (lib/points). No "Earned" row at creation — nothing has been
    // earned yet; app/api/credit-reward-points writes it when it is.

    // Pay-on-delivery notifications, previously written by the browser in
    // app/checkout's applyPostOrderEffects. They moved here because writing
    // them client-side required firestore.rules to let ANY signed-in client
    // create role:"admin" notifications, and the admin feed is the one
    // audience not scoped by userId — so a customer could put arbitrary text
    // in front of an admin.
    //
    // Best-effort, like the reward ledger above: the order has already
    // committed and must not fail over a notification. Values come from the
    // server-priced order, never from the request body.
    try {
      await emitOrderPlacedNotifications(db, {
        customerName,
        customerUid: requester.uid,
        orderTotal: pricing.finalTotal,
      });
    } catch (error) {
      console.error("place-order: notification failed:", error);
    }

    // Order-placed email, after the commit; never fails the order, sent once
    // (lib/orderStatusEmail.ts) even if the browser also asks for it.
    await sendOrderStatusEmail(outcome.orderId, "placed");

    return Response.json({
      success: true,
      orderId: outcome.orderId,
      paymentAmount: outcome.paymentAmount,
    });
  } catch (error) {
    console.error("place-order: unexpected failure:", error);
    return Response.json({ error: "Something went wrong." }, { status: 500 });
  }
}
