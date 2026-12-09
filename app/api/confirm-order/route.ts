import { sendOrderStatusEmail } from "@/lib/orderStatusEmail";
import { recordTcsRegister } from "@/lib/commissionSettlementServer";
import { verifyRequestUser } from "@/lib/serverAuth";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { Timestamp } from "firebase-admin/firestore";
import { mintNumbers } from "@/lib/humanIds";
import { computeLineTaxSnapshot } from "@/lib/sellerTax";
import { classifyTcs, deliveryStateEvidence, sellerGstEvidence, type SellerGstEvidence, type TcsClassification } from "@/lib/tax/tcsClassification";
import {
  ORDER_COMBO_ITEMS_PRIVATE_COLLECTION,
  ORDER_TAX_PRIVATE_COLLECTION,
  COMBO_TAX_UNRESOLVED_MESSAGE,
  PRODUCT_TAX_PRIVATE_COLLECTION,
  invoiceTaxOf,
  resolveComboInvoiceTax,
  orderTaxLineOf,
  parseOrderComboItemsLines,
  type OrderTaxPrivateLine,
} from "@/lib/products/comboTax";
import {
  ADMIN_CONFIRM_HOURS,
  MAX_DELIVERY_HOURS,
} from "@/lib/orderTiming";
import { emitSellerOrderNotifications } from "@/lib/sellerOrderNotifications";
import {
  buildSellerOrderSeeds,
  sellerOrderRecordId,
} from "@/lib/sellerOrderRecord";

// ---------------------------------------------------------------------------
// Admin confirmation of a Pending order.
//
// Confirmation sits between YOMICO's two timing clocks:
//
//   Clock A — the admin had ADMIN_CONFIRM_HOURS from the customer placing the
//     order (createdAt) to get here. Missing it does NOT block confirmation:
//     an admin may confirm at hour 30 or hour 300, and the order is never
//     auto-cancelled. The breach is simply recorded, on the order, as
//     confirmedLate plus the deadline it was measured against.
//
//   Clock B — confirming STARTS the delivery clock. deliveryDeadlineAt is
//     stamped here as confirmedAt + MAX_DELIVERY_HOURS, and the order should
//     reach Delivered by then. Passing it blocks nothing either: the order
//     stays operationally deliverable and is reported as delivery-overdue.
//
// One Timestamp.now() feeds every stamp. Deriving each from its own "now"
// would leave confirmedAt and the deadline a few milliseconds apart.
//
// Confirming is also the first moment a seller may know the order exists.
// Until now they cannot read it, cannot query it, and — since the placement
// path stopped announcing it — are not notified about it either. The seller
// notification lib/orderNotifications.ts used to send at placement is sent
// from here instead, per line item and therefore per vendor, so neither
// seller on a shared order learns about the other's items.
//
// Confirming also CREATES the per-seller fulfilment records in sellerOrders,
// one per vendor on the order, inside this same transaction. That is what
// makes "seller order management appears on confirmation" structural: a
// customer placing an order writes nothing there, and a record cannot exist
// for an unconfirmed order. Each record carries only its own vendor's items
// and only that vendor's share of the money.
//
// Idempotent twice over — the status guard above means a repeat call never
// reaches the write, and the record ids are deterministic
// (`${orderId}_${vendorId}`) so even a transaction retry addresses the same
// documents. Existing records are read first and left untouched, so a
// seller's fulfilment progress can never be reset by a re-confirmation.
//
// This route touches no stock: in this branch inventory is decremented when
// the order is placed.
// ---------------------------------------------------------------------------

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 60;

async function isWithinRateLimit(uid: string): Promise<boolean> {
  const ref = getAdminDb().collection("rateLimits").doc(`confirm-order_${uid}`);
  const now = Date.now();

  return getAdminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists ? snap.data() : null;

    const windowStart = Number(data?.windowStart || 0);
    const count = Number(data?.count || 0);

    if (!data || now - windowStart > RATE_LIMIT_WINDOW_MS) {
      tx.set(ref, { windowStart: now, count: 1 }, { merge: true });
      return true;
    }

    if (count >= RATE_LIMIT_MAX) return false;

    tx.set(ref, { windowStart, count: count + 1 }, { merge: true });
    return true;
  });
}

function hoursAfter(from: Timestamp, hours: number): Timestamp {
  return Timestamp.fromMillis(from.toMillis() + hours * 60 * 60 * 1000);
}

type ConfirmOutcome =
  | {
      kind: "confirmed";
      orderId: string;
      confirmedLate: boolean;
      sellerRecords: number;
    }
  | { kind: "already"; status: string }
  | { kind: "needs-review" }
  | { kind: "combo-tax-unresolved"; productIds: string[] }
  | { kind: "combo-product-missing"; productIds: string[] }
  | { kind: "error"; status: number; error: string };

// A Combo line whose product no longer exists cannot be invoiced: its GST
// rate is the Combo's own declaration, which went with the product. The line
// is known to be a Combo from the ORDER itself (listingType "set", copied at
// order time from the server-read product by every order path — the order
// document is server-written only), never from the request.
const COMBO_PRODUCT_MISSING_MESSAGE =
  "This order contains a Combo product that no longer exists, so its GST cannot be determined. Restore the product (or resolve the order) before confirming.";

export async function POST(request: Request) {
  try {
    const requester = await verifyRequestUser(request);

    if (!requester) {
      return Response.json({ error: "Please sign in." }, { status: 401 });
    }

    if (!requester.isAdmin) {
      return Response.json({ error: "Not authorized." }, { status: 403 });
    }

    if (!(await isWithinRateLimit(requester.uid))) {
      return Response.json(
        { error: "Too many requests. Please try again shortly." },
        { status: 429 }
      );
    }

    let body: { orderId?: unknown } = {};
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }

    const orderId =
      typeof body.orderId === "string" ? body.orderId.trim() : "";

    if (!orderId) {
      return Response.json({ error: "Missing order id." }, { status: 400 });
    }

    const db = getAdminDb();
    const orderRef = db.collection("orders").doc(orderId);

    const outcome = await db.runTransaction<ConfirmOutcome>(async (tx) => {
      const snap = await tx.get(orderRef);

      if (!snap.exists) {
        return { kind: "error", status: 404, error: "Order not found." };
      }

      const order = snap.data() as Record<string, unknown>;
      const status = typeof order.status === "string" ? order.status : "";

      // Only a Pending order confirms. Re-confirming would restart the
      // delivery clock and hand the order a fresh 72 hours.
      if (status !== "Pending") {
        return { kind: "already", status };
      }

      // An order flagged for review (a Razorpay order whose captured quantity
      // could not be fully reserved — see lib/onlineOrder.ts) must NOT be
      // confirmed: doing so would create sellerOrders for the full requested
      // quantity and expose fulfilment for units that do not exist. The flag is
      // read here ONLY from the stored order document inside the transaction —
      // never from the request — so it cannot be spoofed by a client. It stays
      // Pending until an admin resolves the shortfall and clears the flag via
      // the existing markReviewed action (app/admin/orders), after which this
      // guard passes. No sellerOrders are created and no writes happen on this
      // path. Earnings were already blocked while needsReview is set; this
      // additionally keeps the order out of the fulfilment pipeline.
      if (order.needsReview === true) {
        return { kind: "needs-review" };
      }

      // ---- ALL READS BEFORE ANY WRITE (Firestore transaction rule) ----
      const seeds = buildSellerOrderSeeds(orderId, order);

      const sellerRefs = seeds.map((seed) =>
        db
          .collection("sellerOrders")
          .doc(sellerOrderRecordId(orderId, seed.vendorId))
      );

      const existingSellerDocs = await Promise.all(
        sellerRefs.map((ref) => tx.get(ref))
      );

      // ---- tax-snapshot reads (still before any write) ----
      // Each line's GST classification is read from the product AS IT IS NOW,
      // and each seller's GST status from their profile NOW, so the snapshot is
      // immutable against later product or profile edits.
      const orderItems: Record<string, unknown>[] = Array.isArray(order.items)
        ? (order.items as Record<string, unknown>[])
        : [];
      const productIds = [
        ...new Set(
          orderItems
            .map((i) => (typeof i?.id === "string" ? i.id : ""))
            .filter(Boolean)
        ),
      ];
      const productSnaps = await Promise.all(
        productIds.map((id) => tx.get(db.collection("products").doc(id)))
      );
      // Stage 5A: a Combo's seller-declared HSN / GST rate is kept off the
      // public product, in productTaxPrivate/{id} (lib/products/comboTax.ts),
      // so it is read from there — still before any write. A single product's
      // tax is read from the product exactly as before (invoiceTaxOf).
      const productDocs: Record<string, unknown> = {};
      productSnaps.forEach((s, i) => {
        productDocs[productIds[i]] = s.exists ? s.data() || {} : null;
      });
      // The product a line is for. Mobile lines keep the cart document's id
      // in `id` and the product's in `productId`; the invoice lookup below is
      // left exactly as it was (by `id`), and only the admin-only Stage 5A
      // record uses productId — so a mobile Combo line's item declarations
      // are frozen too. Extra product reads happen here, before any write.
      const lineProductId = (it: Record<string, unknown>) =>
        typeof it?.productId === "string" && it.productId
          ? it.productId
          : typeof it?.id === "string"
          ? it.id
          : "";
      const extraIds = [
        ...new Set(orderItems.map(lineProductId).filter((id) => id && !(id in productDocs))),
      ];
      const extraSnaps = await Promise.all(
        extraIds.map((id) => tx.get(db.collection("products").doc(id)))
      );
      extraSnaps.forEach((s, i) => {
        productDocs[extraIds[i]] = s.exists ? s.data() || {} : null;
      });
      // A line the stored order marks as a Combo (listingType "set") whose
      // product is gone — or that names no product at all — must never fall
      // through to the single-product invoice lookup below (invoiceTaxOf of a
      // missing product is 0%). It refuses the WHOLE confirmation here, before
      // any write: the order stays Pending and can be confirmed once the
      // product is restored. Looked up by the line's product id (productId,
      // else id) — the same id the Combo checks below use; the existing
      // single-product snapshot lookup by `id` is unchanged.
      const missingComboIds = [
        ...new Set(
          orderItems
            .filter((it) => it?.listingType === "set")
            .map((it) => lineProductId(it))
            .filter((id) => !id || productDocs[id] == null)
            .map((id) => id || "(no product id)")
        ),
      ];
      if (missingComboIds.length > 0) {
        return { kind: "combo-product-missing", productIds: missingComboIds };
      }
      const comboProductIds = Object.keys(productDocs).filter(
        (id) => (productDocs[id] as { listingType?: unknown } | null)?.listingType === "set"
      );
      const comboTaxSnaps = await Promise.all(
        comboProductIds.map((id) => tx.get(db.collection(PRODUCT_TAX_PRIVATE_COLLECTION).doc(id)))
      );
      const comboTaxDocs: Record<string, unknown> = {};
      const comboTaxExists: Record<string, boolean> = {};
      comboTaxSnaps.forEach((s, i) => {
        comboTaxDocs[comboProductIds[i]] = s.exists ? s.data() : null;
        comboTaxExists[comboProductIds[i]] = s.exists;
      });
      // Every Combo in this order — however its line names it — must have a
      // resolvable Combo-level GST rate (lib/products/comboTax.ts
      // resolveComboInvoiceTax: a strictly valid private record of the
      // product's own seller, or, with no private record, a supported legacy
      // public rate). One that doesn't refuses the WHOLE confirmation here,
      // before any write: the order stays as it is, no sellerOrders, tax
      // snapshot, orderTaxPrivate or invoice / shipment number. Never 0%.
      const comboInvoiceTax: Record<string, { gstRate: number; hsn: string }> = {};
      const unresolvedComboIds: string[] = [];
      for (const id of comboProductIds) {
        const resolved = resolveComboInvoiceTax(productDocs[id], comboTaxExists[id] === true, comboTaxDocs[id]);
        if (resolved.ok) comboInvoiceTax[id] = { gstRate: resolved.gstRate, hsn: resolved.hsn };
        else unresolvedComboIds.push(id);
      }
      if (unresolvedComboIds.length > 0) {
        return { kind: "combo-tax-unresolved", productIds: unresolvedComboIds };
      }
      // What each Combo line actually contained when the order was PLACED,
      // with its opaque item ids (admin-only orderComboItemsPrivate/{orderId},
      // written in the transaction that created the order). Read only for an
      // order with a Combo product, still before any write. Absent for an
      // order placed before the record existed.
      const comboItemsSnap = comboProductIds.length > 0
        ? await tx.get(db.collection(ORDER_COMBO_ITEMS_PRIVATE_COLLECTION).doc(orderId))
        : null;
      const purchasedLines = parseOrderComboItemsLines(
        comboItemsSnap?.exists ? comboItemsSnap.data()?.lines : undefined
      );
      const productTax: Record<string, { gstRate: number; hsn: string }> = {};
      productSnaps.forEach((s, i) => {
        const id = productIds[i];
        // A Combo: its resolved Combo-level declaration (above). A single
        // product (or a missing one): its public fields exactly as before.
        productTax[id] = comboInvoiceTax[id] ?? invoiceTaxOf(s.data() || {});
      });

      const vendorIds = seeds.map((seed) => seed.vendorId);
      const vendorQuerySnaps = await Promise.all(
        vendorIds.map((vid) =>
          tx.get(db.collection("vendors").where("uid", "==", vid).limit(1))
        )
      );
      // Per seller, frozen here: the seller's ADMIN-APPROVED GST registration
      // (the one GSTIN on their verified tax profile — "" unless approved),
      // its state from the GSTIN, and the GST TCS classification against the
      // order's server-validated delivery state (lib/tax/tcsClassification).
      // Missing / unapproved / inconsistent evidence is recorded as such and
      // its TCS goes to review — nothing is guessed. A later profile edit or
      // address edit never changes this record.
      const delivery = deliveryStateEvidence(order as Record<string, unknown>);
      const sellerTaxByVendor: Record<
        string,
        { gstStatus: string; gstin: string; gstEvidence: SellerGstEvidence; tcs: TcsClassification }
      > = {};
      vendorQuerySnaps.forEach((qs, i) => {
        const evidence = sellerGstEvidence(qs.docs[0]?.data() as Record<string, unknown> | undefined);
        sellerTaxByVendor[vendorIds[i]] = {
          gstStatus: evidence.gstStatus,
          gstin: evidence.gstin,
          gstEvidence: evidence,
          tcs: classifyTcs(evidence, delivery),
        };
      });

      // ONE instant for every stamp on this order.
      const confirmedAt = Timestamp.now();

      // Clock A is measured against the customer's placement time. An order
      // with no createdAt (legacy) simply cannot be judged — it is recorded
      // as not-late rather than assumed late.
      const createdAt =
        order.createdAt instanceof Timestamp ? order.createdAt : null;

      const adminConfirmDeadlineAt = createdAt
        ? hoursAfter(createdAt, ADMIN_CONFIRM_HOURS)
        : null;

      const confirmedLate = adminConfirmDeadlineAt
        ? confirmedAt.toMillis() > adminConfirmDeadlineAt.toMillis()
        : false;

      // Human-readable invoice number + ONE shipment tracking number PER new
      // per-vendor shipment (each sellerOrders doc). YOMICO is multi-vendor:
      // every vendor's parcel is its OWN physical shipment and gets its OWN
      // globally unique TRCK number, minted EXACTLY ONCE here at confirmation
      // and then REUSED verbatim by delivery-job creation (never re-minted).
      // Existing sellerOrders keep their stored number and burn none. All
      // counter reads precede all writes (guaranteed inside mintNumbers).
      const newSeedIdx = seeds
        .map((_, i) => i)
        .filter((i) => !existingSellerDocs[i].exists);
      const minted = await mintNumbers(tx, db, [
        { kind: "daily", daily: "invoice", at: confirmedAt.toDate() },
        { kind: "seq", counter: "shipment", count: newSeedIdx.length },
      ]);
      const invoiceNumber = minted[0];
      const freshShipmentNumbers = minted.slice(1); // one per NEW sellerOrder
      // Each sellerOrder's authoritative shipment number: an existing doc keeps
      // its own; a new one takes the next freshly minted number, in seed order.
      let freshCursor = 0;
      const seedShipmentNumbers = seeds.map((_, i) => {
        if (existingSellerDocs[i].exists) {
          const d = existingSellerDocs[i].data() as { shipmentNumber?: unknown };
          return typeof d.shipmentNumber === "string" ? d.shipmentNumber : "";
        }
        return freshShipmentNumbers[freshCursor++] ?? "";
      });
      // Order-level reference: the first vendor shipment's number, so a
      // single-vendor order's order/sellerOrder/job numbers are all identical
      // and legacy readers of orders.shipmentNumber keep working.
      const shipmentNumber = seedShipmentNumbers[0] ?? "";

      // Immutable per-line tax snapshot. GST is extracted from the (inclusive)
      // line price, so the order total is UNCHANGED — this only records the tax
      // component for the invoice/record. Frozen at confirmation from the
      // product + seller data read above.
      const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
      const snapshotItems = orderItems.map((it) => {
        // R1: a COMBO line is matched by the product it was bought as
        // (lineProductId: productId, else id) — on a mobile line `id` is the
        // cart document's id, not the product's — and takes the Combo's
        // resolved declaration, the SAME values orderTaxPrivate records below.
        // Every Combo in the order was resolved (or the confirmation refused)
        // above, so a Combo line never reaches the 0% default. Every other
        // line keeps the existing lookup by `id`, exactly as before.
        const comboPid = lineProductId(it);
        const comboTax = comboPid ? comboInvoiceTax[comboPid] : undefined;
        const pid = comboTax ? comboPid : typeof it?.id === "string" ? it.id : "";
        const pt = comboTax ?? productTax[pid] ?? { gstRate: 0, hsn: "" };
        const line = computeLineTaxSnapshot(
          Number(it?.price) || 0,
          Number(it?.qty) || 0,
          pt.gstRate,
          pt.hsn
        );
        return {
          productId: pid || null,
          vendorId: typeof it?.vendorId === "string" ? it.vendorId : null,
          name: typeof it?.name === "string" ? it.name : "",
          qty: Number(it?.qty) || 0,
          ...line,
        };
      });
      const taxSnapshot = {
        capturedAt: confirmedAt,
        totalGst: round2(
          snapshotItems.reduce((sum, i) => sum + (i.gstAmount || 0), 0)
        ),
        items: snapshotItems,
        sellers: sellerTaxByVendor,
        // The validated delivery location the TCS classification used.
        delivery,
      };

      // Stage 5A: the ITEM-level declarations of every Combo line, frozen at
      // this confirmation. The items are the ones PURCHASED (the order-time
      // record read above), each matched to its declaration by item id only;
      // a line with no order-time record is marked UNAVAILABLE, never filled
      // from the product's current contents. They go ONLY to the admin-only
      // orderTaxPrivate/{orderId}
      // — never into the order (which the customer and delivery partner read)
      // or its taxSnapshot, which keeps just the Combo-level HSN / rate the
      // invoice needs (D-c). Single-product orders write nothing here.
      const orderTaxLines: OrderTaxPrivateLine[] = [];
      orderItems.forEach((it, lineIndex) => {
        const pid = lineProductId(it);
        if (!pid || !(pid in comboTaxDocs)) return;
        const purchased = purchasedLines.find((p) => p.lineIndex === lineIndex) ?? null;
        const line = orderTaxLineOf(lineIndex, pid, productDocs[pid], comboTaxDocs[pid], purchased);
        // The Combo-level HSN / rate recorded here are the SAME resolved
        // values the invoice snapshot uses.
        const resolved = comboInvoiceTax[pid];
        if (line && resolved) orderTaxLines.push({ ...line, comboHsn: resolved.hsn, comboGstRate: resolved.gstRate });
      });

      // One record per vendor, sharing the confirmation instant so no second
      // timing system is introduced. Any that somehow already exist are left
      // exactly as they are.
      seeds.forEach((seed, index) => {
        if (existingSellerDocs[index].exists) return;

        tx.set(sellerRefs[index], {
          ...seed,
          // Authoritative per-vendor shipment tracking number, minted once here.
          shipmentNumber: seedShipmentNumbers[index],
          confirmedAt,
          deliveryDeadlineAt: hoursAfter(confirmedAt, MAX_DELIVERY_HOURS),
          createdAt: confirmedAt,
          updatedAt: confirmedAt,
        });
      });

      tx.update(orderRef, {
        status: "Confirmed",
        confirmedAt,
        confirmedBy: requester.uid,
        invoiceNumber,
        shipmentNumber,
        taxSnapshot,

        // Clock A, recorded for accountability. Confirmation is NEVER refused
        // because of it.
        ...(adminConfirmDeadlineAt ? { adminConfirmDeadlineAt } : {}),
        confirmedLate,

        // Clock B starts now.
        deliveryDeadlineAt: hoursAfter(confirmedAt, MAX_DELIVERY_HOURS),

        updatedAt: confirmedAt,
      });

      if (orderTaxLines.length > 0) {
        tx.set(db.collection(ORDER_TAX_PRIVATE_COLLECTION).doc(orderId), {
          orderId,
          capturedAt: confirmedAt,
          lines: orderTaxLines,
        });
      }

      return {
        kind: "confirmed",
        orderId,
        confirmedLate,
        sellerRecords: seeds.length,
      };
    });

    if (outcome.kind === "error") {
      return Response.json({ error: outcome.error }, { status: outcome.status });
    }

    if (outcome.kind === "combo-tax-unresolved") {
      // Admin-only route: a generic message and the product ids — never a
      // tax value or the reason detail.
      return Response.json(
        { error: COMBO_TAX_UNRESOLVED_MESSAGE, code: "COMBO_TAX_UNRESOLVED", productIds: outcome.productIds },
        { status: 409 }
      );
    }

    if (outcome.kind === "combo-product-missing") {
      // Admin-only route: the order stays Pending; nothing was written.
      return Response.json(
        { error: COMBO_PRODUCT_MISSING_MESSAGE, code: "COMBO_PRODUCT_MISSING", productIds: outcome.productIds },
        { status: 409 }
      );
    }

    if (outcome.kind === "needs-review") {
      return Response.json(
        {
          error:
            "This order needs review before it can be confirmed. Resolve the stock shortfall and mark it reviewed first.",
        },
        { status: 409 }
      );
    }

    if (outcome.kind === "already") {
      return Response.json({
        success: true,
        alreadyConfirmed: true,
        status: outcome.status,
      });
    }

    // Best-effort and strictly after the commit: the order is confirmed and
    // its delivery clock started, so a failed notification must not undo any
    // of that. Only the "confirmed" outcome reaches here — a repeat call
    // returns from the alreadyConfirmed branch above — so each seller is
    // told exactly once.
    try {
      const confirmedSnap = await orderRef.get();
      await emitSellerOrderNotifications(db, confirmedSnap.data());
    } catch (error) {
      console.error("confirm-order: seller notification failed:", error);
    }

    // GST TCS register: an ONLINE order's payment was already collected, so its
    // TCS is accounted now, dated by the payment month (lib/tax/tcsRegister).
    // Best-effort, after the commit; the daily sweep records anything missed.
    try {
      await recordTcsRegister(db, outcome.orderId);
    } catch (error) {
      console.error("confirm-order: TCS register failed:", error);
    }

    // Customer "confirmed" email — after the commit, once per order, never
    // able to undo the confirmation (lib/orderStatusEmail.ts).
    await sendOrderStatusEmail(outcome.orderId, "confirmed");

    return Response.json({
      success: true,
      orderId: outcome.orderId,
      confirmedLate: outcome.confirmedLate,
      sellerRecords: outcome.sellerRecords,
    });
  } catch (error) {
    console.error("confirm-order failed:", error);
    return Response.json(
      { error: "Could not confirm this order. Please try again." },
      { status: 500 }
    );
  }
}
