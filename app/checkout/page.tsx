"use client";

import { readJsonArray } from "@/lib/safeStorage";
import { clearCheckoutAfterOrder, removeFromCart } from "@/lib/cart";
import { payableTotal } from "@/lib/checkoutTotals";
import { redeemableValue } from "@/lib/rewards/redemption";
import { EMPTY_ADDRESS_FORM, validateAddressForm } from "@/lib/addressForm";
import LoadErrorState from "@/components/LoadErrorState";
import PaymentPending from "@/components/checkout/PaymentPending";
import {
  describeChecks,
  lineKey,
  mergeRefreshIntoCart,
  revalidateLines,
  ISSUE_LABEL,
  type LineCheck,
} from "@/lib/cartReconcile";
import {
  loadPendingPayment,
  savePendingPayment,
  type PendingPayment,
} from "@/lib/pendingPayment";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import ProductRecommendations from "@/components/ProductRecommendations";
import {
  collection,
  addDoc,
  doc,
  getDocs, getDoc,
  query,
  where,
  limit,
} from "firebase/firestore";
import { db, auth } from "@/lib/firebase";
import { onAuthStateChanged } from "firebase/auth";
import { useRouter } from "next/navigation";
import {
  FREE_SHIPPING_THRESHOLD as DEFAULT_FREE_SHIPPING_THRESHOLD,
  STANDARD_SHIPPING_CHARGE as DEFAULT_SHIPPING_FEE,
  calculateShippingCharge,
  getShippingSettings,
} from "@/lib/shipping";
import { PAY_ON_DELIVERY_UPI } from "@/lib/upiPayment";
import { isProductVisible } from "@/lib/products/visibility";
import { fetchSetPurchasable } from "@/lib/storefront/setAvailabilityClient";
import { evaluateCoupon } from "@/lib/coupons/couponRules";
import { customerLoginUrl } from "@/lib/authRedirect";
import { PRE_ORDER_DELIVERY_SHORT } from "@/lib/deliveryEstimate";
import ProductImage from "@/components/ProductImage";

// Business rule: pay-on-delivery orders are settled via UPI only at the
// moment of delivery — cash is never accepted. This is the stored
// paymentMethod value (not the display label below, which is a separate
// hardcoded string and unaffected by this); the seller-side "mark Paid on
// Delivered" check (app/seller/orders/[id]/page.tsx) tests `!== "ONLINE"`,
// not an exact match to this value, so it stays correct regardless.
const PAY_ON_DELIVERY_METHOD = PAY_ON_DELIVERY_UPI;

export default function CheckoutPage() {
  const router = useRouter();

  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  // Saved structured addresses (source of truth: the `addresses` collection).
  // `name`/`phone`/`address` above are derived from the SELECTED one and remain
  // the snapshot sent to the order — the existing order API contract is unchanged.
  type SavedAddress = {
    id: string;
    fullName?: string;
    phone?: string;
    addressLine1?: string;
    addressLine2?: string;
    landmark?: string;
    city?: string;
    state?: string;
    pincode?: string;
    type?: string;
    isDefault?: boolean;
  };
  const [savedAddresses, setSavedAddresses] = useState<SavedAddress[]>([]);
  const [selectedAddressId, setSelectedAddressId] = useState<string>("");
  // Live check of every checkout line against its product (price, stock,
  // availability). Submission is blocked unless it is "ok".
  const [lineCheck, setLineCheck] = useState<{
    status: "checking" | "ok" | "issues" | "error";
    issues: LineCheck[];
    notices: string[];
  }>({ status: "checking", issues: [], notices: [] });
  // A payment that succeeded but whose order could not be confirmed — replaces
  // the checkout entirely (lib/pendingPayment.ts).
  const [pending, setPending] = useState<PendingPayment | null>(null);
  // Delivery details come ONLY from the selected saved address. localStorage's
  // cached "user" is never an address source here (it can be stale, belong to a
  // previous order's recipient, or be missing entirely).
  const [addressStatus, setAddressStatus] = useState<"loading" | "ready" | "error">("loading");
  // `coupon` is only the text box. `appliedCode` is the code that was actually
  // validated and is the ONLY coupon ever sent to the server, so editing the box
  // can never leave a discount for one code attached to another.
  const [coupon, setCoupon] = useState("");
  const [appliedCode, setAppliedCode] = useState<string | null>(null);
  const [couponLoading, setCouponLoading] = useState(false);
  const couponRequestRef = useRef(false);
  const [shipping, setShipping] = useState(0);
  const [paymentMethod, setPaymentMethod] = useState(PAY_ON_DELIVERY_METHOD);
  const [discount, setDiscount] = useState(0);
  const couponApplied = appliedCode !== null;
  // Reward points, DISPLAY state only. Loaded from /api/account/reward-redemption
  // (the verified customer's real balance); the browser sends the server only a
  // yes/no flag, never a balance or an amount — the server re-derives both.
  const [rewards, setRewards] = useState<
    { status: "loading" } | { status: "error" } | { status: "ready"; eligible: boolean; balance: number; spendable: number }
  >({ status: "loading" });
  const [usePoints, setUsePoints] = useState(false);
  const [FREE_SHIPPING_THRESHOLD, setFreeShippingThreshold] = useState(
    DEFAULT_FREE_SHIPPING_THRESHOLD
  );
  const [SHIPPING_FEE, setShippingFee] = useState(DEFAULT_SHIPPING_FEE);

  // One key per COD attempt, held across retries so a resubmit after a
  // network failure reaches /api/place-order with the SAME key and resolves
  // to the same order document instead of creating a second one. Cleared
  // only once an order actually exists.
  const codIdempotencyKey = useRef<string | null>(null);

  // Guards against loading saved addresses more than once — onAuthStateChanged
  // can fire again (e.g. token refresh), and addresses must load exactly once,
  // only after Firebase Auth restoration confirms a signed-in user.
  const addressesLoadedRef = useRef(false);
  const checkoutSourceRef = useRef<string | null>(null);

  useEffect(() => {
    getShippingSettings().then((settings) => {
      setFreeShippingThreshold(settings.freeShippingThreshold);
      setShippingFee(settings.standardShippingCharge);
    });

    const storedItems = readJsonArray("checkoutItems");
    setItems(storedItems);
    // How this checkout was started ("buyNow" = one product, cart left alone).
    // Captured now so a later checkout in another tab can't change what this
    // order's cleanup clears.
    checkoutSourceRef.current = localStorage.getItem("checkoutSource");

    // Verify every line against its live product before the customer can pay.
    if (storedItems.length > 0) void reconcileLines(storedItems);
    else setLineCheck({ status: "ok", issues: [], notices: [] });


    // Reward balance must come from Firestore, not the cached localStorage
    // value — that's trivially editable client-side and was never actually
    // the real source of truth (see logic bug notes on redemption below).
    // Also the earliest point to catch a logged-out visitor — previously
    // they could fill out the whole form and even attempt payment before
    // being told to log in.
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (!user) {
        alert("Please login to checkout.");
        router.push(customerLoginUrl());
        return;
      }

      void loadRewards(user);

      // A payment that succeeded but is still awaiting order confirmation takes
      // over the page, so the same items can't be paid for a second time.
      setPending(loadPendingPayment(user.uid));

      // Firebase Auth is now restored and a user is known — load their saved
      // addresses exactly once (loadAddresses reads auth.currentUser, which is
      // this user). Running it here, not on mount, avoids the pre-auth null.
      if (!addressesLoadedRef.current) {
        addressesLoadedRef.current = true;
        void loadAddresses();
      }

    });

    return () => unsubscribe();
  }, []);

  async function loadRewards(user: { getIdToken: () => Promise<string> }) {
    try {
      const token = await user.getIdToken();
      const res = await fetch("/api/account/reward-redemption", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok || typeof data?.spendable !== "number") throw new Error("bad response");
      setRewards({
        status: "ready",
        eligible: data.eligible === true,
        balance: Number(data.balance) || 0,
        spendable: Number(data.spendable) || 0,
      });
    } catch {
      setRewards({ status: "error" });
    }
  }

  const total = items.reduce(
    (sum, item) => sum + item.price * item.qty,
    0
  );

  const finalAmount = total - discount;

  // Points the server would apply to this cart: eligibility, spendable balance,
  // merchandise-only cap and the ₹1 floor — the same pure rule it enforces
  // (lib/rewards/redemption). Presentation only; the server decides.
  const redeemablePoints =
    rewards.status === "ready"
      ? redeemableValue({
          eligible: rewards.eligible,
          spendable: rewards.spendable,
          subtotal: total,
          couponDiscount: discount,
          shipping,
        })
      : 0;
  const appliedPoints = usePoints ? redeemablePoints : 0;
  // Same rounding / ₹1 floor the server charges with (lib/checkoutTotals.ts).
  const grandTotal = payableTotal(total, discount + appliedPoints, shipping);
  // The coupon discount actually taken off the displayed payable, so the lines
  // add up to the rounded total with no fractional rupee.
  const displayedDiscount =
    discount > 0 ? Math.max(0, total + shipping - payableTotal(total, discount, shipping)) : 0;

  // Shipping + delivery date recompute whenever the amount changes, or once
  // the live settings values load in behind the defaults.
  useEffect(() => {
    // Shared with the cart and with lib/orderPricing.ts, so what is shown
    // here is what the server will actually charge. The base is the
    // pre-discount item subtotal, not finalAmount: a coupon must not claw
    // back the free delivery the cart already promised at that subtotal.
    setShipping(
      calculateShippingCharge(total, {
        freeShippingThreshold: FREE_SHIPPING_THRESHOLD,
        standardShippingCharge: SHIPPING_FEE,
      })
    );
  }, [total, finalAmount, FREE_SHIPPING_THRESHOLD, SHIPPING_FEE]);

  // Re-reads each line's product and reconciles the checkout with it: fresh
  // price / stock, quantity within stock, and unavailable lines identified. The
  // reconciled lines replace the displayed ones (and are saved back so a refresh
  // shows them); a normal-cart checkout also updates the cart itself (the same
  // race-safe merge the cart page uses) while a Buy Now checkout never touches
  // the cart. A failed read is "could not verify" — it blocks ordering with a
  // Retry rather than letting stale lines through.
  async function reconcileLines(
    lines: any[]
  ): Promise<{ ok: boolean; changed: boolean }> {
    setLineCheck((prev) => ({ ...prev, status: "checking" }));
    try {
      const checks = await revalidateLines(lines);
      const nextLines = checks.map((c) => c.line);
      const issues = checks.filter((c) => c.issue);
      const notices = describeChecks(checks.filter((c) => !c.issue));

      setItems(nextLines);
      localStorage.setItem("checkoutItems", JSON.stringify(nextLines));
      if (checkoutSourceRef.current !== "buyNow") mergeRefreshIntoCart(checks);

      setLineCheck({
        status: issues.length > 0 ? "issues" : "ok",
        issues,
        notices,
      });
      return { ok: issues.length === 0, changed: notices.length > 0 };
    } catch (error) {
      console.error("Checkout line check failed:", error);
      setLineCheck((prev) => ({ ...prev, status: "error" }));
      return { ok: false, changed: false };
    }
  }

  // Drops the lines that can't be bought (from this checkout and, for a normal
  // cart checkout, from the cart too — never the cart on a Buy Now).
  function removeUnavailableLines() {
    const blocked = new Set(lineCheck.issues.map((c) => lineKey(c.line)));
    const remaining = items.filter((item) => !blocked.has(lineKey(item)));
    if (checkoutSourceRef.current !== "buyNow") {
      for (const c of lineCheck.issues) {
        removeFromCart(c.line.id, c.line.size, c.line.color, c.line.variantId);
      }
    }
    setItems(remaining);
    localStorage.setItem("checkoutItems", JSON.stringify(remaining));
    setLineCheck((prev) => ({ ...prev, status: "ok", issues: [] }));
  }

  // Fresh re-verification right before an order/payment is started. Returns true
  // only if every line is purchasable AND nothing changed under the customer —
  // if something did change, the page is updated and this attempt stops so the
  // new total is seen before any money is committed.
  async function lineChecksPass(): Promise<boolean> {
    const result = await reconcileLines(items);
    if (!result.ok) {
      alert("Some items in your order can't be purchased. Please review the highlighted items.");
      return false;
    }
    if (result.changed) {
      alert("Some prices or quantities changed. Please review your updated total, then place your order again.");
      return false;
    }
    return true;
  }

  const applyCoupon = async () => {
    // Ref, not state: a second click in the same tick (before React re-renders
    // the disabled button) must not start a second request.
    if (couponRequestRef.current) return;

    if (couponApplied) {
      alert("Coupon already applied");
      return;
    }

    if (!auth.currentUser) {
      alert("Please login first.");
      router.push(customerLoginUrl());
      return;
    }

    const code = coupon.trim().toUpperCase();
    if (!code) {
      alert("Enter a coupon code.");
      return;
    }

    couponRequestRef.current = true;
    setCouponLoading(true);
    try {
      const q = query(
        collection(db, "coupons"),
        where("code", "==", code)
      );
      const snapshot = await getDocs(q);

      if (snapshot.empty) {
        alert("Invalid coupon");
        return;
      }

      // Coupons here have no built-in usage cap or per-user limit — check
      // this customer hasn't already redeemed this exact code before,
      // otherwise the same coupon could be reused on every order forever.
      const redemptionCheck = await getDocs(
        query(
          collection(db, "couponRedemptions"),
          where("userId", "==", auth.currentUser.uid),
          where("code", "==", code)
        )
      );

      if (!redemptionCheck.empty) {
        alert("You've already used this coupon.");
        return;
      }

      // Preview with the same evaluator the server prices with
      // (lib/coupons/couponRules.ts), so the page never shows a discount the
      // order routes would refuse or price differently.
      const evaluated = evaluateCoupon(snapshot.docs[0].data(), total);
      if (!evaluated.ok) {
        alert(evaluated.message);
        return;
      }

      setDiscount(evaluated.discountAmount);
      setAppliedCode(code);
      alert(`${evaluated.percent}% discount applied`);
    } catch (error) {
      console.error(error);
      alert("Coupon check failed");
    } finally {
      couponRequestRef.current = false;
      setCouponLoading(false);
    }
  };

  // Clears the applied coupon completely: the code sent to the server, the
  // discount on screen, and the text box.
  const removeCoupon = () => {
    setAppliedCode(null);
    setDiscount(0);
    setCoupon("");
  };

  // Typing a different code than the one applied invalidates it immediately —
  // Apply must be pressed again before the new text counts.
  const onCouponChange = (value: string) => {
    setCoupon(value);
    if (appliedCode !== null && value.trim().toUpperCase() !== appliedCode) {
      setAppliedCode(null);
      setDiscount(0);
    }
  };
  // Flatten a structured address into the single string the order API expects.
  function flattenAddress(a: SavedAddress) {
    return [
      a.addressLine1,
      a.addressLine2,
      a.landmark,
      a.city,
      a.state,
      a.pincode,
    ]
      .filter(Boolean)
      .join(", ");
  }

  function selectAddress(id: string) {
    if (!savedAddresses.some((x) => x.id === id)) return;
    setSelectedAddressId(id);
  }

  // Loads ALL of the customer's saved addresses (single-field userEmail query —
  // no composite index) and preselects one: an address just added from checkout
  // (?newAddress=<id>), else the default, else the first. A failure is shown
  // (with Retry) — it never falls back to cached data.
  async function loadAddresses() {
    setAddressStatus("loading");
    try {
      const firebaseUser = auth.currentUser;
      if (!firebaseUser?.email) throw new Error("no signed-in email");

      const snapshot = await getDocs(
        query(collection(db, "addresses"), where("userEmail", "==", firebaseUser.email))
      );
      const list: SavedAddress[] = snapshot.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<SavedAddress, "id">),
      }));
      setSavedAddresses(list);
      setAddressStatus("ready");
      if (list.length === 0) {
        setSelectedAddressId("");
        return;
      }

      const paramId =
        typeof window !== "undefined"
          ? new URLSearchParams(window.location.search).get("newAddress")
          : null;
      const chosen =
        (paramId && list.find((a) => a.id === paramId)) ||
        list.find((a) => a.isDefault) ||
        list[0];

      setSelectedAddressId(chosen.id);
    } catch (error) {
      console.error(error);
      setSavedAddresses([]);
      setSelectedAddressId("");
      setAddressStatus("error");
    }
  }

  // The one address this order will ship to — null until addresses have loaded
  // and one is selected (or if the selection no longer exists).
  const selectedAddress =
    addressStatus === "ready"
      ? savedAddresses.find((a) => a.id === selectedAddressId) ?? null
      : null;

  // Same rules as the address form (10-digit phone, 6-digit pincode, required
  // fields). Null when the selected address can be shipped to.
  const selectedAddressProblem = selectedAddress
    ? validateAddressForm({
        ...EMPTY_ADDRESS_FORM,
        fullName: String(selectedAddress.fullName ?? ""),
        phone: String(selectedAddress.phone ?? ""),
        addressLine1: String(selectedAddress.addressLine1 ?? ""),
        addressLine2: String(selectedAddress.addressLine2 ?? ""),
        landmark: String(selectedAddress.landmark ?? ""),
        city: String(selectedAddress.city ?? ""),
        state: String(selectedAddress.state ?? ""),
        pincode: String(selectedAddress.pincode ?? ""),
      })
    : null;

  // Name / phone / address snapshot sent with the order — derived from the
  // selected saved address only.
  const deliveryName = (selectedAddress?.fullName ?? "").trim();
  const deliveryPhone = (selectedAddress?.phone ?? "").trim();
  const deliveryAddress = selectedAddress ? flattenAddress(selectedAddress) : "";
  const canSubmitOrder =
    items.length > 0 &&
    !!selectedAddress &&
    !selectedAddressProblem &&
    lineCheck.status === "ok";

  const loadRazorpayScript = () =>
    new Promise((resolve) => {
      const script = document.createElement("script");
      script.src = "https://checkout.razorpay.com/v1/checkout.js";
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.body.appendChild(script);
    });

  // Shared side-effects after an order document is created. Stock/sales are
  // NOT touched here — the server already committed them inside the same
  // transaction as the order: /api/place-order for Pay on Delivery,
  // lib/onlineOrder.ts for Razorpay. The coupon redemption record is claimed
  // the same way, so it is never written here; couponConflict just reports
  // whether that claim lost a race, for the admin notification below.
  const applyPostOrderEffects = async (
    firebaseUser: any,
    orderId: string,
    paymentStatus: string,
    // COD now goes through /api/place-order, which moves the reward balance
    // inside the same transaction as the order and writes the ledger rows
    // itself. Running the block below as well would credit twice.
    rewardsAlreadyApplied: boolean = false,
    // ONLINE orders are finalised server-side, and lib/onlineOrder.ts sends
    // the confirmation from there so the webhook path reaches the customer
    // too. Sending again from here would mean two emails per order.
    skipConfirmationEmail: boolean = false
  ) => {
      // Notifications moved SERVER-SIDE.
      //
      // This browser used to write the admin, seller and customer notifications
      // for every order. Doing so required firestore.rules to let any signed-in
      // client create role:"admin" documents, and the admin feed is the one
      // audience not scoped by userId -- so a customer could put arbitrary text
      // straight into an admin’s notification bell.
      //
      // Pay-on-delivery now emits them in app/api/place-order and ONLINE in
      // lib/onlineOrder.ts (which previously only did so when the webhook won
      // the finalisation race, and now covers both orders of it). Exactly one
      // set is still written per order.
      //
      // The stock-oversold and coupon-conflict admin alerts that also stood here
      // are covered by lib/onlineOrder.ts’s "Paid order needs review"
      // notification; the COD route refuses both conditions outright (409), so
      // neither can arise there.

    // Confirmation email (best-effort)
    if (!skipConfirmationEmail) try {
      const emailIdToken = await firebaseUser.getIdToken();
      await fetch("/api/send-order-email", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${emailIdToken}`,
        },
        body: JSON.stringify({
          customerName: deliveryName,
          orderId,
          total: grandTotal,
        }),
      });
    } catch (e) {
      console.error("Order email failed:", e);
    }

    // Reward points are SERVER-AUTHORITATIVE — nothing is written here.
    //
    // Both callers already pass rewardsAlreadyApplied = true, so the browser
    // transaction that used to live here was dead code in every live path;
    // it is removed rather than left as a second, competing reward mechanism.
    // It also computed `earnedPoints` itself and credited them immediately,
    // which contradicts the deferred rule the server implements.
    //
    // What replaces it, all with the Admin SDK:
    //   REDEEM  server-side at checkout: /api/place-order and
    //           /api/create-order take a redeemPoints flag and re-derive
    //           eligibility, balance and amount (lib/rewards/redemption).
    //   EARN    the order is stamped rewardPointsStatus: "pending"; points
    //           are credited only once it is delivered, paid and past its
    //           return window, by lib/rewardCreditServer via
    //           /api/credit-reward-points (and its cron), which writes the
    //           "Earned" ledger row.
    //
    // firestore.rules now forbids any client write to users.rewardPoints, so
    // re-adding a browser write here would simply be denied.

    // The shipping recipient is order/address data only. The cached "user" is the
    // ACCOUNT's identity (Navbar / AccountMenu read it), so it is deliberately not
    // touched here — a gift order to "Mom" must not rename the account.

    // couponRedemptions is claimed server-side, inside the order transaction
    // (/api/place-order for Pay on Delivery, lib/onlineOrder.ts for Razorpay),
    // before this function runs — writing it here too would create a second,
    // redundant record for the same order.

    clearCheckoutAfterOrder(checkoutSourceRef.current);
  };

  const validateForm = () => {
    if (lineCheck.status !== "ok") {
      alert(
        lineCheck.status === "checking"
          ? "We're still checking your items. Please wait a moment."
          : lineCheck.status === "error"
          ? "We couldn't verify your items. Please tap Retry first."
          : "Some items in your order can't be purchased. Please remove them to continue."
      );
      return false;
    }
    if (addressStatus === "loading") {
      alert("Your saved addresses are still loading. Please wait a moment.");
      return false;
    }
    if (addressStatus === "error") {
      alert("We couldn't load your saved addresses. Please tap Retry in the Delivery Address section.");
      return false;
    }
    if (!selectedAddress) {
      alert("Please select or add a valid delivery address.");
      return false;
    }
    if (selectedAddressProblem) {
      alert(
        `${selectedAddressProblem}\n\nThe selected address needs to be updated — tap "Edit this address", or choose or add another address.`
      );
      return false;
    }
    if (items.length === 0) {
      alert("Your checkout is empty. Add items from your cart to continue.");
      return false;
    }
    return true;
  };


  // The line re-check below is async, so a second click could otherwise start a
  // second attempt before `loading` renders; this ref closes that window. (The
  // COD idempotency key still guarantees one order if one ever slipped through.)
  const codSubmitting = useRef(false);
  const placeCODOrder = async () => {
    if (codSubmitting.current) return;
    codSubmitting.current = true;
    try {
      await placeCODOrderInner();
    } finally {
      codSubmitting.current = false;
    }
  };

  const placeCODOrderInner = async () => {
    if (!validateForm()) return;
    if (!(await lineChecksPass())) return;

    const firebaseUser = auth.currentUser;
    if (!firebaseUser) {
      alert("Please login again.");
      router.push(customerLoginUrl());
      return;
    }

    // Held across retries — see codIdempotencyKey. crypto.randomUUID is
    // available in every browser this app already targets.
    if (!codIdempotencyKey.current) {
      codIdempotencyKey.current = crypto.randomUUID().replace(/-/g, "");
    }

    setLoading(true);
    try {
      // Server-authoritative COD creation. The browser no longer builds the
      // order document, reserves stock, claims the coupon or moves reward
      // points — /api/place-order does all four in one Admin transaction,
      // pricing everything from live product/coupon/settings data.
      //
      // Stock, blocked-account and reward-balance checks now happen inside
      // that transaction against current state, so the pre-flight
      // validateStock() / Blocked reads this
      // function used to perform are redundant round trips. The route
      // returns the same message strings those checks used to show.
      const idToken = await firebaseUser.getIdToken();
      const response = await fetch("/api/place-order", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        // Order INTENT only. No price, total, discount, reward value,
        // shipping, commission or vendor id is sent — a tampered request
        // cannot influence what the customer is charged.
        body: JSON.stringify({
          items: items.map((item: any) => ({
            id: item.id,
            qty: item.qty,
            size: item.size || "",
            color: item.color || "",
            variantId: item.variantId,
          })),
          couponCode: appliedCode,
          // A yes/no flag only. The server checks eligibility, the live
          // balance and the amount itself.
          redeemPoints: appliedPoints > 0,
          paymentMethod: "PAY_ON_DELIVERY_UPI",
          // The SELECTED saved address: the server resolves it from this
          // customer's own address book and takes the delivery details from
          // it (the flattened fields below are ignored when it is present).
          addressId: selectedAddress?.id,
          customerName: deliveryName,
          phone: deliveryPhone,
          address: deliveryAddress,
          idempotencyKey: codIdempotencyKey.current,
        }),
      });

      const data = await response.json();

      if (!response.ok || data.error || !data.orderId) {
        alert(
          data.error ||
            "We couldn't place your order. You haven't been charged. Please review your details and try again, or contact support if it keeps happening."
        );
        return;
      }

      // The order exists now, so this attempt is finished — a later checkout
      // must start a fresh key.
      codIdempotencyKey.current = null;

      const paymentAmount = Number(data.paymentAmount || 0);

      // alreadyPlaced means the route matched this idempotency key to an
      // order that already exists — a double submit, or a retry after a lost
      // response. Re-running the post-order effects would send a second
      // confirmation email and duplicate the admin/seller/customer
      // notifications for one order, so they are skipped entirely.
      //
      // The cart is still cleared: it is local, idempotent, writes nothing to
      // Firestore, and leaving a placed order sitting in the cart is its own
      // bug.
      if (data.alreadyPlaced) {
        clearCheckoutAfterOrder(checkoutSourceRef.current);

        // The order page shows the confirmation (?placed=) with its number.
        window.location.href = `/orders/${encodeURIComponent(data.orderId)}?placed=already`;
        return;
      }

      // Notifications, the confirmation email and cart cleanup still run
      // here. Reward points are skipped: the route already moved the balance
      // and wrote the ledger rows atomically with the order.
      await applyPostOrderEffects(firebaseUser, data.orderId, "Pending", true);

      // Confirmation (number, amount to pay, View Order) is shown on the order
      // page itself rather than in a blocking alert.
      window.location.href = `/orders/${encodeURIComponent(data.orderId)}?placed=cod`;
    } catch (error) {
      console.error("Checkout Error:", error);
      // The request may have reached the server before the connection dropped, so
      // don't promise either outcome — point at My Orders and say retry is safe
      // (the same idempotency key is reused, so it cannot create a second order).
      alert(
        "We couldn't confirm whether your order was placed because the connection dropped.\n\n" +
          "Please check My Orders first. If it isn't there, tap Place Secure Order again — retrying is safe and won't create a duplicate."
      );
    } finally {
      setLoading(false);
    }
  };

  // Razorpay reported a successful payment but /api/finalize-online-order did not
  // confirm an order. Record that (lib/pendingPayment.ts) and take over the page
  // with the "payment received" screen. The checkout lines are removed from the
  // payable state; the cart itself is left for resolution to clear, because
  // nothing is confirmed yet. No payment is retried here.
  function handlePaymentUnconfirmed(rzp: any) {
    const uid = auth.currentUser?.uid;
    if (uid && rzp?.razorpay_order_id && rzp?.razorpay_payment_id && rzp?.razorpay_signature) {
      const marker: PendingPayment = {
        uid,
        razorpayOrderId: rzp.razorpay_order_id,
        razorpayPaymentId: rzp.razorpay_payment_id,
        razorpaySignature: rzp.razorpay_signature,
        source: checkoutSourceRef.current,
        at: Date.now(),
      };
      savePendingPayment(marker);
      setPending(marker);
    }
    localStorage.removeItem("checkoutItems");
    localStorage.removeItem("checkoutSource");
  }

  const startOnlinePayment = async (): Promise<boolean> => {
    // Set immediately, before any validation/network work, so a second
    // click can't re-enter this function while the first click is still
    // validating/creating the order — every exit path below must reset
    // this back to false, or the button gets stuck disabled.
    setLoading(true);

    if (!validateForm()) {
      setLoading(false);
      return false;
    }

    if (!(await lineChecksPass())) {
      setLoading(false);
      return false;
    }

    // Must check login BEFORE opening Razorpay, not after payment succeeds
    // — otherwise a session that expires mid-checkout lets Razorpay
    // capture real money with no order ever created and no way back to it.
    const payingUser = auth.currentUser;
    if (!payingUser) {
      alert("Please login again.");
      router.push(customerLoginUrl());
      setLoading(false);
      return false;
    }

    // Same reasoning as the login check above: a blocked customer can
    // still hold a live session, and Razorpay must never be opened for
    // one — Firestore rules would reject the order write after payment
    // already captured real money, with no order created to reconcile.
    const payingUserSnap = await getDoc(doc(db, "users", payingUser.uid));
    if (payingUserSnap.exists() && payingUserSnap.data().status === "Blocked") {
      alert("Your account has been blocked. Please contact support.");
      setLoading(false);
      return false;
    }

      if (!(await validateStock())) { setLoading(false); return false; }

    const res: any = await loadRazorpayScript();
    if (!res) {
      alert(
        "We couldn't load the secure payment window. Please check your connection and try again, or choose Pay on Delivery."
      );
      setLoading(false);
      return false;
    }

    if (!process.env.NEXT_PUBLIC_RAZORPAY_KEY) {
      // Configuration problem — logged for the team, not described to the customer.
      console.error("Online payment unavailable: NEXT_PUBLIC_RAZORPAY_KEY is not set.");
      alert(
        "Online payment isn't available right now. Please choose Pay on Delivery, or try again later."
      );
      setLoading(false);
      return false;
    }

    const idToken = await payingUser.getIdToken();

    const response = await fetch("/api/create-order", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken}`,
      },
      // Send what's in the cart, not a pre-computed total — the amount
      // actually charged is calculated server-side from real product
      // prices, not trusted from the browser. Same for the discounts: the
      // coupon code and a redeem flag, never the rupee value of either.
      body: JSON.stringify({
      items: items.map((item: any) => ({
        id: item.id,
        qty: item.qty,
        size: item.size || "",
        color: item.color || "",
        variantId: item.variantId,
      })),
        couponCode: appliedCode,
        redeemPoints: appliedPoints > 0,
        // Delivery details are user input, not money. The server stores them
        // with the priced intent so finalisation — and the webhook, which has
        // no session at all — can build the order without the browser
        // supplying anything financial afterwards. The selected saved
        // address is resolved and snapshotted on the server (the flattened
        // fields are ignored when addressId is present).
        addressId: selectedAddress?.id,
        customerName: deliveryName,
        phone: deliveryPhone,
        address: deliveryAddress,
      }),
    });
    const data = await response.json();

    if (!response.ok || data.error) {
      alert(data.error || "Couldn't start payment. Please try again.");
      setLoading(false);
      return false;
    }

    const options = {
      key: process.env.NEXT_PUBLIC_RAZORPAY_KEY,
      amount: data.amount,
      currency: data.currency,
      name: "YOMICO",
      description: "Marketplace Payment",
      order_id: data.id,
      handler: async function (rzp: any) {
        // Server-authoritative finalisation.
        //
        // This used to verify the payment, then reserve stock, then addDoc()
        // the whole order document straight from the browser — with prices,
        // totals, discounts, commission, sellerEarning and vendorIds all
        // taken from React state, a random document id, and four separate
        // writes that could half-complete after the card was charged.
        //
        // Now it sends the three Razorpay identifiers and nothing else. The
        // server re-verifies with Razorpay, loads the order intent it priced
        // and stored before this modal opened, and writes the order, stock,
        // coupon and reward changes in one transaction keyed on the payment
        // id — so a double callback, a refresh, or the webhook arriving first
        // all resolve to the same single order.
        setLoading(true);

        try {
          const finalizeIdToken = await payingUser.getIdToken();
          const finalizeResponse = await fetch("/api/finalize-online-order", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${finalizeIdToken}`,
            },
            // Payment identifiers ONLY. No amount, no totals, no discount,
            // no reward value, no commission, no vendor ids, no
            // paymentStatus — the server derives every one of those.
            body: JSON.stringify({
              razorpay_order_id: rzp.razorpay_order_id,
              razorpay_payment_id: rzp.razorpay_payment_id,
              razorpay_signature: rzp.razorpay_signature,
            }),
          });

          const finalizeData = await finalizeResponse.json();

          if (!finalizeResponse.ok || !finalizeData?.orderId) {
            // The payment succeeded but the order is not confirmed. The webhook
            // may still create it, so: never tell the customer to pay again, never
            // claim an order exists, and stop presenting these lines as payable.
            handlePaymentUnconfirmed(rzp);
            return;
          }

          const firebaseUser = auth.currentUser;

          // Notifications, the confirmation email and cart cleanup. Skipped
          // when the order already existed (webhook first, or a repeat
          // callback) so a retry cannot send a second confirmation email or
          // duplicate the notifications. Reward points are always skipped:
          // the server moved the balance inside the order transaction.
          if (firebaseUser && !finalizeData.alreadyPlaced) {
            await applyPostOrderEffects(
              firebaseUser,
              finalizeData.orderId,
              "Paid",
              true,
              // lib/onlineOrder.ts already sent the confirmation from the
              // server, so that the webhook path reaches the customer too.
              true
            );
          } else {
            clearCheckoutAfterOrder(checkoutSourceRef.current);
          }

          window.location.href = `/orders/${encodeURIComponent(finalizeData.orderId)}?placed=${
            finalizeData.alreadyPlaced ? "already" : "online"
          }`;
        } catch (error) {
          console.error("Checkout Error:", error);
          handlePaymentUnconfirmed(rzp);
        } finally {
          setLoading(false);
          onlineBusyRef.current = false;
        }
      },
      modal: {
        ondismiss: function () {
          setLoading(false);
          onlineBusyRef.current = false;
          // Free the points reserved for this unpaid attempt right away.
          if (appliedPoints > 0) {
            void payingUser
              .getIdToken()
              .then((token) =>
                fetch("/api/release-points-hold", {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
                  body: JSON.stringify({ razorpayOrderId: data.id }),
                })
              )
              .then(() => payingUser && loadRewards(payingUser))
              .catch(() => {});
          }
          alert("Payment cancelled — you haven't been charged. You can try again whenever you're ready.");
        },
      },
      theme: { color: "#16a34a" },
    };

    const paymentObject = new (window as any).Razorpay(options);
    paymentObject.open();
    return true;
  };

  // Wraps everything that runs BEFORE the Razorpay modal opens (blocked-account
  // read, stock check, script load, token, /api/create-order, response parse,
  // opening Razorpay). Any throw there — offline, a rejected Firestore read, a
  // non-JSON response — used to leave `loading` true, so the pay button stayed
  // disabled until a reload, with an unhandled rejection and no message. The
  // payment steps themselves are unchanged; once the modal is open the handler
  // below owns its own error handling and loading state.
  // Synchronous in-flight guard for the whole online attempt — from the click
  // until the payment window is dismissed or the payment handler finishes. State
  // (`loading`) alone can let several clicks in the same JS task through, and
  // every one of them would create its own payment intent. It is released on any
  // path where the Razorpay window never opened.
  const onlineBusyRef = useRef(false);

  const payNow = async () => {
    if (onlineBusyRef.current) return;
    onlineBusyRef.current = true;
    try {
      const opened = await startOnlinePayment();
      if (!opened) onlineBusyRef.current = false;
    } catch (error) {
      console.error("Pay Now failed before payment opened:", error);
      alert("Couldn't start payment. Please check your connection and try again.");
      setLoading(false);
      onlineBusyRef.current = false;
    }
  };
  const handlePlaceOrder = () => {
    if (paymentMethod === "ONLINE") payNow();
    else placeCODOrder();
  };
  // Cheap, read-only pre-flight check — good UX (fail fast before opening
  // Razorpay) but NOT the authoritative check, since a plain read-then-write
  // has a race window. The real commit happens server-side, in the order
  // transaction: /api/place-order (rejects on shortfall) for Pay on Delivery,
  // lib/onlineOrder.ts (records and flags, never rejects) for Razorpay.
  const validateStock = async () => {

  // Stock is held per product, but lib/cart.ts keys cart lines on
  // id + size + color — so one product ordered in two sizes is two lines
  // sharing an id. Comparing each line's qty against the product's stock
  // separately passed 3 + 3 of a product with 4 in stock, because neither
  // line alone exceeded it, and the customer only found out after
  // /api/create-order (or, on the Razorpay path, after paying).
  //
  // Aggregate per product first, matching what /api/place-order and
  // lib/onlineOrder.ts already do for the authoritative check.
  const requestedByProduct = new Map<string, number>();
  const lineCountByProduct = new Map<string, number>();
  const displayNameByProduct = new Map<string, string>();

  for (const item of items) {
    requestedByProduct.set(
      item.id,
      (requestedByProduct.get(item.id) || 0) + Number(item.qty || 0)
    );
    lineCountByProduct.set(
      item.id,
      (lineCountByProduct.get(item.id) || 0) + 1
    );
    if (!displayNameByProduct.has(item.id)) {
      displayNameByProduct.set(item.id, item.name);
    }
  }

  // One read per product rather than one per cart line.
  for (const [productId, requested] of requestedByProduct) {

    const name = displayNameByProduct.get(productId) || "This product";

    const snap = await getDoc(
      doc(db, "products", productId)
    );

    if (!snap.exists()) {
      alert(`${name} is no longer available.`);
      return false;
    }

    const product = snap.data();

    // Same publication rule the server enforces (lib/products/visibility.ts):
    // approved for sale AND active !== false. The legacy `approved` boolean is
    // deliberately NOT read — most existing products store approved:false.
    // UX only; the order routes re-check this server-side. A set is shown as
    // orderable only when the server reports the purchase gate ON.
    if (!isProductVisible(product, { setPurchasable: await fetchSetPurchasable() })) {
      alert(`${name} is currently unavailable.`);
      return false;
    }

    const available = product.stock ?? 0;

    if (available < requested) {
      // When several lines share this product the bare "only N left" reads as
      // wrong to a customer looking at two rows that each seem fine, so the
      // combined figure is spelled out. A single-line cart keeps the original
      // message unchanged.
      alert(
        (lineCountByProduct.get(productId) || 1) > 1
          ? `${name} has only ${available} item(s) left in stock, but your cart has ${requested} across ${lineCountByProduct.get(
              productId
            )} options.`
          : `${name} has only ${available} item(s) left in stock.`
      );
      return false;
    }

  }

  return true;

};

  if (pending) return <PaymentPending pending={pending} />;

  return (
    <section className="py-8 px-4 bg-gray-50 min-h-screen">
      <div className="max-w-6xl mx-auto">
  <div className="bg-gradient-to-r from-green-600 to-blue-600 rounded-3xl text-white p-8 mb-8">

  <h1 className="text-4xl font-bold">
    💳 Secure Checkout
  </h1>

  <p className="mt-2 text-lg opacity-90">
    Complete your purchase safely with YOMICO
  </p>

</div>      
        {/* CHECKOUT PROGRESS BAR */}
        <div className="flex items-center justify-center gap-2 sm:gap-4 mb-8">
          {[
            { label: "Cart", done: true },
            { label: "Address", done: false },
            { label: "Payment", done: false },
          ].map((s, i) => (
            <div key={s.label} className="flex items-center gap-2 sm:gap-4">
              <div className="flex flex-col items-center">
                <div
                  className={`w-12 h-12 rounded-full flex items-center justify-center font-bold text-sm ${
                    s.done || i === 1
                      ? "bg-green-600 text-white"
                      : "bg-gray-200 text-gray-500"
                  }`}
                >
                  {s.done ? "✓" : i + 1}
                </div>
                <span
                  className={`text-xs mt-1 ${
                    s.done || i === 1
                      ? "text-green-700 font-semibold"
                      : "text-gray-400"
                  }`}
                >
                  {s.label}
                </span>
              </div>
              {i < 2 && (
                <div
                  className={`w-10 sm:w-20 h-2 rounded-full ${
                    i === 0 ? "bg-green-600" : "bg-gray-200"
                  }`}
                />
              )}
            </div>
          ))}
        </div>

        {lineCheck.status === "ok" && items.length === 0 && (
          <div role="status" className="mb-6 rounded-2xl border border-gray-200 bg-white p-8 text-center">
            <div className="text-5xl mb-3">🛒</div>
            <h2 className="text-xl font-bold">Your checkout is empty</h2>
            <p className="mt-1 text-gray-500">
              There is nothing to pay for. Add items to your cart, or keep browsing.
            </p>
            <div className="mt-5 flex flex-wrap justify-center gap-3">
              <Link
                href="/cart"
                className="rounded-xl bg-green-600 px-6 py-3 font-semibold text-white hover:bg-green-700"
              >
                Go to Cart
              </Link>
              <Link
                href="/"
                className="rounded-xl border border-gray-300 px-6 py-3 font-semibold text-gray-700 hover:bg-gray-50"
              >
                Continue shopping
              </Link>
            </div>
          </div>
        )}
        {lineCheck.status === "checking" && items.length > 0 && (
          <p role="status" className="mb-6 text-center text-sm text-gray-500">
            Checking your items for the latest prices and availability…
          </p>
        )}
        {lineCheck.status === "error" && (
          <LoadErrorState
            className="mb-6"
            message="We couldn't verify your items right now, so you can't order yet. Please check your connection and try again."
            onRetry={() => void reconcileLines(items)}
          />
        )}
        {lineCheck.status === "issues" && (
          <div role="alert" className="mb-6 rounded-2xl border border-red-200 bg-red-50 p-5 text-sm text-red-700">
            <p className="font-semibold">Some items can&apos;t be purchased:</p>
            <ul className="mt-1 list-disc pl-5">
              {lineCheck.issues.map((c) => (
                <li key={lineKey(c.line)}>
                  {c.line.name}: {c.issue ? ISSUE_LABEL[c.issue] : ""}
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={removeUnavailableLines}
              className="mt-3 rounded-xl bg-red-600 hover:bg-red-700 text-white px-5 py-2 font-semibold"
            >
              Remove unavailable items
            </button>
          </div>
        )}
        {lineCheck.notices.length > 0 && (
          <div role="status" className="mb-6 rounded-2xl border border-amber-300 bg-amber-50 p-5 text-sm text-amber-800">
            <p className="font-semibold">Your order was updated:</p>
            <ul className="mt-1 list-disc pl-5">
              {lineCheck.notices.map((n, i) => (
                <li key={i}>{n}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
          {/* LEFT: ADDRESS + PAYMENT */}
          <div className="lg:col-span-2 space-y-6">
            {/* DELIVERY ADDRESS */}
            <div className="bg-white rounded-2xl shadow-sm p-6">
              <div className="flex justify-between items-center mb-6">

  <h2 className="text-2xl font-bold flex items-center gap-3">
    📍 Delivery Address
  </h2>

  <Link
    href="/addresses"
    className="text-green-600 font-semibold hover:underline"
  >
    Change Address
  </Link>

</div>
<p className="text-gray-500 mb-6">
Select a delivery address for this order.
</p>
              {addressStatus === "loading" ? (
                <div className="text-center text-gray-500 py-8">
                  Loading your saved addresses…
                </div>
              ) : addressStatus === "error" ? (
                <LoadErrorState
                  message="We couldn't load your saved addresses. Please check your connection and try again."
                  onRetry={() => void loadAddresses()}
                />
              ) : savedAddresses.length === 0 ? (
                <div className="text-center border border-dashed border-gray-300 rounded-2xl py-8 px-4">
                  <p className="text-gray-500 mb-4">
                    You have no saved addresses yet. Add a delivery address to place your order.
                  </p>
                  <Link
                    href="/addresses/add?returnTo=checkout"
                    className="inline-block bg-green-600 hover:bg-green-700 text-white px-6 py-3 rounded-xl font-semibold"
                  >
                    + Add New Address
                  </Link>
                </div>
              ) : (
                <div className="space-y-3">
                  {savedAddresses.map((a) => {
                    const selected = a.id === selectedAddressId;
                    return (
                      <label
                        key={a.id}
                        className={`flex gap-3 p-4 rounded-2xl border cursor-pointer transition ${
                          selected
                            ? "border-green-600 bg-green-50"
                            : "border-gray-200 hover:border-gray-300"
                        }`}
                      >
                        <input
                          type="radio"
                          name="checkout-address"
                          value={a.id}
                          checked={selected}
                          onChange={() => selectAddress(a.id)}
                          className="mt-1 accent-green-600 w-4 h-4 shrink-0"
                        />
                        <div className="min-w-0 text-sm">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-semibold">
                              {a.type || "Address"}
                            </span>
                            {a.isDefault && (
                              <span className="text-[11px] bg-green-100 text-green-700 px-2 py-0.5 rounded-full font-semibold">
                                DEFAULT
                              </span>
                            )}
                          </div>
                          <p className="font-medium text-gray-800 mt-1">
                            {a.fullName}
                          </p>
                          <p className="text-gray-600">{a.phone}</p>
                          <p className="text-gray-600 break-words">
                            {[a.addressLine1, a.addressLine2, a.landmark]
                              .filter(Boolean)
                              .join(", ")}
                          </p>
                          <p className="text-gray-600">
                            {[a.city, a.state].filter(Boolean).join(", ")}
                            {a.pincode ? ` - ${a.pincode}` : ""}
                          </p>
                        </div>
                      </label>
                    );
                  })}

                  {selectedAddress && selectedAddressProblem && (
                    <div role="alert" className="rounded-2xl border border-amber-300 bg-amber-50 p-4 text-sm text-amber-800">
                      <p className="font-semibold">This address needs to be updated.</p>
                      <p className="mt-1">{selectedAddressProblem}</p>
                      <Link
                        href={`/addresses/edit/${selectedAddress.id}`}
                        className="inline-block mt-2 font-semibold text-green-700 hover:underline"
                      >
                        Edit this address
                      </Link>
                    </div>
                  )}
                  <Link
                    href="/addresses/add?returnTo=checkout"
                    className="inline-block text-green-700 font-semibold hover:underline mt-1"
                  >
                    + Add New Address
                  </Link>
                </div>
              )}
            </div>
 
            {/* PAYMENT METHOD */}
            <div className="bg-white rounded-2xl shadow-sm p-6">
              <h2 className="text-xl font-bold mb-5 flex items-center gap-2">
                💳 Payment Method
              </h2>
              <p className="text-gray-500 mb-5">
Choose your preferred payment option.</p>
              <div className="space-y-3">
                <label
                  className={`flex items-center gap-3 border-2 rounded-xl p-4 cursor-pointer transition ${
                    paymentMethod === PAY_ON_DELIVERY_METHOD
                      ? "border-green-600 bg-green-50"
                      : "border-gray-200 hover:border-gray-300"
                  }`}
                >
                  <input
                    type="radio"
                    value={PAY_ON_DELIVERY_METHOD}
                    checked={paymentMethod === PAY_ON_DELIVERY_METHOD}
                    onChange={(e) => setPaymentMethod(e.target.value)}
                    className="w-4 h-4 accent-green-600"
                  />
                  <div>
                    <p className="font-semibold">Pay on Delivery (UPI Only)</p>
                    <p className="text-sm text-gray-500">
                      Pay securely via UPI when your order is delivered.
                      Cash is not accepted.
                    </p>
                  </div>
                </label>

                <label
                  className={`flex items-center gap-3 border-2 rounded-xl p-4 cursor-pointer transition ${
                    paymentMethod === "ONLINE"
                      ? "border-green-600 bg-green-50"
                      : "border-gray-200 hover:border-gray-300"
                  }`}
                >
                  <input
                    type="radio"
                    value="ONLINE"
                    checked={paymentMethod === "ONLINE"}
                    onChange={(e) => setPaymentMethod(e.target.value)}
                    className="w-4 h-4 accent-green-600"
                  />
                  <div>
                    <p className="font-semibold">Online Payment</p>
                    <p className="text-sm text-gray-500">
                      UPI, Cards &amp; Netbanking via Razorpay
                    </p>
                  </div>
                </label>
              </div>
            </div>

            {/* TRUST BADGES */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
<div className="bg-green-50 rounded-xl p-4 text-center">
🔒
<p className="font-semibold mt-2">
100% Secure
</p>
</div>
<div className="bg-blue-50 rounded-xl p-4 text-center">
🚚
<p className="font-semibold mt-2">
Fast Delivery
</p>
</div>
<div className="bg-yellow-50 rounded-xl p-4 text-center">
🛡
<p className="font-semibold mt-2">
Buyer Protection
</p>
</div>
<div className="bg-purple-50 rounded-xl p-4 text-center">
↩
<p className="font-semibold mt-2">
Easy Returns
</p>
</div>
</div>
 </div>
          {/* RIGHT: SUMMARY */}
          <div className="lg:sticky lg:top-24 h-fit space-y-5">
            {/* FREE DELIVERY NOTE */}
            <div
              className={`rounded-2xl p-4 text-sm font-medium ${
                shipping === 0
                  ? "bg-green-50 text-green-700"
                  : "bg-yellow-50 text-yellow-700"
              }`}
            >
              {shipping === 0
                ? "🎉 You have unlocked FREE delivery"
                : `🚚 Add ₹${Math.max(
                    0,
                    FREE_SHIPPING_THRESHOLD - total
                  ).toLocaleString("en-IN")} more for FREE delivery`}
            </div>

            {/* ORDER SUMMARY */}
            <div className="bg-white rounded-2xl shadow-sm p-6">
              <h2 className="text-xl font-bold mb-5">Order Summary</h2>

              <div className="space-y-4 max-h-64 overflow-y-auto pr-1">
                {items.map((item: any, index: number) => (
                  <div key={index} className="flex items-center gap-3">
                    <ProductImage
                      src={item?.image}
                      alt=""
                      className="w-16 h-16 object-cover rounded-xl border border-gray-100"
                    />
                    <div className="flex-1 min-w-0">
                      <h3 className="font-semibold text-sm line-clamp-1">
                        {item?.name}
                      </h3>
                      {/* Combo line (display only; the server re-prices and
                          re-reads the contents). */}
                      {item?.setLabel ? (
                        <p className="text-xs font-semibold text-indigo-700">
                          {item.setLabel}
                          {item.setSummary ? (
                            <span className="block font-normal text-gray-600 break-words">Includes: {item.setSummary}</span>
                          ) : null}
                        </p>
                      ) : null}
                      <p className="text-gray-500 text-xs">
                        Qty: {item?.setLabel ? `${item?.qty} ${Number(item?.qty) === 1 ? "Combo" : "Combos"}` : item?.qty}
                        {item?.size ? ` • ${item.size}` : ""}
                        {item?.color ? ` • ${item.color}` : ""}
                      </p>
                    </div>
                    <p className="font-bold text-sm">
                      ₹
                      {((item?.price || 0) * (item?.qty || 0)).toLocaleString(
                        "en-IN"
                      )}
                    </p>
                  </div>
                ))}
              </div>

              {/* COUPON */}
              <div className="mt-6">
                <div className="flex gap-2">
                  <input aria-label="Coupon code"
                    type="text"
                    placeholder="🎟 Coupon code"
                    value={coupon}
                    onChange={(e) => onCouponChange(e.target.value)}
                    disabled={couponLoading}
                    className="flex-1 min-w-0 border rounded-xl px-4 py-3 outline-none focus:ring-2 focus:ring-green-500 disabled:bg-gray-50"
                  />
                  {couponApplied ? (
                    <button
                      type="button"
                      onClick={removeCoupon}
                      className="border border-red-300 text-red-600 hover:bg-red-50 px-5 rounded-xl font-semibold transition"
                    >
                      Remove
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={applyCoupon}
                      disabled={couponLoading}
                      className="bg-green-600 hover:bg-green-700 disabled:bg-gray-400 disabled:cursor-not-allowed text-white px-5 rounded-xl font-semibold transition"
                    >
                      {couponLoading ? "Checking…" : "Apply"}
                    </button>
                  )}
                </div>
                {couponApplied && (
                  <p className="mt-2 text-xs text-green-700 font-semibold">
                    Coupon {appliedCode} applied.
                  </p>
                )}
                <p className="mt-2 text-xs text-gray-400">
                💡 Enter a valid coupon code to receive available discounts.
                </p>
              </div>

              {/* REWARD POINTS — display only; the server re-checks everything. */}
              <div className="mt-5 rounded-xl border border-green-200 bg-green-50 p-4 text-sm" data-testid="reward-points-box">
                <p className="font-semibold text-gray-800">YOMICO Reward Points</p>
                {rewards.status === "loading" && <p className="mt-1 text-gray-500">Checking your points…</p>}
                {rewards.status === "error" && (
                  <p className="mt-1 text-gray-500">
                    We couldn&apos;t load your points right now. You can still place your order without them.
                  </p>
                )}
                {rewards.status === "ready" && !rewards.eligible && (
                  <p className="mt-1 text-gray-600">
                    {rewards.balance > 0
                      ? `You have ${rewards.balance.toLocaleString("en-IN")} points. `
                      : ""}
                    Points can be used after your first completed YOMICO purchase of ₹100 or more.
                  </p>
                )}
                {rewards.status === "ready" && rewards.eligible && rewards.spendable <= 0 && (
                  <p className="mt-1 text-gray-600">
                    {rewards.balance > 0
                      ? "Your points are reserved by a payment that is still in progress."
                      : "You have no points to use yet. Points from returns and purchases will appear here."}
                  </p>
                )}
                {rewards.status === "ready" && rewards.eligible && rewards.spendable > 0 && (
                  <>
                    <p className="mt-1 text-gray-600">
                      Available: <span className="font-semibold">{rewards.spendable.toLocaleString("en-IN")} points</span>{" "}
                      (1 point = ₹1)
                    </p>
                    {redeemablePoints > 0 ? (
                      <label className="mt-2 flex items-start gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          className="mt-1"
                          checked={usePoints}
                          onChange={(e) => setUsePoints(e.target.checked)}
                          disabled={loading}
                        />
                        <span>
                          Use {redeemablePoints.toLocaleString("en-IN")} points (₹
                          {redeemablePoints.toLocaleString("en-IN")} off item value)
                          {usePoints && (
                            <span className="block text-xs text-gray-500">
                              Remaining to pay: ₹{grandTotal.toLocaleString("en-IN")}
                            </span>
                          )}
                        </span>
                      </label>
                    ) : (
                      <p className="mt-1 text-gray-500">Points can&apos;t be applied to this order.</p>
                    )}
                    <p className="mt-1 text-xs text-gray-500">
                      Points cover item value only, not delivery, and at least ₹1 stays payable.
                    </p>
                  </>
                )}
              </div>

              {/* PRICE BREAKDOWN */}
              <div className="border-t mt-5 pt-5 space-y-3 text-gray-700">
                <div className="flex justify-between">
                  <span>Subtotal</span>
                  <span>₹{total.toLocaleString("en-IN")}</span>
                </div>

                {displayedDiscount > 0 && (
                  <div className="flex justify-between text-green-600">
                    <span>Coupon discount</span>
                    <span>- ₹{displayedDiscount.toLocaleString("en-IN")}</span>
                  </div>
                )}

                {appliedPoints > 0 && (
                  <div className="flex justify-between text-green-600">
                    <span>YOMICO Reward Points ({appliedPoints.toLocaleString("en-IN")} pts)</span>
                    <span>- ₹{appliedPoints.toLocaleString("en-IN")}</span>
                  </div>
                )}

                <div className="flex justify-between">
                  <span>Delivery</span>
                  <span
                    className={shipping === 0 ? "text-green-600 font-semibold" : ""}
                  >
                    {shipping === 0 ? "FREE" : `₹${shipping}`}
                  </span>
                </div>

                {/* No invented date: the real date exists only once the order
                    is confirmed (lib/deliveryEstimate.ts). */}
                <div className="flex justify-between gap-3 text-xs text-gray-500">
                  <span className="shrink-0">Delivery</span>
                  <span className="text-right">{PRE_ORDER_DELIVERY_SHORT}</span>
                </div>
                <div className="flex justify-between">
                 <span> GST </span>
                 <span className="text-green-600"> Included </span>
                  </div>
                   <div className="flex justify-between text-2xl font-bold border-t pt-4">
                  <span>Total</span>
                  <span>₹{grandTotal.toLocaleString("en-IN")}</span>
                </div>
              </div>

              <button
                onClick={handlePlaceOrder}
                disabled={loading || !canSubmitOrder}
                className="w-full mt-6 bg-green-600 hover:bg-green-700 disabled:opacity-60 text-white py-4 rounded-2xl font-bold text-lg transition"
              >
                {loading
                  ? "Processing..."
                  : paymentMethod === "ONLINE"
                  ? `💳 Pay Securely ₹${grandTotal.toLocaleString("en-IN")}`
                  : "🔒 Place Secure Order"}
              </button>

              {!canSubmitOrder && !loading && (
                <p role="status" className="text-center text-sm text-amber-700 mt-3">
                  {items.length === 0 && lineCheck.status === "ok"
                    ? "Add items to your cart to place an order."
                    : lineCheck.status === "checking"
                    ? "Checking your items…"
                    : lineCheck.status === "error"
                    ? "Retry verifying your items to continue."
                    : lineCheck.status === "issues"
                    ? "Remove the unavailable items to continue."
                    : addressStatus === "loading"
                    ? "Loading your saved addresses…"
                    : addressStatus === "error"
                    ? "Retry loading your addresses to continue."
                    : selectedAddressProblem
                    ? "Update the selected address to continue."
                    : "Select or add a delivery address to continue."}
                </p>
              )}
              <p className="text-center text-xs text-gray-400 mt-3">
                🔒 100% secure &amp; encrypted checkout
              </p>
            </div>
          </div>
        </div>
        
        <ProductRecommendations
          heading="You May Also Like"
          excludeIds={items.map((item: { id: string }) => item.id)}
        />
      </div>
    </section>
  );
}
