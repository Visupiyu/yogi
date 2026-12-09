import Razorpay from "razorpay";
import { assertRazorpayTestKeyInPreview } from "@/lib/razorpayEnv";
import { verifyRequestUser } from "@/lib/serverAuth";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { ADDRESS_ID_PATTERN, resolveDeliveryAddress, type DeliveryAddressSnapshot } from "@/lib/orders/deliveryAddress";
// The one trusted pricing computation, shared with every other server path
// that needs to know what an order really costs. Not duplicated here.
import { INTENT_COMBO_ITEMS_FIELD } from "@/lib/products/comboTax";
import {
  computeOrderPricing,
  type PricedItemInput,
} from "@/lib/orderPricing";
import { Timestamp } from "firebase-admin/firestore";
import { bindPointsHold, claimPointsHold, releasePointsHold } from "@/lib/rewards/pointsHold";

const ORDER_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const ORDER_RATE_LIMIT_MAX = 15;

// Admin-SDK-only counter — never touched by any client, so the default-deny
// Firestore rule already covers it and no rules change is needed. Bounds
// how often one signed-in user can hit this route, the one server-side
// chokepoint order creation actually passes through.
async function isWithinOrderRateLimit(uid: string): Promise<boolean> {
  const ref = getAdminDb().collection("rateLimits").doc(`create-order_${uid}`);
  const now = Date.now();

  return getAdminDb().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const data = snap.exists
      ? (snap.data() as { windowStart: number; count: number })
      : null;

    if (!data || now - data.windowStart > ORDER_RATE_LIMIT_WINDOW_MS) {
      tx.set(ref, { windowStart: now, count: 1 });
      return true;
    }

    if (data.count >= ORDER_RATE_LIMIT_MAX) {
      return false;
    }

    tx.update(ref, { count: data.count + 1 });
    return true;
  });
}


// No "+5 days" deliveryDate is written any more: it was the same invented date
// for every customer and destination. Delivery dates come from the real SLA —
// see lib/deliveryEstimate.ts.

export async function POST(
  req:Request
){

  try{

    const requester = await verifyRequestUser(req);

    if (!requester) {
      return Response.json(
        { error: "Please sign in to place an order." },
        { status: 401 }
      );
    }
    const userSnap = await getAdminDb()
  .collection("users")
  .doc(requester.uid)
  .get();

if (userSnap.exists && userSnap.data()?.status === "Blocked") {
  return Response.json(
    { error: "Your account has been blocked. Please contact support." },
    { status: 403 }
  );
}
    if (!(await isWithinOrderRateLimit(requester.uid))) {
      return Response.json(
        { error: "Too many order attempts. Please wait a few minutes and try again." },
        { status: 429 }
      );
    }

    const body =
      await req.json();

    const items: PricedItemInput[] =
      Array.isArray(body.items) ? body.items : [];

    if (items.length === 0) {
      return Response.json(
        { error: "No items provided" },
        { status: 400 }
      );
    }

    // body.discountAmount is deliberately NOT read. Any client that still
    // sends it is ignored — the only discount input accepted is which coupon
    // to look up, resolved against Firestore below.
    const rawCode = typeof body.couponCode === "string" ? body.couponCode.trim() : "";
    const couponCode =
      rawCode && rawCode.length <= 50 ? rawCode.toUpperCase() : null;

    const priced = await computeOrderPricing(
      items,
      requester.uid,
      couponCode,
      body.redeemPoints === true
    );

    if (!priced.ok) {
      return Response.json({ error: priced.error }, { status: priced.status });
    }

    // This route only needs the amount to charge; the rest of the breakdown
    // (priced items, vendorIds, commission, earned points) is what the
    // server-authoritative order writer will consume in a later step.
    const finalAmount = priced.pricing.finalTotal;

    // Pay on Delivery (UPI Only): no prepaid capture, no Razorpay order —
    // just the server-verified exact amount the customer must pay at
    // delivery. The browser never gets to declare this number itself.
    if (body.paymentMethod === "PAY_ON_DELIVERY_UPI") {
      return Response.json({ paymentAmount: finalAmount });
    }

    // ---- ONLINE only, from here down ----
    const pointsToHold = priced.pricing.rewardValue;
    //
    // Delivery details are user input, not financial data, so they are read
    // from the request — but they are stored SERVER-SIDE now rather than
    // being carried back through the browser at finalisation time. Everything
    // monetary comes from `priced.pricing`, which the browser never touched.
    let customerName =
      typeof body.customerName === "string" ? body.customerName.trim() : "";
    let phone = typeof body.phone === "string" ? body.phone.trim() : "";
    let address = typeof body.address === "string" ? body.address.trim() : "";

    // The checkout sends the id of the customer's SAVED address: resolved
    // here from the customer's own address book (lib/orders/deliveryAddress)
    // BEFORE any points hold or Razorpay order exists, and its immutable
    // snapshot is stored on the payment intent — finalisation builds the
    // order from that copy, never from the (editable) address document.
    // Without an addressId (a checkout loaded before this change) the typed
    // fields are used exactly as before, with no validated delivery state.
    const addressIdInput = body.addressId;
    let deliveryAddress: DeliveryAddressSnapshot | null = null;
    if (addressIdInput !== undefined && addressIdInput !== null) {
      if (typeof addressIdInput !== "string" || !ADDRESS_ID_PATTERN.test(addressIdInput)) {
        return Response.json({ error: "Please choose a delivery address." }, { status: 400 });
      }
      const resolved = await resolveDeliveryAddress(getAdminDb(), requester, addressIdInput);
      if (!resolved.ok) {
        return Response.json({ error: resolved.error }, { status: resolved.status });
      }
      deliveryAddress = resolved.address;
      customerName = deliveryAddress.fullName;
      phone = deliveryAddress.phone;
      address = deliveryAddress.formatted;
    }

    if (!customerName || !address) {
      return Response.json({ error: "Fill all checkout fields" }, { status: 400 });
    }

    if (!/^\d{10}$/.test(phone)) {
      return Response.json(
        { error: "Enter valid 10 digit phone number" },
        { status: 400 }
      );
    }

    // Preview must never touch the LIVE Razorpay account — fail closed before
    // any Razorpay client is constructed if a Preview was given a non-test key.
    assertRazorpayTestKeyInPreview();

    const razorpay =
      new Razorpay({

        key_id:
          process.env
            .RAZORPAY_KEY_ID!,

        key_secret:
          process.env
            .RAZORPAY_KEY_SECRET!

      });

    const options = {

      amount:
        finalAmount * 100,

      currency:"INR",

      receipt:
        "receipt_" +
        Math.random(),

      // Retrievable during verification so payment amount — and now the
      // customer who initiated it — can be cross-checked against what
      // was actually ordered.
      notes: {
        expectedAmount: String(finalAmount * 100),
        verifiedUid: requester.uid,
      },

    };

    // Reserve the points this payment will spend BEFORE the Razorpay order
    // exists, so a second checkout cannot be priced against the same balance
    // (lib/rewards/pointsHold). Released below if payment cannot start.
    const db = getAdminDb();
    if (pointsToHold > 0) {
      const hold = await claimPointsHold(db, requester.uid, pointsToHold);
      if (!hold.ok) {
        return Response.json({ error: hold.error }, { status: hold.status });
      }
    }

    let order;
    try {
      order = await razorpay.orders.create(options);
    } catch (razorpayError) {
      if (pointsToHold > 0) await releasePointsHold(db, requester.uid).catch(() => {});
      throw razorpayError;
    }
    if (pointsToHold > 0) {
      await bindPointsHold(db, requester.uid, order.id).catch((e) =>
        console.error("create-order: failed to bind points hold:", e)
      );
    }

    // The authoritative order intent, keyed by the Razorpay order id.
    //
    // This is what makes a server-authoritative ONLINE order possible at all:
    // at finalisation the browser sends only payment identifiers, and both
    // the callback route and the webhook read the priced order from here. The
    // webhook in particular has no session and no cart — without this record
    // it could verify a payment but would have nothing to build an order
    // from, so a customer whose browser died after capture could not be
    // reconciled.
    //
    // The pricing snapshot is stored rather than re-derived at finalisation
    // on purpose: it is exactly what the Razorpay charge amount was computed
    // from, so a product price edited in between cannot produce an order
    // whose total disagrees with what the card was debited.
    //
    // Written with the Admin SDK into a collection no client rule matches, so
    // firestore.rules' default-deny already covers it.
    try {
      await getAdminDb()
        .collection("paymentIntents")
        .doc(order.id)
        .set({
          uid: requester.uid,
          email: requester.email,
          pricing: priced.pricing,
          // Stage 5A: each Combo line's items with their opaque item ids, from
          // the same product read as pricing (computeOrderPricing). Kept OFF
          // pricing.items so it never reaches the order; this collection is
          // server-only. Copied to orderComboItemsPrivate when the order is
          // created (lib/onlineOrder.ts). Absent for a single-product cart.
          ...(priced.comboItems.length > 0 ? { [INTENT_COMBO_ITEMS_FIELD]: priced.comboItems } : {}),
          customerName,
          phone,
          address,
          ...(deliveryAddress ? { deliveryAddress } : {}),
          couponCode,
          redeemPoints: pointsToHold > 0,
          expectedAmountPaise: finalAmount * 100,
          razorpayOrderId: order.id,
          status: "created",
          createdAt: Timestamp.now(),
        });
    } catch (error) {
      // Without the intent, finalisation has nothing to build an order from,
      // so this must fail BEFORE the customer is shown the payment modal
      // rather than after their money is taken.
      console.error("create-order: failed to persist payment intent:", error);
      if (pointsToHold > 0) await releasePointsHold(db, requester.uid).catch(() => {});
      return Response.json(
        { error: "Couldn't start payment. Please try again." },
        { status: 500 }
      );
    }

    return Response.json(order);

  } catch (err) {
    // Unexpected failure. Two things were wrong with what stood here:
    // Response.json() was called with no init, so Next.js returned 200 and any
    // caller checking response.ok saw success; and the body echoed err.message
    // straight to the browser, which leaked internal text — lib/firebaseAdmin's
    // "FIREBASE_SERVICE_ACCOUNT_KEY is not set..." among others.
    //
    // The Razorpay SDK made the missing status more than cosmetic. Its
    // normalizeError (node_modules/razorpay/dist/api.js) throws a plain object
    // rather than an Error, so err.message was undefined, JSON.stringify
    // dropped the key, and the client's `!response.ok || data.error` guard
    // passed on an empty 200 body — checkout carried on and opened the payment
    // modal with an undefined order_id instead of reporting the failure.
    //
    // Detail goes to the server log only, matching finalize-online-order and
    // the webhook.
    console.error("create-order: unexpected failure:", err);
    return Response.json(
      { error: "Something went wrong while starting payment. Please try again." },
      { status: 500 }
    );
  }

}
