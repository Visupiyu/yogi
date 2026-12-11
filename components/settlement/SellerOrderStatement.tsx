"use client";

import { useEffect, useState } from "react";
import { commissionGstSplit } from "@/lib/commissionPolicy";
import { auth } from "@/lib/firebase";
import type { SellerOrderStatement as Statement } from "@/lib/sellerOrderStatement";

// The seller's settlement for ONE order, from /api/seller/order-statement —
// i.e. from the shared settlement engine (lib/vendorPayable). This is the
// authoritative seller figure for the order; the GST tax invoice is not.

const STATUS_TEXT: Record<Statement["settlementStatus"], string> = {
  SETTLEMENT_ELIGIBLE: "Settled — counted in your payable balance",
  PENDING_DELIVERY: "Projected — becomes payable once delivered and paid",
  AWAITING_PAYMENT_CONFIRMATION: "Projected — awaiting payment confirmation",
  ON_HOLD_REVIEW: "On hold — under admin review",
  NOT_PAYABLE: "Not payable — order cancelled or returned",
};

function rupees(value: number): string {
  return `₹${Number(value || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  })}`;
}

export default function SellerOrderStatement({ orderId }: { orderId: string }) {
  const [statement, setStatement] = useState<Statement | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      try {
        const token = await auth.currentUser?.getIdToken();
        if (!token) throw new Error("Please sign in again.");
        const res = await fetch(
          `/api/seller/order-statement?orderId=${encodeURIComponent(orderId)}`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || "Could not load the settlement statement.");
        if (!cancelled) setStatement(data.statement as Statement);
      } catch (e) {
        if (!cancelled) setError((e as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    if (orderId) load();
    return () => {
      cancelled = true;
    };
  }, [orderId]);

  if (loading) {
    return <div className="bg-white rounded-3xl shadow p-6 text-gray-500">Loading settlement statement…</div>;
  }
  if (error || !statement) {
    return <div className="bg-white rounded-3xl shadow p-6 text-red-600">{error || "Settlement statement unavailable."}</div>;
  }

  const f = statement.figures;
  const pct = (r: number | null) => (r === null ? "" : ` at ${Math.round(r * 10000) / 100}%`);
  // Settled commission is a deduction; an estimate is shown separately and never as one.
  const commissionRow = (st: typeof statement, settled: number): { label: string; value: string; note?: string } => {
    const c = st.commissionInfo;
    const review = c?.pendingReconciliation
      ? ` · A refund on this order is awaiting YOMICO's commission review — nothing has been deducted or credited for it yet`
      : "";
    if (c?.status === "settled") {
      return {
        label: `YOMICO commission (settled${pct(c.rate)})`,
        value: settled ? `− ${rupees(settled)}` : rupees(0),
        note: (c.reversed > 0
          ? `Settled ${rupees(settled + c.reversed)}; ${rupees(c.reversed)} given back for refunds completed after settlement`
          : "Charged after the return window closed")
          + (settled > 0 ? ` · Includes ${rupees(commissionGstSplit(settled).gst)} GST (18%), paid by YOMICO — no GST is added on top` : "") + review,
      };
    }
    if (c?.status === "pending") {
      return {
        label: `YOMICO commission — not yet charged${pct(c.rate)}`,
        value: rupees(0),
        note: `Estimated ${rupees(c.estimated ?? 0)} if this sale completes; charged only after delivery and once the return window closes` + review,
      };
    }
    return { label: "YOMICO commission", value: rupees(settled), note: "No commission is charged on this order" + review };
  };
  const rows: { label: string; value: string; note?: string }[] = [
    { label: "Gross item sales (your items)", value: rupees(f.grossSales) },
    { label: "Seller-funded discount / coupon share", value: `− ${rupees(f.discountShare)}` },
    // H3: a coupon on this order paid for by YOMICO. Shown for transparency
    // only — it is not deducted from what you earn.
    ...(Number(f.yomicoCouponShare) > 0
      ? [{
          label: "Coupon funded by YOMICO",
          value: rupees(f.yomicoCouponShare),
          note: "Paid by YOMICO — not deducted from your earnings",
        }]
      : []),
    commissionRow(statement, f.commission),
    ...(Number(f.tcs) > 0
      ? [{ label: "GST TCS (0.5%)", value: `− ${rupees(f.tcs)}`, note: "Tax collected at source on your basic (pre-GST) sale amount, withheld from your earnings for YOMICO to report and deposit against your GSTIN" }]
      : []),
    {
      label: "Seller delivery charge",
      value: `− ${rupees(f.sellerDeliveryCharges)}`,
      note: statement.fixedCourierCharges
        ? "Fixed ₹49 courier charge for your shipment (one package, however many of your products it holds)"
        : statement.freeDeliveryApplied
        ? `Your share of this order's single ₹${statement.orderDeliveryCost} delivery cost (free delivery for the customer)`
        : "Customer paid delivery on this order",
    },
    { label: "Return / refund deductions", value: `− ${rupees(f.returnDeductions)}` },
    ...(f.returnLogisticsCharges > 0
      ? [{ label: "Return, replacement and RTO logistics", value: `− ${rupees(f.returnLogisticsCharges)}`, note: "Courier-invoiced cost of return pickup, replacement delivery or return-to-origin shipments for your items on this order" }]
      : []),
  ];

  return (
    <div className="bg-white rounded-3xl shadow p-6">
      <h2 className="text-2xl font-bold mb-1">Seller Order Settlement Statement</h2>
      <p className="text-sm text-gray-500 mb-4">
        This statement — not the GST tax invoice — is the record of what you earn for this order.
      </p>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-sm mb-4">
        <div><span className="text-gray-500">Order:</span> {statement.orderNumber || statement.orderId}</div>
        <div>
          <span className="text-gray-500">Date:</span>{" "}
          {statement.orderDate ? new Date(statement.orderDate).toLocaleDateString("en-IN") : "-"}
        </div>
        <div><span className="text-gray-500">Order status:</span> {statement.orderStatus || "-"}</div>
        <div><span className="text-gray-500">Payment:</span> {statement.paymentMethod || "-"} · {statement.paymentStatus || "-"}</div>
      </div>

      <div className="rounded-2xl border p-4 mb-4 bg-gray-50">
        <div className="flex justify-between text-sm">
          <span>Customer order value (whole order, all sellers, incl. any customer delivery charge)</span>
          <span className="font-semibold">{rupees(statement.customerOrderTotal)}</span>
        </div>
        <p className="text-xs text-gray-500 mt-1">What the customer paid — not your settlement amount.</p>
      </div>

      <table className="w-full text-sm">
        <tbody>
          {rows.map((row) => (
            <tr key={row.label} className="border-b">
              <td className="py-2">
                {row.label}
                {row.note && <div className="text-xs text-gray-500">{row.note}</div>}
              </td>
              <td className="py-2 text-right font-medium whitespace-nowrap">{row.value}</td>
            </tr>
          ))}
          <tr>
            <td className="pt-3 font-bold">Your net settlement for this order</td>
            <td className="pt-3 text-right font-bold text-green-700 whitespace-nowrap">{rupees(f.adjustedEarnings)}</td>
          </tr>
        </tbody>
      </table>

      {statement.payout && (
        <div className="mt-4 rounded-2xl border p-4 text-sm space-y-1">
          <p className="font-semibold">Payout status for your products on this order</p>
          <div className="flex justify-between"><span>Eligible for the next payout ({statement.payout.nextPayoutDate})</span><span className="font-medium">{rupees(statement.payout.eligible)}</span></div>
          {statement.payout.heldPayoutWindow > 0 && (
            <div className="flex justify-between"><span>Held — inside the return / eligibility period after delivery</span><span>{rupees(statement.payout.heldPayoutWindow)}</span></div>
          )}
          {statement.payout.heldForIssues > 0 && (
            <div className="flex justify-between"><span>Held — a refund, replacement, complaint or review is open</span><span>{rupees(statement.payout.heldForIssues)}</span></div>
          )}
          {statement.payout.heldDeliveryReview > 0 && (
            <div className="flex justify-between"><span>Held — delivery time being confirmed by YOMICO</span><span>{rupees(statement.payout.heldDeliveryReview)}</span></div>
          )}
          {statement.payout.holds.filter((h) => h.holdEndsAt).map((h) => (
            <p key={`${h.lineIndex}-${h.holdEndsAt}`} className="text-xs text-gray-500">
              Product {h.productId}: eligible after {new Date(h.holdEndsAt as string).toLocaleString("en-IN")}
            </p>
          ))}
          <p className="text-xs text-gray-500">
            Payouts are made on the 10th, 20th and 30th (February: the last day). Amounts already paid to you are shown in your wallet.
          </p>
        </div>
      )}

      <p className="mt-4 text-sm font-medium">{STATUS_TEXT[statement.settlementStatus]}</p>
      {statement.deliveryChargeSource === "legacy-recalculated" && (
        <p className="mt-1 text-xs text-gray-500">
          Delivery charge recalculated from the order (confirmed before per-seller delivery charges were recorded).
        </p>
      )}
    </div>
  );
}
