import { sendOrderStatusEmail } from "@/lib/orderStatusEmail";
import { verifyRequestUser, type VerifiedUser } from "@/lib/serverAuth";
import { EMAIL_NOT_VERIFIED_CODE, isSellerEmailVerified, SELLER_EMAIL_NOT_VERIFIED_MESSAGE } from "@/lib/sellerEmailVerification";
import { shouldReverseEarnedPoints } from "@/lib/rewardCredit";
import {
  flooredSalesDecrement,
  inventoryDeductionEvidence,
  type InventoryDeductionEvidence,
} from "@/lib/orderInventory";
import { vendorsOnOrder } from "@/lib/sellerOrderRecord";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { applyPointsMovements, pointsLedgerId } from "@/lib/points/pointsLedger";
import {
  FieldValue,
  Timestamp,
  type Transaction,
} from "firebase-admin/firestore";
import {
  applyVariantRestores,
  sumVariantStock,
  type VariantStockEntry,
} from "@/lib/products/inventory";
import { emitDeliveryNotification } from "@/lib/deliveryEngine/notifications";

// ---------------------------------------------------------------------------
// Single server-authoritative cancellation path.
//
// Replaces three separate client-side implementations that had drifted apart:
//   app/orders/page.tsx            (customer) - restored stock, reversed
//                                   reward points, released the coupon
//   app/seller/orders/page.js      (seller)   - restored stock ONLY
//   app/seller/orders/[id]/page.tsx(seller)   - restored stock ONLY
//
// So which button was pressed silently changed the financial outcome: a
// seller-cancelled order left the customer's reward points credited for an
// order that never happened AND left their coupon consumed. This route makes
// both paths identical.
//
// The client sends only an orderId. Authorization, cancellability, the items,
// the quantities and every amount are read from Firestore server-side — none
// of it is accepted from the request.
//
// Cancellability is judged per ITEM, not on orders.status alone: the parent
// status is only the least-advanced item across every seller, so it can read
// "Confirmed" while another seller's products are already shipped or
// delivered. A seller or admin cancellation is refused once any item on the
// order has been handed over (Shipped or later). A SELLER may cancel only an
// order that is entirely their own, only while their account is Approved, and
// not once a delivery company has collected it — on a multi-seller order,
// cancelling would also cancel, restock and zero out other sellers' goods.
//
// NOTE: no caller is migrated yet, and no Firestore rule has changed, so the
// existing client-side cancellation paths still work. Migrating them is the
// next step; the rules tightening comes last.
// ---------------------------------------------------------------------------

// Same rateLimits collection / window-count shape as
// app/api/create-order/route.ts. That helper is module-local and not
// exported, so it is duplicated by convention (send-verification-email and
// the AI routes do the same) under its own key namespace.
const CANCEL_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const CANCEL_RATE_LIMIT_MAX = 20;

async function isWithinCancelRateLimit(uid: string): Promise<boolean> {
  const ref = getAdminDb().collection("rateLimits").doc(`cancel-order_${uid}`);
  const now = Date.now();

  return getAdminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists
      ? (snap.data() as { windowStart: number; count: number })
      : null;

    if (!data || now - data.windowStart > CANCEL_RATE_LIMIT_WINDOW_MS) {
      tx.set(ref, { windowStart: now, count: 1 });
      return true;
    }

    if (data.count >= CANCEL_RATE_LIMIT_MAX) return false;

    tx.update(ref, { count: data.count + 1 });
    return true;
  });
}

// Two order-creation paths write two DIFFERENT item shapes into the SAME
// `orders/{id}.items[]` array:
//   web (lib/orderPricing.ts's PricedLineItem, via app/api/place-order and
//        lib/onlineOrder.ts)   — id IS the product id; quantity is `qty`.
//   mobile (app/api/mobile/place-order)
//        — `id` is the CART DOCUMENT id (never a product), the product id is
//          `productId`, and quantity is `quantity`, not `qty`.
// Reading only `item.qty`/`item.id` here silently restored ZERO stock for
// every mobile-app order (id resolved to a nonexistent "product", qty was
// always undefined) — this type/the resolution below accepts both shapes.
type OrderItem = {
  id?: unknown;
  productId?: unknown;
  qty?: unknown;
  quantity?: unknown;
  variantId?: unknown;
};

type OrderRecord = {
  userId?: unknown;
  userEmail?: unknown;
  vendorIds?: unknown;
  items?: unknown;
  status?: unknown;
  finalTotal?: unknown;
  rewardValue?: unknown;
  rewardShortfall?: unknown;
  couponCode?: unknown;
  paymentMethod?: unknown;
  paymentStatus?: unknown;
  // Inventory + Order Consistency V1 — see lib/onlineOrder.ts's own comment.
  // Present only when a stock shortfall happened at order-creation time (the
  // Razorpay finalize path never rejects, since the payment is already
  // captured): the ACTUAL total decremented per product, which can be less
  // than the sum of items[].qty for that product.
  stockDeductedQty?: unknown;
  // Present when a shortfall happened: the short products, as { id, ... }.
  stockShortfall?: unknown;
};

// Mirrors isLegalOrderStatusTransition() in firestore.rules: Cancelled is
// only reachable from these three. Deliberately applied to admins too — an
// admin "cancelling" a Delivered order would restore stock for goods the
// customer already has.
const CANCELLABLE_STATUSES = ["Pending", "Confirmed", "Packed"];

// Item stages before handover (lib/itemFulfilment). Anything later means the
// goods have left the seller.
const PRE_HANDOVER_ITEM_STAGES = new Set(["Confirmed", "Packed"]);

// Delivery Engine job states in which the company has (or had) the parcel.
const COLLECTED_JOB_STATUSES = new Set(["InProgress", "Delivered", "DeliveryFailed", "Returned"]);

type AuthzResult =
  | { ok: true; role: "customer" | "vendor" | "admin" }
  | { ok: false; status: number; error: string; code?: string };

// Mirrors the orders update rule's own branches, server-side. The customer
// boundary stays deliberately narrower than the vendor's, exactly as today:
// a customer may only cancel while Pending.
function authorize(order: OrderRecord, requester: VerifiedUser): AuthzResult {
  const status = typeof order.status === "string" ? order.status : "";
  const vendorIds = Array.isArray(order.vendorIds) ? order.vendorIds : [];

  if (order.userId === requester.uid) {
    if (status !== "Pending") {
      return {
        ok: false,
        status: 409,
        error: "This order can no longer be cancelled.",
      };
    }
    return { ok: true, role: "customer" };
  }

  if (vendorIds.includes(requester.uid)) {
    // Seller branch only: a seller needs a server-verified email
    // (lib/sellerEmailVerification.ts). Customers and admins are unaffected.
    if (!isSellerEmailVerified(requester)) {
      return { ok: false, status: 403, error: SELLER_EMAIL_NOT_VERIFIED_MESSAGE, code: EMAIL_NOT_VERIFIED_CODE };
    }
    if (!CANCELLABLE_STATUSES.includes(status)) {
      return {
        ok: false,
        status: 409,
        error: "This order can no longer be cancelled.",
      };
    }
    return { ok: true, role: "vendor" };
  }

  if (requester.isAdmin) {
    if (!CANCELLABLE_STATUSES.includes(status)) {
      return {
        ok: false,
        status: 409,
        error: "This order can no longer be cancelled.",
      };
    }
    return { ok: true, role: "admin" };
  }

  // Same shape as send-order-email: don't confirm an order exists to
  // someone who has no business seeing it.
  return { ok: false, status: 404, error: "Order not found." };
}

// What the cancellation did to inventory, recorded on the order (and, when it
// is not a clean restore, in audit_logs). "skipped-unverified": the order has
// no proof it took stock at creation (lib/orderInventory), so nothing was put
// back — restoring it would create stock that was never removed.
type InventoryRestoreStatus = "restored" | "partially-restored" | "skipped-unverified";
type InventoryRestoreEntry =
  | {
      stockRestored: number;
      variants?: Record<string, number>;
      salesDecrement: number;
      salesFloorApplied: boolean;
    }
  | { skippedQty: number; variants?: Record<string, number>; reason?: "variant-shortfall-ambiguous" };

// Discriminated union rather than an outer mutable flag: the transaction may
// be retried by Firestore, so every attempt must produce its own complete
// result instead of mutating shared state a retry could leave stale.
type CancelOutcome =
  | { kind: "error"; status: number; error: string; code?: string }
  | { kind: "already" }
  | {
      kind: "cancelled";
      restockedItems: number;
      inventoryRestore: { status: InventoryRestoreStatus; evidence: InventoryDeductionEvidence };
      earnedPoints: number;
      redeemedValue: number;
      orderUserId: string | null;
      orderUserEmail: string | null;
    };

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);

    if (!requester) {
      return Response.json({ error: "Please sign in." }, { status: 401 });
    }

    if (!(await isWithinCancelRateLimit(requester.uid))) {
      return Response.json(
        { error: "Too many requests. Please wait a few minutes and try again." },
        { status: 429 }
      );
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }

    if (typeof body !== "object" || body === null) {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }

    const { orderId } = body as { orderId?: unknown };

    if (typeof orderId !== "string" || !orderId || orderId.length > 200) {
      return Response.json({ error: "A valid orderId is required." }, { status: 400 });
    }

    const db = getAdminDb();
    const orderRef = db.collection("orders").doc(orderId);

    // Authorization is decided against the order as it exists NOW, read
    // inside the transaction rather than beforehand — which also makes the
    // double-cancel guard race-proof: two concurrent calls cannot both
    // observe a non-Cancelled status and both restore stock.
    const outcome = await db.runTransaction<CancelOutcome>(
      async (tx: Transaction) => {
        const orderSnap = await tx.get(orderRef);

        if (!orderSnap.exists) {
          return { kind: "error", status: 404, error: "Order not found." };
        }

        const order = orderSnap.data() as OrderRecord;

        // Idempotent: already cancelled means nothing to undo. Checked
        // before authorization's status test so a repeat call returns a
        // clean success rather than a confusing 409.
        if (order.status === "Cancelled") {
          return { kind: "already" };
        }

        const authz = authorize(order, requester);
        if (!authz.ok) {
          return { kind: "error", status: authz.status, error: authz.error, ...(authz.code ? { code: authz.code } : {}) };
        }

        // ---- seller & per-item guards (reads only) ----
        if (authz.role === "vendor") {
          const vendorSnap = await tx.get(
            db.collection("vendors").where("uid", "==", requester.uid).limit(1)
          );
          if (
            vendorSnap.empty ||
            (vendorSnap.docs[0].data() as { status?: unknown })?.status !== "Approved"
          ) {
            return {
              kind: "error",
              status: 403,
              error: "Your seller account is not approved to cancel orders.",
            };
          }
          if (vendorsOnOrder(order as never).some((v) => v !== requester.uid)) {
            return {
              kind: "error",
              status: 409,
              error:
                "This order includes products from other sellers. Please contact YOMICO support to cancel your items.",
            };
          }
        }
        if (authz.role !== "customer" && order.status !== "Pending") {
          const recordsSnap = await tx.get(
            db.collection("sellerOrders").where("orderId", "==", orderId)
          );
          const handedOver = recordsSnap.docs.some((d) =>
            Object.values(
              ((d.data() as { itemFulfilment?: Record<string, { status?: unknown }> })
                .itemFulfilment) || {}
            ).some((entry) => !PRE_HANDOVER_ITEM_STAGES.has(String(entry?.status)))
          );
          if (handedOver) {
            return {
              kind: "error",
              status: 409,
              error:
                "Some products on this order have already been handed over for delivery, so it can't be cancelled.",
            };
          }
        }

        // ---- ALL READS FIRST (Firestore transaction requirement) ----
        const items = Array.isArray(order.items)
          ? (order.items as OrderItem[])
          : [];

        // Aggregate restock per PRODUCT (one write per product doc), capturing
        // per-variant restore quantities when the order line carries a
        // variantId — Strategy 1. A product read once; the same snapshot's
        // variants[] are restored and product.stock re-derived together at
        // write time so the two ledgers cannot drift. A historical line with no
        // variantId (or a product with no variants) keeps the product-level
        // restore, and a variantId no longer present on the product falls back
        // to product-level for that quantity rather than inventing a variant.
        type RestockPlan = {
          ref: FirebaseFirestore.DocumentReference;
          variants: VariantStockEntry[] | null;
          productLevelQty: number; // restored via product.stock increment
          variantRestore: Map<string, number>; // variantId -> qty (variant path)
          currentSales: unknown; // this transaction's read, for the sales floor
        };
        const restockByProduct = new Map<string, RestockPlan>();
        const missingProducts: string[] = [];

        for (const item of items) {
          // Prefer `productId` (mobile's real product reference) over `id`
          // (mobile's `id` is the cart document, not a product; web has no
          // separate productId and uses `id` as the product id directly —
          // see the OrderItem type comment above).
          const id =
            typeof item?.productId === "string" && item.productId
              ? item.productId
              : item?.id;
          const qty = Number(item?.qty ?? item?.quantity);
          if (typeof id !== "string" || !id || !Number.isFinite(qty) || qty <= 0) {
            continue;
          }
          let plan = restockByProduct.get(id);
          if (!plan) {
            const ref = db.collection("products").doc(id);
            const snap = await tx.get(ref);
            // Skip products that no longer exist rather than aborting the whole
            // cancellation — matches the previous best-effort tolerance.
            if (!snap.exists) {
              if (!missingProducts.includes(id)) missingProducts.push(id);
              continue;
            }
            const data = snap.data() as { variants?: VariantStockEntry[]; sales?: unknown };
            const variants = Array.isArray(data.variants) ? data.variants : null;
            plan = { ref, variants, productLevelQty: 0, variantRestore: new Map(), currentSales: data.sales };
            restockByProduct.set(id, plan);
          }

          const variantId =
            typeof item?.variantId === "string" ? item.variantId : "";
          const variantExists =
            !!variantId &&
            !!plan.variants &&
            plan.variants.some((v) => v?.id === variantId);

          if (variantExists) {
            plan.variantRestore.set(
              variantId,
              (plan.variantRestore.get(variantId) || 0) + qty
            );
          } else {
            // No variantId, product has no variants, or the variant was
            // deleted since purchase: restore at product level, never guess.
            plan.productLevelQty += qty;
          }
        }

        // Inventory is restored ONLY with positive evidence the order took it
        // at creation (lib/orderInventory: rewardPointsStatus, written by the
        // server creation paths in the same transaction as the decrement). A
        // legacy order without it is still cancelled, but its stock and sales
        // are left exactly as they are — the pre-2026-08-20 browser checkout
        // wrote them separately and swallowed failures, so restoring here
        // could mint stock that was never removed and drive sales negative.
        const inventoryEvidence = inventoryDeductionEvidence(order);

        // Inventory + Order Consistency V1 — if this order had a stock
        // shortfall at creation, items[].qty summed above is the customer's
        // ORIGINAL request, which can exceed what was actually taken from
        // inventory. Restoring the requested amount would create phantom
        // stock that was never removed, so a short product restores only the
        // recorded actual figure (below). Applied to proven orders only — an
        // unverified order restores nothing and records its full request.
        const stockDeductedQty =
          order.stockDeductedQty && typeof order.stockDeductedQty === "object"
            ? (order.stockDeductedQty as Record<string, unknown>)
            : null;
        // stockShortfall (written by lib/onlineOrder and lib/mobileOnlineOrder
        // whenever ANY unit could not be taken) lists the short products as
        // { id: productId, ... }. stockDeductedQty only holds products that had
        // something taken — a product short to ZERO is absent, and when nothing
        // at all was taken the map is not stored. So for a listed product the
        // restore is exactly stockDeductedQty[id] ?? 0, never the requested
        // quantity. An unreadable shortfall record fails safe: every product
        // is treated as listed.
        const rawShortfall = order.stockShortfall;
        const hasShortfall =
          rawShortfall !== undefined && rawShortfall !== null &&
          !(Array.isArray(rawShortfall) && rawShortfall.length === 0);
        const shortfallIds =
          hasShortfall && Array.isArray(rawShortfall) &&
          rawShortfall.every((e) => typeof (e as { id?: unknown })?.id === "string" && (e as { id: string }).id)
            ? new Set(rawShortfall.map((e) => (e as { id: string }).id))
            : null;
        const isShortfallProduct = (productId: string) =>
          hasShortfall && (shortfallIds === null || shortfallIds.has(productId));
        const deductedFor = (productId: string) => {
          const n = Number(stockDeductedQty?.[productId]);
          return Number.isFinite(n) && n > 0 ? n : 0;
        };
        // Variant products whose per-variant deduction cannot be known: the
        // shortfall record names only the product, so with two or more
        // requested variants the taken total cannot be split. Nothing is
        // restored for them; the skip is recorded and audited.
        const ambiguousVariantProducts = new Map<string, { skippedQty: number; variants: Record<string, number> }>();
        // Short products whose restore was limited to the recorded deduction.
        const shortfallLimited: Record<string, { requested: number; restorable: number }> = {};
        for (const [productId, plan] of restockByProduct) {
          if (inventoryEvidence !== "server-atomic") break;
          if (isShortfallProduct(productId)) {
            const requested =
              plan.productLevelQty + [...plan.variantRestore.values()].reduce((s, q) => s + q, 0);
            const deducted = Math.min(deductedFor(productId), requested);
            if (plan.variantRestore.size === 0 || (plan.variantRestore.size === 1 && plan.productLevelQty === 0)) {
              shortfallLimited[productId] = { requested, restorable: deducted };
            }
            if (plan.variantRestore.size === 0) {
              plan.productLevelQty = deducted;
            } else if (plan.variantRestore.size === 1 && plan.productLevelQty === 0) {
              // One requested variant: everything taken came from it — exact.
              const [variantId] = [...plan.variantRestore.keys()];
              if (deducted > 0) plan.variantRestore.set(variantId, deducted);
              else plan.variantRestore.clear();
            } else {
              ambiguousVariantProducts.set(productId, {
                skippedQty: requested,
                variants: Object.fromEntries(plan.variantRestore),
              });
              plan.variantRestore.clear();
              plan.productLevelQty = 0;
            }
            continue;
          }
          // Not short: the existing proven-deduction behavior, unchanged.
          if (!stockDeductedQty || plan.variantRestore.size > 0) continue;
          const actual = Number(stockDeductedQty[productId]);
          if (Number.isFinite(actual) && actual >= 0 && actual !== plan.productLevelQty) {
            plan.productLevelQty = actual;
          }
        }

        // A proven restore that had to skip an ambiguous variant product is
        // only partial — reported as such so no caller implies full restock.
        const inventoryStatus: InventoryRestoreStatus =
          inventoryEvidence !== "server-atomic"
            ? "skipped-unverified"
            : ambiguousVariantProducts.size > 0
            ? "partially-restored"
            : "restored";

        const orderUserId =
          typeof order.userId === "string" ? order.userId : null;

        // Same formula the customer path used: earnedPoints isn't persisted
        // on the order, so it is recomputed with checkout's own
        // Math.floor(finalTotal / 100) against the order's stored total.
        //
        // DEFERRED CREDITING: reverse an earn only if one actually happened.
        // Points are no longer granted at creation — an order carries
        // rewardPointsStatus "pending" until app/api/credit-reward-points
        // grants them, which cannot happen before its return window closes.
        // Cancelling a pending order must deduct NOTHING; subtracting
        // unconditionally would confiscate points the customer earned on
        // entirely unrelated orders. Orders with no status field predate the
        // rule, were credited at creation, and are still reversed as before.
        const earnedPoints = shouldReverseEarnedPoints(order)
          ? Math.floor(Number(order.finalTotal || 0) / 100)
          : 0;
        const redeemedValue = Number(order.rewardValue || 0);
        const adjustsPoints =
          !!orderUserId && (earnedPoints > 0 || redeemedValue > 0);

        const userRef = orderUserId
          ? db.collection("users").doc(orderUserId)
          : null;
        const userSnap = adjustsPoints && userRef ? await tx.get(userRef) : null;

        // Restore only the points ACTUALLY deducted. An ONLINE order keeps the
        // full priced rewardValue even when the balance could not cover it at
        // payment; the gap is recorded as rewardShortfall, and the order's
        // redeem_{orderId} ledger row (lib/points) holds the real deduction.
        // Restoring rewardValue in full would mint the shortfall as points.
        // Source of truth: that row when it is a v2 row for this customer;
        // otherwise (orders placed before the ledger moved into the
        // transaction) rewardValue − rewardShortfall.
        const redeemRowSnap =
          adjustsPoints && redeemedValue > 0
            ? await tx.get(
                db.collection("rewardTransactions").doc(pointsLedgerId.redeem(orderRef.id))
              )
            : null;
        const redeemRow = redeemRowSnap?.exists
          ? (redeemRowSnap.data() as { v?: unknown; userId?: unknown; delta?: unknown })
          : null;
        const redeemRowDelta = Number(redeemRow?.delta);
        const recordedShortfall = Number(order.rewardShortfall);
        const restoreValue =
          redeemRow &&
          redeemRow.v === 2 &&
          redeemRow.userId === orderUserId &&
          Number.isFinite(redeemRowDelta) &&
          redeemRowDelta <= 0
            ? Math.min(redeemedValue, -redeemRowDelta)
            : Math.max(
                0,
                redeemedValue -
                  (Number.isFinite(recordedShortfall) && recordedShortfall > 0 ? recordedShortfall : 0)
              );

        // F010 gives redemptions a deterministic id, so the claim can be
        // read inside the transaction instead of queried (transactions
        // cannot run queries). Legacy random-id claims are swept up
        // best-effort after the transaction.
        const code =
          typeof order.couponCode === "string"
            ? order.couponCode.trim().toUpperCase()
            : "";
        const couponRef =
          code && orderUserId
            ? db.collection("couponRedemptions").doc(`${orderUserId}_${code}`)
            : null;
        const couponSnap = couponRef ? await tx.get(couponRef) : null;

        // Delivery Engine integration (Payment Lifecycle V1): "Confirmed" and
        // "Packed" are BOTH cancellable (CANCELLABLE_STATUSES above) AND
        // materializable (jobFactory.ts's MATERIALIZABLE_STATUSES) — so a
        // DeliveryJob can already exist for an order being cancelled here.
        // Without this, a rider/company dispatcher could keep physically
        // executing a shipment (pickup, hub handoff, out-for-delivery,
        // delivery) for a sale that no longer exists. This does NOT touch
        // payment/refund state (owesRefund below is the only payment-side
        // effect of cancellation) — it only halts further physical execution.
        // Every delivery-engine transition already rejects job.status
        // "Cancelled"/"Returned" (see lib/deliveryEngine/execution.ts,
        // hubIntake.ts, transit.ts, destinationHub.ts, finalMileAssign.ts,
        // destinationHandover.ts, codPayment.ts, deliveryException.ts) — this
        // is simply the first and only writer of that value.
        const deliveryJobsSnap = await tx.get(
          db.collection("deliveryJobs").where("orderId", "==", orderId)
        );
        // A seller cannot cancel once the delivery company has the parcel.
        if (
          authz.role === "vendor" &&
          deliveryJobsSnap.docs.some((d) =>
            COLLECTED_JOB_STATUSES.has(String((d.data() as { status?: unknown }).status))
          )
        ) {
          return {
            kind: "error",
            status: 409,
            error:
              "The delivery company has already collected this order, so it can't be cancelled. Please contact YOMICO support.",
          };
        }
        const DELIVERY_TERMINAL = new Set(["Delivered", "Cancelled", "Returned"]);
        type HaltPlan = {
          jobRef: FirebaseFirestore.DocumentReference;
          orderNumber: string;
          shipmentNumber: string;
          personRef: FirebaseFirestore.DocumentReference | null;
          personUid: string | null;
          personWasBusy: boolean;
        };
        const deliveryJobsToHalt: HaltPlan[] = [];
        for (const jobDoc of deliveryJobsSnap.docs) {
          const jobData = jobDoc.data() as {
            status?: string;
            assignedPersonId?: string | null;
            orderNumber?: string;
            shipmentNumber?: string;
          };
          if (jobData.status && DELIVERY_TERMINAL.has(jobData.status)) continue;

          // Free the assigned delivery person (Busy -> Available only — never
          // clobber a manual Offline) and get their uid for a courtesy
          // notification. Read before any write, same discipline the
          // delivery engine itself uses (see lib/deliveryEngine/
          // assignment.ts's own freeIfBusy).
          let personRef: FirebaseFirestore.DocumentReference | null = null;
          let personUid: string | null = null;
          let personWasBusy = false;
          if (typeof jobData.assignedPersonId === "string" && jobData.assignedPersonId) {
            const pRef = db.collection("deliveryPersons").doc(jobData.assignedPersonId);
            const pSnap = await tx.get(pRef);
            if (pSnap.exists) {
              const pData = pSnap.data() as { availability?: string; uid?: string };
              personRef = pRef;
              personUid = typeof pData.uid === "string" ? pData.uid : null;
              personWasBusy = pData.availability === "Busy";
            }
          }

          deliveryJobsToHalt.push({
            jobRef: jobDoc.ref,
            orderNumber: typeof jobData.orderNumber === "string" ? jobData.orderNumber : "",
            shipmentNumber: typeof jobData.shipmentNumber === "string" ? jobData.shipmentNumber : "",
            personRef,
            personUid,
            personWasBusy,
          });
        }

        // Cancelling a captured ONLINE payment creates an obligation to return
        // real money. Cancellation records that obligation; it deliberately
        // does NOT execute the refund — no Razorpay call happens here, and
        // paymentStatus stays "Paid" until money has actually been returned.
        //
        // Without this the obligation was invisible: an order could be
        // Cancelled while paymentStatus remained "Paid" with nothing anywhere
        // indicating a refund was owed (see order pay_TTvsOzR88T5Ed7).
        //
        // ONLINE + Paid only. A Pay-on-Delivery / COD order is cancelled
        // before any money is collected, so there is nothing to refund and
        // none of these fields are written.
        //
        // refundAmountDue is the full finalTotal, shipping included, because
        // cancellation happens before dispatch. A partial-return refund is a
        // different calculation and belongs to the return flow, not here.
        //
        // refundedAmount and refundTransactionId are deliberately NOT written
        // yet — absent means "nothing refunded", the same convention
        // needsReview uses. Writing 0 would read as "refunded ₹0".
        const owesRefund =
          order.paymentMethod === "ONLINE" && order.paymentStatus === "Paid";

        // ---- WRITES ----
        // A seller-initiated cancellation tells the customer (sellers no
        // longer hold the customer's uid to do it from the browser).
        if (authz.role === "vendor" && typeof order.userId === "string" && order.userId) {
          const orderNumber =
            typeof (order as { orderNumber?: unknown }).orderNumber === "string"
              ? String((order as { orderNumber?: unknown }).orderNumber)
              : orderId.slice(0, 8);
          tx.set(db.collection("notifications").doc(), {
            title: "Order Status Updated",
            message: `Your order ${orderNumber} is now Cancelled`,
            userId: order.userId,
            ...(typeof (order as { userEmail?: unknown }).userEmail === "string"
              ? { userEmail: (order as { userEmail?: unknown }).userEmail }
              : {}),
            role: "customer",
            type: "shipping",
            read: false,
            createdAt: Timestamp.now(),
          });
        }
        tx.update(orderRef, {
          status: "Cancelled",
          updatedAt: Timestamp.now(),
          ...(owesRefund
            ? {
                refundStatus: "Required",
                refundAmountDue: Number(order.finalTotal || 0),
                refundRequestedAt: Timestamp.now(),
              }
            : {}),
        });

        // Halt any non-terminal DeliveryJob(s) for this order (see the read
        // phase above for why this can exist at all). Never touches
        // payment/refund fields — those are owned entirely by owesRefund
        // above; this only stops further physical execution.
        const cancelledAt = Timestamp.now();
        for (const plan of deliveryJobsToHalt) {
          tx.set(plan.jobRef, { status: "Cancelled", updatedAt: cancelledAt }, { merge: true });
          if (plan.personRef && plan.personWasBusy) {
            tx.set(plan.personRef, { availability: "Available", updatedAt: cancelledAt }, { merge: true });
          }
          if (plan.personUid) {
            emitDeliveryNotification(tx, db, {
              type: "DELIVERY_STATE_CHANGED",
              recipient: { role: "delivery_person", userId: plan.personUid },
              eventId: `${plan.jobRef.id}__order_cancelled`,
              title: "Delivery cancelled",
              message: `The order for shipment ${plan.shipmentNumber || plan.jobRef.id} was cancelled — no further action is needed.`,
              orderId,
              orderNumber: plan.orderNumber || null,
              deliveryJobId: plan.jobRef.id,
              now: cancelledAt,
            });
          }
        }

        const inventoryProducts: Record<string, InventoryRestoreEntry> = {};
        const salesFloorAnomalies: { productId: string; wanted: number; applied: number; salesBefore: unknown }[] = [];
        for (const [productId, plan] of restockByProduct) {
          const variantAmounts =
            plan.variantRestore.size > 0 ? Object.fromEntries(plan.variantRestore) : undefined;
          if (inventoryStatus === "skipped-unverified") {
            // No product write at all — only a record of what was NOT restored.
            const skippedQty =
              plan.productLevelQty + [...plan.variantRestore.values()].reduce((s, q) => s + q, 0);
            if (skippedQty > 0) {
              inventoryProducts[productId] = { skippedQty, ...(variantAmounts ? { variants: variantAmounts } : {}) };
            }
            continue;
          }
          if (plan.variants && plan.variantRestore.size > 0) {
            // Variant path: add each unit back to its own variant and DERIVE
            // product.stock from the new variant totals. Any product-level
            // remainder (a line whose variant was deleted since purchase) is
            // added on top rather than assigned to a nonexistent variant.
            const { newVariants, restoredToVariants } = applyVariantRestores(
              plan.variants,
              plan.variantRestore
            );
            const totalRestored = restoredToVariants + plan.productLevelQty;
            // Sales never go below zero; the stock restored is unchanged by it.
            const sales = flooredSalesDecrement(plan.currentSales, totalRestored);
            tx.update(plan.ref, {
              variants: newVariants,
              stock: sumVariantStock(newVariants) + plan.productLevelQty,
              ...(sales.decrement > 0 ? { sales: FieldValue.increment(-sales.decrement) } : {}),
            });
            inventoryProducts[productId] = {
              stockRestored: totalRestored,
              ...(variantAmounts ? { variants: variantAmounts } : {}),
              salesDecrement: sales.decrement,
              salesFloorApplied: sales.floorApplied,
            };
            if (sales.floorApplied) {
              salesFloorAnomalies.push({ productId, wanted: totalRestored, applied: sales.decrement, salesBefore: plan.currentSales ?? null });
            }
          } else if (plan.productLevelQty > 0) {
            // Product-level path (no variants, or historical line without a
            // variantId): stock and sales move in equal and opposite
            // directions — except that sales stop at zero (anomaly recorded).
            const sales = flooredSalesDecrement(plan.currentSales, plan.productLevelQty);
            tx.update(plan.ref, {
              stock: FieldValue.increment(plan.productLevelQty),
              ...(sales.decrement > 0 ? { sales: FieldValue.increment(-sales.decrement) } : {}),
            });
            inventoryProducts[productId] = {
              stockRestored: plan.productLevelQty,
              salesDecrement: sales.decrement,
              salesFloorApplied: sales.floorApplied,
            };
            if (sales.floorApplied) {
              salesFloorAnomalies.push({ productId, wanted: plan.productLevelQty, applied: sales.decrement, salesBefore: plan.currentSales ?? null });
            }
          }
        }

        for (const [productId, skipped] of ambiguousVariantProducts) {
          inventoryProducts[productId] = { ...skipped, reason: "variant-shortfall-ambiguous" };
        }

        const inventoryRestore = {
          status: inventoryStatus,
          evidence: inventoryEvidence,
          products: inventoryProducts,
          ...(Object.keys(shortfallLimited).length > 0 ? { shortfallLimited } : {}),
          ...(missingProducts.length > 0 ? { missingProducts } : {}),
        };
        tx.update(orderRef, { inventoryRestore });

        // Anything other than a clean, proven restore is audit-logged in the
        // same transaction: a skipped (unverified) or partial (ambiguous
        // variant shortfall) restore, or a sales floor that had to engage.
        if (inventoryStatus !== "restored" || salesFloorAnomalies.length > 0) {
          tx.set(db.collection("audit_logs").doc(), {
            actorUid: requester.uid,
            actorEmail: requester.email || "",
            actorRole: authz.role,
            action: "order_cancel_inventory",
            targetId: orderId,
            details: {
              ...inventoryRestore,
              ...(salesFloorAnomalies.length > 0 ? { salesFloorAnomalies } : {}),
            },
            createdAt: Timestamp.now(),
          });
        }

        if (adjustsPoints && userRef && userSnap && orderUserId) {
          // Restore first, then reverse: net max(0, current − earned + restored),
          // where restored is what was actually deducted (above). Each movement gets its own
          // fixed-id ledger row in this transaction (lib/points), and any part
          // of the reversal the balance cannot cover is recorded as an
          // explicit shortfall instead of vanishing.
          applyPointsMovements(
            tx,
            db,
            {
              ref: userRef,
              snap: userSnap,
              uid: orderUserId,
              email: typeof order.userEmail === "string" ? order.userEmail : null,
              write: "merge",
            },
            [
              {
                kind: "cancel_restore",
                id: pointsLedgerId.cancelRestore(orderRef.id),
                requested: restoreValue,
                refs: { orderId: orderRef.id },
              },
              {
                kind: "cancel_reverse",
                id: pointsLedgerId.cancelReverse(orderRef.id),
                requested: -earnedPoints,
                allowShortfall: true,
                refs: { orderId: orderRef.id },
              },
            ]
          );
        }

        // Only release a claim that belongs to THIS order.
        if (couponRef && couponSnap?.exists) {
          const claimedOrderId = (couponSnap.data() as { orderId?: unknown })
            ?.orderId;
          if (claimedOrderId === orderId) {
            tx.delete(couponRef);
          }
        }

        return {
          kind: "cancelled",
          restockedItems:
            inventoryStatus === "skipped-unverified" ? 0 : restockByProduct.size - ambiguousVariantProducts.size,
          inventoryRestore: { status: inventoryStatus, evidence: inventoryEvidence },
          earnedPoints,
          redeemedValue,
          orderUserId,
          orderUserEmail:
            typeof order.userEmail === "string" ? order.userEmail : null,
        };
      }
    );

    if (outcome.kind === "error") {
      return Response.json(
        outcome.code ? { error: outcome.error, code: outcome.code } : { error: outcome.error },
        { status: outcome.status }
      );
    }

    if (outcome.kind === "already") {
      return Response.json({
        success: true,
        alreadyCancelled: true,
        restockedItems: 0,
      });
    }

    // ---- Best-effort, outside the transaction ----
    // None of these may fail the cancellation, which has already committed.

    // (The reward ledger rows are written inside the transaction above.)

    // Customer notification — centralised here so every caller (the website's
    // own pages AND the Customer App, once migrated to this same route) gets
    // the identical, consistent behavior this route's own header comment
    // describes; previously only the Customer App's own client-side
    // cancellation wrote this, and the website pages wrote none at all.
    // Reuses the EXISTING shared `notifications` collection — no new system.
    if (outcome.orderUserId) {
      try {
        await db.collection("notifications").add({
          userId: outcome.orderUserId,
          role: "customer",
          title: "Order Cancelled",
          message: "Your order has been cancelled.",
          type: "order",
          read: false,
          createdAt: Timestamp.now(),
        });
      } catch (error) {
        console.error("cancel-order: customer notification failed:", error);
      }
    }

    // Customer "cancelled" email — after the commit, once per order.
    await sendOrderStatusEmail(orderId, "cancelled");

    // Legacy sweep: redemptions created before F010's deterministic ids
    // can only be found by query, which a transaction cannot run.
    try {
      const legacy = await db
        .collection("couponRedemptions")
        .where("orderId", "==", orderId)
        .get();
      for (const doc of legacy.docs) {
        await doc.ref.delete();
      }
    } catch (error) {
      console.error("cancel-order: legacy coupon sweep failed:", error);
    }

    return Response.json({
      success: true,
      restockedItems: outcome.restockedItems,
      // false = cancelled, but stock/sales were deliberately left untouched
      // (no proof this order ever deducted them) or only partly restored (an
      // ambiguous variant shortfall) — callers must not imply a full restock.
      inventoryRestored: outcome.inventoryRestore.status === "restored",
      inventoryRestore: outcome.inventoryRestore,
    });
  } catch (error) {
    console.error("cancel-order: unexpected failure:", error);
    return Response.json({ error: "Something went wrong." }, { status: 500 });
  }
}
