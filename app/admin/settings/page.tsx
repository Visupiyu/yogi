"use client";

import { useEffect, useState } from "react";
import { doc, getDoc, setDoc, serverTimestamp, deleteField } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { toast } from "sonner";
import {
  FREE_SHIPPING_THRESHOLD as DEFAULT_FREE_SHIPPING_THRESHOLD,
  STANDARD_SHIPPING_CHARGE as DEFAULT_STANDARD_SHIPPING_CHARGE,
} from "@/lib/shipping";
import { DEFAULT_DELIVERY_COST } from "@/lib/deliveryRules";
import { logAdminAction } from "@/lib/auditLog";
import { isValidUpiVpa } from "@/lib/upiVpa";

export default function AdminSettingsPage() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [freeShippingThreshold, setFreeShippingThreshold] = useState(
    DEFAULT_FREE_SHIPPING_THRESHOLD
  );
  const [standardShippingCharge, setStandardShippingCharge] = useState(
    DEFAULT_STANDARD_SHIPPING_CHARGE
  );
  // Seller-borne delivery cost (concept B). Distinct from the customer-facing
  // standardShippingCharge above: this is what a seller is charged for the
  // forward delivery of a FREE-delivery order (and, later, returns), snapshotted
  // onto each new order so changing it never rewrites historical payouts.
  const [deliveryCost, setDeliveryCost] = useState(DEFAULT_DELIVERY_COST);
  // Commission is not configurable: YOMICO charges sellers 0% permanently
  // (lib/commissionPolicy.ts), so there is no commission state on this page.
  // No real VPA is ever hardcoded — starts disabled/empty until an admin
  // sets a real one here. Not a secret (a UPI VPA is meant to be given to
  // payers), so this stays in the same publicly-readable settings doc.
  const [upiEnabled, setUpiEnabled] = useState(false);
  const [upiVpa, setUpiVpa] = useState("");
  const [upiPayeeName, setUpiPayeeName] = useState("YOMICO");

  useEffect(() => {
    const load = async () => {
      try {
        const snap = await getDoc(doc(db, "settings", "global"));
        if (snap.exists()) {
          const data = snap.data();
          if (typeof data.freeShippingThreshold === "number") {
            setFreeShippingThreshold(data.freeShippingThreshold);
          }
          if (typeof data.standardShippingCharge === "number") {
            setStandardShippingCharge(data.standardShippingCharge);
          }
          if (typeof data.deliveryCost === "number") {
            setDeliveryCost(data.deliveryCost);
          }
          setUpiEnabled(data.upiEnabled === true);
          if (typeof data.upiVpa === "string") setUpiVpa(data.upiVpa);
          if (typeof data.upiPayeeName === "string" && data.upiPayeeName) {
            setUpiPayeeName(data.upiPayeeName);
          }
        }
      } catch (error) {
        console.error(error);
        toast.error("Failed to load settings.");
      } finally {
        setLoading(false);
      }
    };
    load();
  }, []);

  const save = async () => {
    if (
      freeShippingThreshold < 0 ||
      standardShippingCharge < 0 ||
      deliveryCost < 0
    ) {
      toast.error("Values can't be negative.");
      return;
    }
    if (upiEnabled && !upiVpa.trim()) {
      toast.error("Enter a UPI VPA before enabling Pay on Delivery collection.");
      return;
    }
    if (upiEnabled && !isValidUpiVpa(upiVpa.trim())) {
      toast.error("Enter a valid UPI VPA (for example name@bank).");
      return;
    }


    setSaving(true);
    try {
      await setDoc(
        doc(db, "settings", "global"),
        {
          freeShippingThreshold,
          standardShippingCharge,
          deliveryCost,
          upiEnabled,
          // Public document: the VPA is published only while UPI collection
          // is ON; switching it OFF removes it (lib/upiVpa, firestore.rules).
          upiVpa: upiEnabled ? upiVpa.trim() : deleteField(),
          upiPayeeName: upiPayeeName.trim() || "YOMICO",
          updatedAt: serverTimestamp(),
          // settings/global is publicly readable: the saving admin is recorded
          // in the audit log below, never on the document (an e-mail address).
          updatedBy: deleteField(),
        },
        { merge: true }
      );
      await logAdminAction("settings_update", "global", {
        freeShippingThreshold,
        standardShippingCharge,
        deliveryCost,
        upiEnabled,
        upiPayeeName,
        // The VPA itself isn't included — not a secret, but no reason to
        // duplicate it into every settings-change audit entry either.
      });
      toast.success("Settings saved.");
    } catch (error) {
      console.error(error);
      toast.error("Failed to save settings.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="min-h-screen bg-gray-100 p-6">
      <div className="max-w-3xl mx-auto">
        <div className="bg-gradient-to-r from-green-600 to-blue-600 text-white p-8 rounded-3xl mb-8">
          <h1 className="text-4xl font-bold">Store Settings</h1>
          <p className="opacity-90">Storefront-wide configuration</p>
        </div>

        {loading ? (
          <div className="bg-white p-10 rounded-3xl text-center">Loading...</div>
        ) : (
          <div className="bg-white rounded-3xl shadow p-6 space-y-6">
            <div>
              <h2 className="text-lg font-semibold mb-1">Shipping</h2>
              <p className="text-sm text-gray-500 mb-4">
                Applies storefront-wide — cart, checkout, the top banner, and
                the price actually charged at payment.
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-1">
                    Free shipping threshold (₹)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={freeShippingThreshold}
                    onChange={(e) =>
                      setFreeShippingThreshold(Number(e.target.value))
                    }
                    className="w-full border rounded-lg px-3 py-2"
                  />
                  <p className="text-xs text-gray-400 mt-1">
                    Orders above this amount ship free.
                  </p>
                </div>

                <div>
                  <label className="block text-sm font-medium mb-1">
                    Standard shipping charge (₹)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={standardShippingCharge}
                    onChange={(e) =>
                      setStandardShippingCharge(Number(e.target.value))
                    }
                    className="w-full border rounded-lg px-3 py-2"
                  />
                  <p className="text-xs text-gray-400 mt-1">
                    Charged when the order is below the threshold above.
                  </p>
                </div>

                <div>
                  <label className="block text-sm font-medium mb-1">
                    Seller delivery cost (₹)
                  </label>
                  <input
                    type="number"
                    min={0}
                    value={deliveryCost}
                    onChange={(e) => setDeliveryCost(Number(e.target.value))}
                    className="w-full border rounded-lg px-3 py-2"
                  />
                  <p className="text-xs text-gray-400 mt-1">
                    Delivery cost the seller bears on free-delivery orders (split
                    across sellers by product value). Snapshotted per order, so
                    changing it never alters past payouts. Placeholder until the
                    delivery company&apos;s real pricing is set.
                  </p>
                </div>
              </div>
            </div>

            <div className="pt-4 border-t">
              <h2 className="text-lg font-semibold mb-1">Commission</h2>
              <p className="text-sm text-gray-500">
                Commission is a fixed policy, not a setting: <strong>0%</strong> on
                orders placed up to 31 March 2027 (India time) and <strong>5%</strong>
                on orders placed from 1 April 2027, on the seller&apos;s net product
                value (after seller-funded discounts, excluding delivery). Each order
                keeps the rate stamped when it was placed, and commission is only
                charged once the sale succeeds (delivered and its return window
                closed); a later return is credited back by a separate reversal.
                GST on commission and TCS are not included.
              </p>
            </div>

            <div className="pt-4 border-t">
              <h2 className="text-lg font-semibold mb-1">
                Pay on Delivery — UPI Collection
              </h2>
              <p className="text-sm text-gray-500 mb-4">
                The account customers pay directly at delivery. Never the
                delivery partner's own UPI — payment goes straight to
                YOMICO, and the delivery partner only records the
                transaction reference for admin to verify.
              </p>

              <label className="flex items-center gap-2 mb-4">
                <input
                  type="checkbox"
                  checked={upiEnabled}
                  onChange={(e) => setUpiEnabled(e.target.checked)}
                  className="h-4 w-4"
                />
                <span className="text-sm font-medium">
                  Enable Pay on Delivery UPI collection
                </span>
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium mb-1">
                    YOMICO UPI VPA
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. yomico@upi"
                    value={upiVpa}
                    onChange={(e) => setUpiVpa(e.target.value)}
                    className="w-full border rounded-lg px-3 py-2"
                  />
                  <p className="text-xs text-gray-400 mt-1">
                    Not set yet — no placeholder ID is used until you enter
                    a real one.
                  </p>
                </div>

                <div>
                  <label className="block text-sm font-medium mb-1">
                    Payee name shown to customers
                  </label>
                  <input
                    type="text"
                    value={upiPayeeName}
                    onChange={(e) => setUpiPayeeName(e.target.value)}
                    className="w-full border rounded-lg px-3 py-2"
                  />
                </div>
              </div>
            </div>

            <div className="pt-4 border-t">
              <button
                onClick={save}
                disabled={saving}
                className="bg-green-600 hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed text-white px-6 py-2.5 rounded-lg transition font-semibold"
              >
                {saving ? "Saving..." : "Save Settings"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
