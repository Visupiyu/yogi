"use client";

// R3 — orders that admin confirmation refuses for a Combo reason
// (COMBO_PRODUCT_MISSING / COMBO_TAX_UNRESOLVED), with where the customer's
// money stands and the documented next step. This page only READS the list
// and records notes / customer contact / closing on the server-only hold
// (app/api/admin/orders/[id]/confirmation-hold). It has no button that
// confirms, cancels, refunds or marks anything paid: cancelling and refunding
// stay in Orders (/api/cancel-order, /api/admin/orders/[id]/refund).

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { auth } from "@/lib/firebase";
import LoadErrorState from "@/components/LoadErrorState";
import { HOLD_CONTACT_CHANNELS, HOLD_NOTE_MAX } from "@/lib/orders/confirmationHold";

type HoldAction = { action: string; at: number | null; byEmail: string; note: string; channel: string | null; paymentState: string; orderState: string };
type Row = {
  orderId: string;
  createdAt: number | null;
  orderStatus: string;
  paymentMethod: string;
  paymentState: string;
  orderState: string;
  amount: number;
  refundAmountDue: number;
  blocked: { code: string; productIds: string[] } | null;
  comboLines: number;
  nextAction: { code: string; text: string };
  canClose: boolean;
  hold: null | { reasonCode: string | null; customerContacted: boolean; contactChannel: string | null; actions: HoldAction[] };
};

const PAYMENT_LABEL: Record<string, string> = {
  "cod-unpaid": "Pay on Delivery — nothing collected",
  captured: "PAID online (captured) — no refund recorded",
  "refund-required": "Refund owed — not sent",
  "refund-processing": "Refund processing",
  "refund-failed": "Refund FAILED — money not returned",
  refunded: "Refunded",
  unknown: "Unclear — verify in Razorpay",
};
const REASON_LABEL: Record<string, string> = {
  COMBO_TAX_UNRESOLVED: "Combo GST details missing or need review",
  COMBO_PRODUCT_MISSING: "Combo product no longer exists",
};

const newActionId = () =>
  `h${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`.replace(/[^A-Za-z0-9_-]/g, "");

export default function ConfirmationHoldsPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [channels, setChannels] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const user = auth.currentUser;
      if (!user) throw new Error("Please sign in again.");
      const res = await fetch("/api/admin/orders/confirmation-holds", { headers: { Authorization: `Bearer ${await user.getIdToken()}` } });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "Couldn't load blocked orders.");
      setRows(Array.isArray(data.holds) ? data.holds : []);
    } catch (e) {
      setLoadError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const act = async (orderId: string, action: "note" | "customer-contacted" | "close") => {
    if (busy) return;
    if (action === "close" && !window.confirm("Close this hold? Do this only when the customer's case is fully resolved.")) return;
    setBusy(orderId);
    setMessage(null);
    try {
      const user = auth.currentUser;
      if (!user) throw new Error("Please sign in again.");
      const res = await fetch(`/api/admin/orders/${encodeURIComponent(orderId)}/confirmation-hold`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${await user.getIdToken()}` },
        body: JSON.stringify({
          action,
          actionId: newActionId(),
          note: notes[orderId] || "",
          ...(action === "customer-contacted" ? { channel: channels[orderId] || "" } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "Couldn't update this hold.");
      setNotes((n) => ({ ...n, [orderId]: "" }));
      await load();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (loading) return <div className="p-6">Loading…</div>;
  if (loadError) return <LoadErrorState message={loadError} onRetry={load} />;

  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="text-2xl font-bold">Blocked Combo confirmations</h1>
        <p className="text-sm text-gray-600 mt-1">
          Orders that can&apos;t be confirmed because of a Combo problem. Fix the Combo and confirm again from Orders, or
          cancel the order there (a paid order then shows the refund owed) and refund it. Nothing on this page moves money
          or changes an order.
        </p>
      </div>
      {message && <div className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700">{message}</div>}
      {rows.length === 0 && <div className="text-gray-600">No blocked Combo orders.</div>}
      {rows.map((r) => (
        <div key={r.orderId} className="rounded border bg-white p-4 space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <Link href="/admin/orders" className="font-mono text-sm underline">{r.orderId}</Link>
            <span className="text-sm">{r.orderStatus}</span>
            <span className={`rounded px-2 py-0.5 text-xs ${r.paymentState === "captured" || r.paymentState === "refund-failed" || r.paymentState === "unknown" ? "bg-red-100 text-red-800" : "bg-gray-100"}`}>
              {PAYMENT_LABEL[r.paymentState] || r.paymentState}
            </span>
            <span className="text-sm">₹{r.amount}</span>
            {r.refundAmountDue > 0 && <span className="text-sm">refund due ₹{r.refundAmountDue}</span>}
          </div>
          <div className="text-sm">
            {r.blocked
              ? <>Blocked: {REASON_LABEL[r.blocked.code] || r.blocked.code} — product {r.blocked.productIds.join(", ")}</>
              : <>No longer blocked at confirmation{r.hold?.reasonCode ? ` (was: ${REASON_LABEL[r.hold.reasonCode] || r.hold.reasonCode})` : ""}</>}
          </div>
          <div className="rounded bg-amber-50 p-2 text-sm text-amber-900">Next: {r.nextAction.text}</div>
          <div className="text-sm">
            Customer told: {r.hold?.customerContacted ? `yes (${r.hold.contactChannel || "recorded"})` : "not recorded"}
          </div>
          {r.hold && r.hold.actions.length > 0 && (
            <ul className="text-xs text-gray-600 list-disc pl-5">
              {r.hold.actions.map((a, i) => (
                <li key={i}>
                  {a.at ? new Date(a.at).toLocaleString() : ""} — {a.byEmail}: {a.action}
                  {a.channel ? ` (${a.channel})` : ""}{a.note ? ` — ${a.note}` : ""} [{a.paymentState}, {a.orderState}]
                </li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <input
              className="flex-1 min-w-[200px] rounded border px-2 py-1 text-sm"
              placeholder="Note (what was checked or decided)"
              maxLength={HOLD_NOTE_MAX}
              value={notes[r.orderId] || ""}
              onChange={(e) => setNotes((n) => ({ ...n, [r.orderId]: e.target.value }))}
            />
            <button disabled={!!busy || !(notes[r.orderId] || "").trim()} onClick={() => act(r.orderId, "note")} className="rounded bg-gray-800 px-3 py-1 text-sm text-white disabled:opacity-50">
              {r.hold ? "Add note" : "Start tracking"}
            </button>
            <select className="rounded border px-2 py-1 text-sm" value={channels[r.orderId] || ""} onChange={(e) => setChannels((c) => ({ ...c, [r.orderId]: e.target.value }))}>
              <option value="">Channel…</option>
              {HOLD_CONTACT_CHANNELS.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <button disabled={!!busy || !channels[r.orderId]} onClick={() => act(r.orderId, "customer-contacted")} className="rounded bg-blue-700 px-3 py-1 text-sm text-white disabled:opacity-50">
              Customer told
            </button>
            {r.hold && (
              <button disabled={!!busy || !r.canClose} onClick={() => act(r.orderId, "close")} className="rounded bg-green-700 px-3 py-1 text-sm text-white disabled:opacity-50" title={r.canClose ? "" : "Only when confirmed, or cancelled with no money held and the customer told"}>
                Close hold
              </button>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}
