"use client";

import { lineReturnDays } from "@/lib/returnEligibility";
import OrderLineSetContents from "@/components/orders/OrderLineSetContents";
import { setPresentationOf, setQuantityText } from "@/lib/storefront/setPresentation";
import { useEffect, useRef, useState } from "react";
import {
  doc,
  getDoc,
  collection,
  query,
  where,
  getDocs,
  addDoc,
  serverTimestamp,
} from "firebase/firestore";
import { onAuthStateChanged } from "firebase/auth";
import Link from "next/link";
import { useRouter, useParams } from "next/navigation";
import { auth, db } from "@/lib/firebase";
import { PAY_ON_DELIVERY_UPI } from "@/lib/upiPayment";
import { ORDER_STEPS, TOTAL_STEPS, getStep } from "@/lib/orderTracking";
import { customerStatusLabel } from "@/lib/orderTracking";
import { customerDeliveryEstimate, formatEstimateDate } from "@/lib/deliveryEstimate";
import {
  isTerminal,
  itemKeyForOrderIndex,
  itemRequestEligibility,
  statusLabel,
  statusTone,
  type ItemRequestType,
} from "@/lib/itemRequests";
import DeliveryOtpNotice from "@/components/DeliveryOtpNotice";
import { mapsSearchUrl } from "@/lib/maps";
import { customerLoginUrl } from "@/lib/authRedirect";
import LoadErrorState from "@/components/LoadErrorState";
import { INVOICE_LINK_LABEL, isInvoiceAvailable } from "@/lib/invoiceAvailability";
import { requestSellerChat } from "@/lib/account/contactSeller";
import ProductImage from "@/components/ProductImage";

// Display-only — the underlying paymentStatus values themselves
// (Pending/AwaitingVerification/Paid) are unchanged; this just avoids
// showing the internal "AwaitingVerification" wording to customers.
const PAYMENT_STATUS_LABELS: Record<string, string> = {
  Pending: "Pending",
  AwaitingVerification: "Awaiting Verification",
  Paid: "Paid",
};

// Badge colours for a return/replace request status, by its tone.
const REQUEST_BADGE_TONE: Record<string, string> = {
  ok: "bg-green-100 text-green-800 border-green-300",
  bad: "bg-red-100 text-red-700 border-red-300",
  running: "bg-blue-100 text-blue-800 border-blue-300",
  idle: "bg-amber-100 text-amber-800 border-amber-300",
};

export default function OrderDetailsPage() {
  const router = useRouter();
  const params = useParams();
  const orderId = params.id as string;
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  // Set when checkout just placed this order (?placed=cod|online|already). Only a
  // display hint — the order data shown comes from the order itself.
  const [placed, setPlaced] = useState<string | null>(null);
  useEffect(() => {
    const value = new URLSearchParams(window.location.search).get("placed");
    if (value === "cod" || value === "online" || value === "already") setPlaced(value);
  }, []);
  const dismissPlaced = () => {
    setPlaced(null);
    window.history.replaceState(null, "", window.location.pathname);
  };
  const [order, setOrder] = useState<any>(null);

  // Per-item fulfilment. Item status lives in sellerOrders, which customers
  // cannot read (those records carry seller earnings), so it comes from
  // /api/order-fulfilment — a projection that verifies order ownership and
  // returns product + quantity + status only.
  const [itemStatuses, setItemStatuses] = useState<
    {
      productId: string | null;
      itemKey: string | null;
      qty: number;
      status: string;
      deliveredAt: string | null;
    }[]
  >([]);

  // The customer's return/replace requests for this order, keyed by itemKey,
  // so each product line can show its request status instead of offering a
  // duplicate action. Readable by the owner (firestore.rules: userId == uid).
  const [itemRequests, setItemRequests] = useState<
    Record<string, { type: ItemRequestType; status: string }>
  >({});

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (user) => {
      if (!user) {
        alert("Please login first");
        router.push(customerLoginUrl());
        return;
      }
      setLoadError(null);
      try {
        const ref = doc(db, "orders", orderId);
        const snap = await getDoc(ref);
        if (!snap.exists()) {
          alert("Order not found");
          router.push("/orders");
          return;
        }

        const data: any = { id: snap.id, ...snap.data() };
        // Ownership is the account's UID (the same field the orders list queries
        // and firestore.rules enforce). Comparing userEmail as well wrongly
        // bounced the owner whenever the order's email was empty or differed.
        const allowed = data.userId === user.uid;

        if (!allowed) {
          router.push("/orders");
          return;
        }

        setOrder(data);

        try {
          const token = await user.getIdToken();
          const response = await fetch("/api/order-fulfilment", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ orderId }),
          });

          if (response.ok) {
            const payload = await response.json();
            setItemStatuses(payload.items || []);
          }
        } catch (fulfilmentError) {
          // Tracking detail is additive — the page still works without it.
          console.error("Fulfilment status unavailable:", fulfilmentError);
        }

        // Existing return/replace requests for this order, keyed by itemKey.
        try {
          const rq = await getDocs(
            query(
              collection(db, "itemRequests"),
              where("userId", "==", user.uid)
            )
          );
          const map: Record<string, { type: ItemRequestType; status: string }> =
            {};
          rq.docs.forEach((d) => {
            const r = d.data() as {
              orderId?: string;
              itemKey?: string;
              type?: ItemRequestType;
              status?: string;
            };
            if (r.orderId === orderId && r.itemKey) {
              map[r.itemKey] = {
                type: r.type === "replace" ? "replace" : "return",
                status: r.status || "REQUESTED",
              };
            }
          });
          setItemRequests(map);
        } catch (requestsError) {
          console.error("Return/replace requests unavailable:", requestsError);
        }
      } catch (err) {
        // A failed read used to leave order === null and render a BLANK page.
        console.error("Order page error:", err);
        setLoadError("We couldn't load this order. Please try again.");
      } finally {
        setLoading(false);
      }
    });

    return () => unsub();
  }, [orderId, router, reloadKey]);
  // Contact Seller is server-authorized: the API verifies (from the ID token)
  // that the caller OWNS this order, then finds/creates the chat with the Admin
  // SDK. The client no longer queries the chats collection directly (a customer
  // query by orderId+sellerId can't satisfy the participant-based read rule, so
  // Firestore denied it with "Missing or insufficient permissions").
  const openSellerChat = async () => {
    if (!order?.items?.length) return;

    const result = await requestSellerChat(order.id);
    if (result.ok) {
      router.push(`/chat/${result.chatId}`);
    } else if (result.loginRequired) {
      router.push(customerLoginUrl());
    } else {
      alert(result.message);
    }
  };

  // getStep() and the labels now live in lib/orderTracking.ts, shared with
  // app/orders and app/track-order. They were duplicated per page and had
  // already drifted apart; one definition prevents that recurring.
  const steps = ORDER_STEPS;

  // Same server-authoritative cancellation the orders list uses — the request
  // shape, confirmation, error handling and success behaviour are identical.
  // /api/cancel-order re-reads the order, authorizes the caller against it and
  // performs status + stock/sales + reward reversal + coupon release in one
  // Admin SDK transaction, so there is no cancellation logic to duplicate here
  // and none is added.
  // Ref + state: the ref closes the window before React re-renders the disabled
  // button, the state disables it and shows "Cancelling…".
  const cancellingRef = useRef(false);
  const [cancelling, setCancelling] = useState(false);

  const cancelOrder = async () => {
    if (cancellingRef.current) return;
    if (!confirm("Cancel this order?")) return;

    cancellingRef.current = true;
    setCancelling(true);
    try {
      const currentUser = auth.currentUser;

      if (!currentUser) {
        alert("Please login first");
        router.push(customerLoginUrl());
        return;
      }

      const idToken = await currentUser.getIdToken();

      const response = await fetch("/api/cancel-order", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ orderId }),
      });

      const data = await response.json();

      if (!response.ok) {
        alert(data?.error || "Couldn't cancel this order.");
        return;
      }

      // The cancellation is committed. Show what was actually PERSISTED (a paid
      // online order now carries refundStatus / refundAmountDue, which the
      // existing refund notice below renders) — re-read it rather than guessing
      // refund state client-side. If that read fails the cancel still stands, so
      // fall back to marking it cancelled and tell the customer to refresh for
      // refund details.
      try {
        const fresh = await getDoc(doc(db, "orders", orderId));
        if (fresh.exists()) {
          setOrder({ id: fresh.id, ...fresh.data() });
        } else {
          setOrder((prev: any) => ({ ...prev, status: "Cancelled" }));
        }
      } catch (refreshError) {
        console.error("Order refresh after cancel failed:", refreshError);
        setOrder((prev: any) => ({ ...prev, status: "Cancelled" }));
        alert("Your order was cancelled. Refresh this page to see the latest refund details.");
      }
    } catch (error) {
      console.error("Cancel Error:", error);
      alert("Couldn't cancel this order.");
    } finally {
      cancellingRef.current = false;
      setCancelling(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center">
        <div className="animate-spin rounded-full h-12 w-12 border-4 border-green-600 border-t-transparent"></div>
        <p className="mt-5 font-semibold">Loading your order...</p>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="max-w-3xl mx-auto px-5 py-16 space-y-4 text-center">
        <LoadErrorState
          message={loadError}
          onRetry={() => {
            setLoading(true);
            setReloadKey((k) => k + 1);
          }}
        />
        <Link href="/orders" className="inline-block text-sm font-medium text-gray-600 hover:text-gray-900">
          ← Back to My Orders
        </Link>
      </div>
    );
  }

  if (!order) return null;

  // Same delivery/drop address already shown as plain text under Customer
  // Details (order.address, set once at checkout — see app/api/place-order).
  // Never geocoded, no coordinates stored; null when blank so no maps link
  // is ever rendered for a guessed destination.
  const deliveryMapsUrl = mapsSearchUrl(order.address);

  return (
    <section className="bg-gray-50 min-h-screen py-10">
      <div className="max-w-6xl mx-auto px-5">
        {placed && (
          <div role="status" className="mb-8 rounded-3xl border border-green-200 bg-green-50 p-6 text-green-900">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-2xl font-bold">
                  {placed === "already" ? "This order was already placed" : "🎉 Your order is confirmed!"}
                </h2>
                <p className="mt-2">
                  Order number:{" "}
                  <strong>{order.orderNumber || String(order.id).slice(0, 8)}</strong>
                </p>
                {placed === "cod" && (
                  <p className="mt-2">
                    Pay on Delivery (UPI only): please pay the exact amount of{" "}
                    <strong>₹{Number(order.finalTotal || order.total || 0).toLocaleString("en-IN")}</strong> by UPI when your
                    order arrives. Cash is not accepted.
                  </p>
                )}
                {placed === "online" && (
                  <p className="mt-2">Payment received. You can follow your order below.</p>
                )}
              </div>
              <button
                type="button"
                onClick={dismissPlaced}
                aria-label="Dismiss confirmation"
                className="rounded-full px-3 py-1 text-xl leading-none text-green-800 hover:bg-green-100"
              >
                ×
              </button>
            </div>
          </div>
        )}
        {/* HEADER */}
        <div className="flex items-center justify-between mb-8">
          <div>
            <h1 className="text-4xl font-bold">Order Details</h1>
            <p className="text-gray-500 mt-2">Order #{order.orderNumber || order.id.slice(0, 8)}</p>
          </div>
          <Link
            href="/orders"
            className="px-5 py-3 rounded-xl bg-gray-800 text-white hover:bg-black"
          >
            ← Back to Orders
          </Link>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* LEFT: CUSTOMER */}
          <div className="lg:col-span-2 bg-white rounded-3xl shadow border p-8">
            <h2 className="text-2xl font-bold mb-6">Customer Details</h2>
            <div className="space-y-3">
              <p><strong>Name:</strong> {order.customerName}</p>
              <p><strong>Email:</strong> {order.userEmail}</p>
              <p><strong>Phone:</strong> {order.phone}</p>
              <p><strong>Customer ID:</strong> {order.userId?.slice(0, 8)}</p>
              <p><strong>Address:</strong> {order.address}</p>
              <p>
                <strong>Ordered On:</strong>{" "}
                {order.createdAt?.seconds
                  ? new Date(
                      order.createdAt.seconds * 1000
                    ).toLocaleString()
                  : "-"}
              </p>
            </div>
          </div>

          {/* RIGHT: PAYMENT */}
          <div className="bg-white rounded-3xl shadow border p-8">
            <h2 className="text-2xl font-bold mb-6">Payment Summary</h2>
            <div className="space-y-4">
              <div className="flex justify-between">
                <span>Total</span>
                <span className="font-bold text-green-700">
                  ₹{(order.finalTotal || order.total)?.toLocaleString("en-IN")}
                </span>
              </div>

              <div className="flex justify-between">
                <span>Method</span>
                <span>
                  {order.paymentMethod === PAY_ON_DELIVERY_UPI
                    ? "Pay on Delivery (UPI Only)"
                    : order.paymentMethod}
                </span>
              </div>

              <div className="flex justify-between">
                <span>Payment Status</span>
                <span
                  className={`font-semibold ${
                    order.paymentStatus === "Paid"
                      ? "text-green-600"
                      : "text-orange-600"
                  }`}
                >
                  {PAYMENT_STATUS_LABELS[order.paymentStatus] || order.paymentStatus}
                </span>
              </div>

              {order.paymentMethod === PAY_ON_DELIVERY_UPI && (
                <div className="flex justify-between">
                  <span>Amount to Pay</span>
                  <span className="font-bold text-green-700">
                    ₹{(order.paymentAmount || 0).toLocaleString("en-IN")}
                  </span>
                </div>
              )}

              <div className="flex justify-between">
                <span>Items</span>
                <span>{order.items?.length || 0}</span>
              </div>

              <div className="flex justify-between">
                <span>Order Status</span>
                <span
                  className={`font-semibold ${
                    order.status === "Delivered"
                      ? "text-green-600"
                      : order.status === "Cancelled" ||
                        order.status === "Delivery Failed"
                      ? "text-red-600"
                      : "text-blue-600"
                  }`}
                >
                  {customerStatusLabel(order.status)}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Delivery OTP notice — visible only while a shipment is out for
            delivery. Shows a "code sent" message + Resend; never the code. */}
        <DeliveryOtpNotice orderId={orderId} />

        {/* CANCEL — same Pending-only condition the orders list uses, so a
            customer can cancel from the page they opened to look at the order
            instead of having to navigate back to the list. */}
        {order.status === "Pending" && (
          <div className="mt-8 bg-white rounded-3xl shadow border p-6">
            <button
              onClick={cancelOrder}
              disabled={cancelling}
              className="w-full h-12 rounded-xl bg-red-600 hover:bg-red-700 disabled:opacity-60 disabled:cursor-not-allowed transition text-white font-semibold"
            >
              {cancelling ? "Cancelling…" : "❌ Cancel Order"}
            </button>
          </div>
        )}

        {/* TRACKING (or cancelled notice) */}
        {order.status === "Cancelled" ? (
          <div className="mt-8 bg-red-50 border border-red-200 rounded-3xl p-8">
            <h2 className="text-2xl font-bold text-red-700">
              ❌ Order Cancelled
            </h2>
            <p className="mt-3 text-gray-700">This order has been cancelled.</p>
          </div>
        ) : order.status === "Delivery Failed" ? (
          <div className="mt-8 bg-orange-50 border border-orange-200 rounded-3xl p-8">
            <h2 className="text-2xl font-bold text-orange-700">
              ⚠️ Delivery Attempt Failed
            </h2>
            <p className="mt-3 text-gray-700">
              We couldn&apos;t deliver your order. Our delivery partner will retry soon.
            </p>
          </div>
        ) : (
          <div className="mt-8 bg-white rounded-3xl shadow border p-8">
            <h2 className="text-2xl font-bold mb-8">🚚 Order Tracking</h2>
            <div className="flex items-center justify-between overflow-x-auto">
              {steps.map((step, index) => (
                <div
                  key={index}
                  className="flex items-center flex-1 min-w-[120px]"
                >
                  <div className="flex flex-col items-center">
                    <div
                      className={`w-12 h-12 rounded-full flex items-center justify-center text-white font-bold ${
                        getStep(order.status) >= index + 1
                          ? "bg-green-600"
                          : "bg-gray-300"
                      }`}
                    >
                      {index + 1}
                    </div>
                    <p className="mt-3 text-sm text-center">{step}</p>
                  </div>
                  {index < steps.length - 1 && (
                    <div
                      className={`flex-1 h-1 mx-3 rounded-full ${
                        getStep(order.status) > index + 1
                          ? "bg-green-600"
                          : "bg-gray-300"
                      }`}
                    />
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
        {/* DELIVERY PROGRESS */}

<div className="mt-8 bg-gradient-to-r from-green-600 to-blue-600 text-white rounded-3xl p-8">

  <h2 className="text-2xl font-bold">
    📦 Delivery Progress
  </h2>

  <p className="mt-4 text-lg">
    Current Status:
    <span className="font-bold ml-2">
      {customerStatusLabel(order.status)}
    </span>
  </p>

  <div className="mt-6 w-full bg-white/20 rounded-full h-4">

    <div
      className="bg-white h-4 rounded-full transition-all duration-500"
      style={{
        width: `${(getStep(order.status) / TOTAL_STEPS) * 100}%`,
      }}
    />

  </div>

  <p className="mt-4 text-sm opacity-90">
    Your order is moving through our delivery process.
  </p>

</div>

        {/* DELIVERY DETAILS */}
        <div className="mt-8 bg-white rounded-3xl shadow border p-8">
          <h2 className="text-2xl font-bold mb-6">📦 Delivery Details</h2>
          {/* Delivery date from the real SLA / recorded dates only
              (lib/deliveryEstimate.ts) — never an invented "+N days". */}
          {(() => {
            const estimate = customerDeliveryEstimate(order);
            if (estimate.kind === "none" || estimate.kind === "delivered") return null;
            return (
              <div className="mb-4 flex flex-wrap justify-between gap-2">
                <span>{estimate.label}</span>
                <span className="text-right">
                  {estimate.date && (
                    <span className="block font-semibold">{formatEstimateDate(estimate.date)}</span>
                  )}
                  <span className="block text-sm text-gray-500">{estimate.note}</span>
                </span>
              </div>
            );
          })()}
          {order.courierPartner ||
          order.courierName ||
          order.trackingNumber ? (
            <div className="space-y-4">
              {(order.courierPartner || order.courierName) && (
                <div className="flex justify-between">
                  <span>Courier Partner</span>
                  <span className="font-semibold">{order.courierPartner || order.courierName}</span>
                </div>
              )}
              {order.trackingNumber && (
                <div className="flex justify-between items-center">
                  <span>Tracking Number</span>
                  <span className="font-semibold">{order.trackingNumber}</span>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center py-10">
              <div className="text-4xl mb-4">🚚</div>
              <p className="text-lg font-medium text-gray-700">
                Delivery partner has not been assigned yet.
              </p>
              <p className="mt-2 text-sm text-gray-500">
                Tracking details will appear once your order is shipped.
              </p>
            </div>
          )}
        </div>

        {/* DELIVERY ADDRESS — the same drop address already shown under
            Customer Details, plus a plain Google Maps search link. No map
            widget, no live rider location, no ETA, no coordinates: just a
            navigation shortcut to an address already on the order. Hidden
            entirely when the address is blank rather than linking nowhere. */}
        {order.address && (
          <div className="mt-8 bg-white rounded-3xl shadow border p-8">
            <h2 className="text-2xl font-bold mb-4">📍 Delivery Address</h2>
            <p className="text-gray-700">{order.address}</p>
            {deliveryMapsUrl && (
              <a
                href={deliveryMapsUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-block mt-3 text-blue-600 font-semibold hover:underline"
              >
                View on Maps ↗
              </a>
            )}
          </div>
        )}

        {/* ACTION BUTTONS */}
        {isInvoiceAvailable(order.status) && (
          <Link
            href={`/invoice/${order.id}`}
            target="_blank"
            className="h-12 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold flex items-center justify-center"
          >
            {INVOICE_LINK_LABEL}
          </Link>
        )}

          <button
  onClick={openSellerChat}
  className="
    h-12
    rounded-xl
    bg-green-600
    hover:bg-green-700
    text-white
    font-semibold
    flex
    items-center
    justify-center
    w-full
  "
>
  💬 Contact Seller
</button>

          <Link
            href="/orders"
            className="h-12 rounded-xl bg-gray-800 hover:bg-black text-white font-semibold flex items-center justify-center"
          >
            ← Back to Orders
          </Link>

        {/* ORDERED PRODUCTS */}
        <div className="mt-8 bg-white rounded-3xl shadow border p-8">
          <h2 className="text-2xl font-bold mb-8">📦 Ordered Products</h2>
          <div className="space-y-6">
            {order.items?.map((item: any, index: number) => (
              <div
                key={index}
                className="border rounded-2xl p-5 flex flex-col md:flex-row gap-6 items-center hover:shadow-md transition"
              >
                <ProductImage
                  src={item.image}
                  alt={item.name}
                  className="w-28 h-28 rounded-2xl object-cover border"
                />

                <div className="flex-1">
                  <p className="text-gray-500 text-sm">
                    Category: {item.category || "-"}
                  </p>
                  <h3 className="text-xl font-bold">{item.name}</h3>

                  {/* Set / combo: the contents recorded on this order line (P2 snapshot). */}
                  <OrderLineSetContents line={item} />

                  {/* Each product tracked on its own. On a multi-seller order
                      these advance independently, so two lines can sit at
                      different stages. */}
                  {(() => {
                    // Prefer the stable itemKey; fall back to the
                    // productId-occurrence match for legacy records with no key.
                    const itemKey =
                      itemKeyForOrderIndex(order, index)?.itemKey ?? null;
                    const tracked =
                      (itemKey &&
                        itemStatuses.find((s) => s.itemKey === itemKey)) ||
                      itemStatuses.filter((s) => s.productId === item.id)[
                        order.items
                          .slice(0, index)
                          .filter(
                            (prev: { id?: string }) => prev.id === item.id
                          ).length
                      ];

                    if (!tracked) return null;

                    return (
                      <span
                        className={`inline-block mt-2 text-xs font-semibold px-3 py-1 rounded-full border ${
                          tracked.status === "Delivered"
                            ? "bg-green-100 text-green-800 border-green-300"
                            : "bg-blue-100 text-blue-800 border-blue-300"
                        }`}
                      >
                        {customerStatusLabel(tracked.status)}
                      </span>
                    );
                  })()}

                  <div className="mt-3 space-y-2 text-gray-600">
                    <p>
                      🏬 Seller:{" "}
                      <span className="font-semibold">
                        {item.vendorName || "-"}
                      </span>
                    </p>
                    <p>📦 Quantity: {setPresentationOf(item).isSet ? setQuantityText(setPresentationOf(item), Number(item.qty)) : item.qty}</p>
                    {/* Orders placed since variants became selectable carry the
                        full attribute map, covering dimensions size/color could
                        never express (Capacity, RAM, Storage, Processor,
                        Material, Pack Size). Older orders have only size/color
                        and still render through the fallback below. */}
                    {item.attributes &&
                    Object.keys(item.attributes).length > 0 ? (
                      Object.entries(item.attributes).map(
                        ([dimension, value]) => (
                          <p key={dimension}>
                            🔹 {dimension}: {String(value)}
                          </p>
                        )
                      )
                    ) : (
                      <>
                        {item.color && <p>🎨 Color: {item.color}</p>}
                        {item.size && <p>📏 Size: {item.size}</p>}
                      </>
                    )}
                  </div>

                  {/* Per-item return/replace. Shows the existing request status
                      when one exists (never a duplicate action), otherwise the
                      actions — but only when this specific line is eligible
                      (delivered + inside the window), judged from its own
                      fulfilment entry via the same rule the server enforces. */}
                  {(() => {
                    const itemKey =
                      itemKeyForOrderIndex(order, index)?.itemKey ?? null;
                    if (!itemKey) return null;

                    const existing = itemRequests[itemKey];
                    if (existing) {
                      const tone = statusTone(existing.status);
                      return (
                        <div className="mt-4 flex flex-wrap items-center gap-2">
                          <span
                            className={`text-xs font-semibold px-3 py-1 rounded-full border ${REQUEST_BADGE_TONE[tone]}`}
                          >
                            {existing.type === "replace"
                              ? "Replacement"
                              : "Return"}
                            : {statusLabel(existing.type, existing.status)}
                          </span>
                          {!isTerminal(existing.status) && (
                            <Link
                              href={`/returns?orderId=${order.id}&item=${index}&type=${existing.type}`}
                              className="text-xs font-semibold text-blue-600 underline"
                            >
                              Track
                            </Link>
                          )}
                        </div>
                      );
                    }

                    const entry = itemStatuses.find(
                      (s) => s.itemKey === itemKey
                    );
                    const eligible = entry
                      ? itemRequestEligibility(
                          { itemFulfilment: { [itemKey]: entry } },
                          itemKey,
                          new Date(),
                          lineReturnDays(item)
                        ).eligible
                      : false;
                    if (!eligible) return null;

                    return (
                      <div className="mt-4 flex flex-wrap gap-2">
                        <Link
                          href={`/returns?orderId=${order.id}&item=${index}&type=return`}
                          className="text-sm font-semibold px-4 py-2 rounded-xl border border-orange-300 text-orange-700 hover:bg-orange-50 transition"
                        >
                          Return Item
                        </Link>
                        <Link
                          href={`/returns?orderId=${order.id}&item=${index}&type=replace`}
                          className="text-sm font-semibold px-4 py-2 rounded-xl border border-blue-300 text-blue-700 hover:bg-blue-50 transition"
                        >
                          Replace Item
                        </Link>
                      </div>
                    );
                  })()}
                </div>

                <div className="text-right">
                  <p className="text-3xl font-bold text-green-700">
                    ₹{(item.price * item.qty).toLocaleString("en-IN")}
                  </p>
                  <p className="text-gray-500">Item Total</p>
                </div>
              </div>
            ))}
          </div>
        </div>
        {/* ORDER SUMMARY */}

<div className="mt-8 bg-white rounded-3xl shadow border p-8">

  <h2 className="text-2xl font-bold mb-6">
    💰 Order Summary
  </h2>

  <div className="space-y-4">

    <div className="flex justify-between">
      <span>Subtotal</span>
      <span>₹{order.total?.toLocaleString("en-IN")}</span>
    </div>

    <div className="flex justify-between">
      <span>Shipping</span>
      <span>₹{order.shippingCharge || 0}</span>
    </div>

    {Number(order.rewardValue) > 0 && (
      <div className="flex justify-between text-green-600">
        <span>YOMICO Reward Points used</span>
        <span>- ₹{Number(order.rewardValue).toLocaleString("en-IN")}</span>
      </div>
    )}

    <div className="flex justify-between font-bold text-xl border-t pt-4">
      <span>Total Paid</span>
      <span>
        ₹{(order.finalTotal || order.total)?.toLocaleString("en-IN")}
      </span>
    </div>

    {/* Refund status — read-only. Present only on a cancelled order whose
        payment was actually captured; absent on every other order, so
        nothing renders for the normal case. Wording stays honest about
        whether the money has actually been returned yet. */}
    {(order.refundStatus === "Required" || order.refundStatus === "Failed") && (
      <div className="border-t pt-4 text-sm">
        <p className="font-semibold text-amber-700">Refund pending</p>
        <p className="text-gray-600 mt-1">
          A refund of ₹
          {Number(order.refundAmountDue || 0).toLocaleString("en-IN")} is being
          arranged for this cancelled order. It has not been sent yet.
        </p>
      </div>
    )}

    {order.refundStatus === "Processing" && (
      <div className="border-t pt-4 text-sm">
        <p className="font-semibold text-orange-700">Refund in progress</p>
        <p className="text-gray-600 mt-1">
          Your refund of ₹
          {Number(order.refundAmountDue || 0).toLocaleString("en-IN")} has been
          initiated. It may take a short while to be completed.
        </p>
      </div>
    )}

    {order.refundStatus === "Refunded" && (
      <div className="border-t pt-4 text-sm">
        <p className="font-semibold text-green-700">Refunded</p>
        <p className="text-gray-600 mt-1">
          ₹{Number(order.refundedAmount || 0).toLocaleString("en-IN")} has been
          refunded
          {order.refundTransactionId
            ? ` · Ref: ${order.refundTransactionId}`
            : ""}
          .
        </p>
      </div>
    )}

  </div>

</div>

        {/* DELIVERY SUCCESS */}
        {order.status === "Delivered" && (
          <div className="mt-8 bg-green-50 border border-green-200 rounded-3xl p-8">
            <h2 className="text-2xl font-bold text-green-700">
              🎉 Order Delivered Successfully
            </h2>
            <p className="mt-3 text-gray-700">
              Thank you for shopping with YOMICO.
            </p>
            {/* Returns and replacements are now per item — each eligible
                product above carries its own Return / Replace action and, once
                requested, its own status. Eligibility is judged per item from
                that line's delivered date, so this section no longer offers a
                single order-wide return. */}
            <p className="mt-4 text-sm text-gray-600">
              Need to return or replace something? Use the{" "}
              <span className="font-semibold">Return Item</span> /{" "}
              <span className="font-semibold">Replace Item</span> button on the
              product above.
            </p>
          </div>
        )}
        </div>
      </section>
  );
}
