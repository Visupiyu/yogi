"use client";

// Admin: product-level seller payout holds (lib/payoutEligibility).
//
//  - Lines held for DELIVERY REVIEW have no trusted delivery time. Confirm one
//    only from evidence (courier proof of delivery, signed POD, tracking
//    "Delivered" event) — never guess. The confirmed time starts that
//    product's own hold period; it cannot be in the future, before the order,
//    or replace a recorded time, and it can be confirmed once.
//  - Lines held for an OPEN ISSUE include customer complaints (support tickets
//    naming the product) and admin disputes. Release with a note once resolved.
//
// Every action needs a note, is audit-logged and tells the seller about their
// own product only (/api/admin/payout-holds). Nothing here moves money.

import { useEffect, useState } from "react";
import { auth } from "@/lib/firebase";

type Row = { vendorId: string; orderId: string; lineIndex: number | null; productId: string | null; bucket: string; reasons: string[]; amount: number };
type Summary = Record<string, { lines: number; orders: number; amount: number }>;
type Draft = { deliveredAt: string; note: string };

const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;
const rowKey = (r: Row) => `${r.orderId}|${r.vendorId}|${r.lineIndex}`;

async function authHeader(): Promise<string> {
  const user = auth.currentUser;
  if (!user) throw new Error("Please sign in again.");
  return `Bearer ${await user.getIdToken()}`;
}

export default function PayoutHoldsPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [summary, setSummary] = useState<Summary>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    authHeader()
      .then((h) => fetch("/api/admin/payout-holds", { headers: { Authorization: h } }))
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || "Couldn't load payout holds.");
        return data;
      })
      .then((data) => {
        if (!live) return;
        setRows(Array.isArray(data.rows) ? data.rows : []);
        setSummary(data.summary || {});
        setLoadError(null);
      })
      .catch((e: Error) => { if (live) setLoadError(e.message); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [reload]);

  const draftOf = (k: string): Draft => drafts[k] || { deliveredAt: "", note: "" };
  const setDraft = (k: string, patch: Partial<Draft>) => setDrafts((d) => ({ ...d, [k]: { ...draftOf(k), ...patch } }));

  const act = async (r: Row, action: "confirm-delivery" | "release") => {
    const k = rowKey(r);
    const d = draftOf(k);
    if (d.note.trim().length < 5) { setMessage("Write a note (at least 5 characters) explaining the evidence or resolution."); return; }
    if (action === "confirm-delivery" && !d.deliveredAt) { setMessage("Enter the delivery date and time from the evidence."); return; }
    setBusy(k);
    setMessage(null);
    try {
      const body: Record<string, unknown> = { action, orderId: r.orderId, vendorId: r.vendorId, lineIndex: r.lineIndex, note: d.note.trim() };
      // datetime-local has no zone: the admin enters India time.
      if (action === "confirm-delivery") body.deliveredAt = `${d.deliveredAt.length === 16 ? `${d.deliveredAt}:00` : d.deliveredAt}+05:30`;
      const res = await fetch("/api/admin/payout-holds", {
        method: "POST",
        headers: { Authorization: await authHeader(), "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setMessage(data?.error || "That didn't work."); return; }
      setMessage(action === "release" ? "Hold released." : "Delivery time confirmed.");
      setLoading(true);
      setReload((n) => n + 1);
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="min-h-screen bg-gray-100 p-6">
      <div className="mx-auto max-w-7xl space-y-6">
        <div className="rounded-3xl bg-gradient-to-r from-amber-600 to-orange-500 p-8 text-white">
          <h1 className="text-3xl font-bold">Seller Payout Holds</h1>
          <p className="opacity-90">Products whose payout is held for a missing delivery time or an open customer issue.</p>
        </div>

        <div className="grid gap-4 md:grid-cols-2">
          {(["delivery-review", "issue"] as const).map((b) => (
            <div key={b} className="rounded-2xl bg-white p-5 shadow">
              <p className="text-sm text-gray-500">{b === "delivery-review" ? "Held for delivery review" : "Held for an open issue"}</p>
              <p className="text-2xl font-bold">{rupees(summary[b]?.amount || 0)}</p>
              <p className="text-xs text-gray-500">{summary[b]?.lines || 0} product line(s) on {summary[b]?.orders || 0} order(s)</p>
            </div>
          ))}
        </div>

        <div className="rounded-2xl bg-white p-5 text-sm text-gray-700 shadow">
          <p className="font-semibold">Confirming a delivery time</p>
          <p>Use only documented evidence: the courier&apos;s proof of delivery, a signed POD, or the tracking &quot;Delivered&quot; event. Enter that time (India time) and cite the evidence in the note. Never estimate. The product is then held for its own return period from that time. A confirmed time cannot be changed here; if it is wrong, place a dispute hold and escalate.</p>
        </div>

        {message && <div className="rounded-xl bg-blue-50 p-3 text-sm text-blue-800">{message}</div>}
        {loading ? (
          <div className="rounded-2xl bg-white p-10 text-center">Loading…</div>
        ) : loadError ? (
          <div className="rounded-2xl bg-white p-10 text-center text-red-700">{loadError}</div>
        ) : rows.length === 0 ? (
          <div className="rounded-2xl bg-white p-10 text-center text-gray-500">Nothing is held for review.</div>
        ) : (
          <div className="overflow-x-auto rounded-2xl bg-white p-4 shadow">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left">
                  <th className="py-2">Order / product</th>
                  <th>Seller</th>
                  <th>Held</th>
                  <th>Reason</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const k = rowKey(r);
                  const d = draftOf(k);
                  const lineAction = r.lineIndex !== null;
                  const canConfirm = lineAction && r.reasons.includes("delivery-review");
                  const canRelease = lineAction && r.reasons.includes("admin-hold");
                  return (
                    <tr key={k} className="border-b align-top">
                      <td className="py-2">
                        {r.orderId}
                        <p className="text-xs text-gray-500">{r.productId ? `${r.productId} (line ${r.lineIndex})` : "whole order"}</p>
                      </td>
                      <td>{r.vendorId}</td>
                      <td>{rupees(r.amount)}</td>
                      <td className="text-xs">{r.reasons.join(", ")}</td>
                      <td className="space-y-1">
                        {canConfirm || canRelease ? (
                          <>
                            {canConfirm && (
                              <input type="datetime-local" className="w-full rounded border p-1" value={d.deliveredAt}
                                onChange={(e) => setDraft(k, { deliveredAt: e.target.value })} aria-label="Delivered at (India time)" />
                            )}
                            <input className="w-full rounded border p-1" placeholder="Note (evidence / resolution)" value={d.note}
                              onChange={(e) => setDraft(k, { note: e.target.value })} />
                            <div className="flex gap-2">
                              {canConfirm && (
                                <button type="button" disabled={busy === k} onClick={() => act(r, "confirm-delivery")}
                                  className="rounded bg-blue-600 px-3 py-1 text-white disabled:opacity-50">Confirm delivery</button>
                              )}
                              {canRelease && (
                                <button type="button" disabled={busy === k} onClick={() => act(r, "release")}
                                  className="rounded bg-green-600 px-3 py-1 text-white disabled:opacity-50">Release hold</button>
                              )}
                            </div>
                          </>
                        ) : (
                          <span className="text-xs text-gray-500">Resolve the return / reconciliation case first</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
