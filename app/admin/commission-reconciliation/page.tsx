"use client";

// Commission refund reconciliation: completed refunds whose product / seller
// could not be attributed reliably (typically legacy order-level refunds on
// multi-seller orders). No commission has been reversed for a pending case.
// An admin either RESOLVES it with an explicit allocation (seller line, units,
// seller-net value refunded) or DISMISSES it (the refund changes no seller's
// commission), with a note. A decision is never edited: a mistake is fixed by
// an audited CORRECTION that appends a new decision and keeps the original
// (app/api/admin/commission-reconciliation/[id]). Moves no money.

import { useEffect, useState } from "react";
import { auth } from "@/lib/firebase";
import LoadErrorState from "@/components/LoadErrorState";

type CaseLine = { lineIndex: number; vendorId: string; productId: string; name: string; qty: number; sellerNetValue: number | null };
type Case = {
  id: string;
  orderId: string;
  refundKey: string;
  source: string;
  sourceId: string;
  reason: string;
  refundAmount: number;
  candidateVendorIds: string[];
  lines: CaseLine[];
  phase: string;
  status: string;
  createdAt: string | null;
  resolution?: { decision?: string; allocations?: { vendorId: string; lineIndex: number; qty: number; refundedValue: number }[]; note?: string; decidedAt?: string | null } | null;
  corrections?: { revision: number; decision: string; allocations?: { vendorId: string; lineIndex: number; qty: number; refundedValue: number }[]; note?: string; decidedAt?: string | null }[];
};
type Draft = { lineIndex: string; qty: string; value: string; note: string };

const REASON_LABEL: Record<string, string> = {
  "legacy-multi-seller": "Legacy order-level refund on an order with more than one seller",
  "legacy-partial-refund": "Legacy partial refund — the products refunded are not recorded",
  "legacy-amount-invalid": "Legacy refund with no valid amount",
  "line-not-identified": "Refund does not identify its order line",
  "seller-mismatch": "Refund's seller does not match the order line",
  "product-mismatch": "Refund's product does not match the order line",
  "quantity-invalid": "Refund's quantity is missing or more than was sold",
  "refund-amount-invalid": "Refund amount is missing or invalid",
  "line-value-unknown": "The line's value cannot be determined",
  "exceeds-quantity-sold": "More units refunded than were sold on the line",
};

async function token(): Promise<string> {
  const user = auth.currentUser;
  if (!user) throw new Error("Please sign in again.");
  return user.getIdToken();
}

export default function CommissionReconciliationPage() {
  const [cases, setCases] = useState<Case[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [view, setView] = useState<"pending" | "decided">("pending");


  // Bumped to re-fetch after a decision. State is set only in the promise
  // callbacks below (never synchronously in the effect); the handlers that
  // trigger a reload set "loading" themselves.
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let live = true;
    token()
      .then((t) => fetch(`/api/admin/commission-reconciliation?status=${view}`, { headers: { Authorization: `Bearer ${t}` } }))
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data?.error || "Couldn't load reconciliation cases.");
        return data;
      })
      .then((data) => {
        if (!live) return;
        setCases(Array.isArray(data.cases) ? data.cases : []);
        setLoadError(null);
      })
      .catch((e: Error) => { if (live) setLoadError(e.message); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [view, reload]);
  const load = () => { setLoading(true); setReload((n) => n + 1); };

  const draftOf = (id: string): Draft => drafts[id] || { lineIndex: "", qty: "1", value: "", note: "" };
  const setDraft = (id: string, patch: Partial<Draft>) => setDrafts((d) => ({ ...d, [id]: { ...draftOf(id), ...patch } }));

  const decide = async (c: Case, action: "resolve" | "dismiss") => {
    if (busy) return;
    const correcting = c.status !== "pending";
    const d = draftOf(c.id);
    const line = c.lines.find((l) => String(l.lineIndex) === d.lineIndex);
    if (action === "resolve" && !line) { setMessage("Choose the seller line the refund was for."); return; }
    const confirmText = action === "resolve"
      ? `${correcting ? "CORRECT the decision: attribute" : "Attribute"} this refund to ${line!.vendorId} (${line!.name || line!.productId}), ${d.qty} unit(s), seller value ₹${d.value}?`
      : `${correcting ? "CORRECT the decision: dismiss" : "Dismiss"} — this refund changes no seller's commission?`;
    if (!window.confirm(confirmText)) return;
    setBusy(c.id);
    setMessage(null);
    try {
      const allocations = action === "resolve"
        ? [{ vendorId: line!.vendorId, lineIndex: line!.lineIndex, qty: Number(d.qty), refundedValue: Number(d.value) }]
        : undefined;
      const body = correcting
        ? { action: "correct", decision: action, note: d.note, allocations }
        : { action, note: d.note, allocations };
      const res = await fetch(`/api/admin/commission-reconciliation/${encodeURIComponent(c.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${await token()}` },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || "Couldn't decide this case.");
      setMessage(correcting ? "Decision corrected; the original is kept in the history." : `Case ${action === "resolve" ? "resolved" : "dismissed"}.`);
      load();
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (loading) return <p className="p-6 text-gray-500">Loading…</p>;
  if (loadError) return <LoadErrorState message={loadError} onRetry={load} />;

  return (
    <div className="p-6 space-y-4">
      <div>
        <h1 className="text-2xl font-bold">Commission refund reconciliation</h1>
        <p className="text-sm text-gray-600 mt-1">
          Completed refunds that can&apos;t be matched to a product and seller. No commission has been given back for
          these yet, and an unsettled order stays unsettled until its case is decided. Never guess: resolve only with
          the actual seller line, units and seller value refunded.
        </p>
      </div>
      <div className="flex gap-2 text-sm">
        {(["pending", "decided"] as const).map((v) => (
          <button key={v} onClick={() => { if (v !== view) { setLoading(true); setView(v); } }} className={`rounded-lg border px-3 py-1 ${view === v ? "bg-indigo-600 text-white" : ""}`}>
            {v === "pending" ? "Pending" : "Decided (corrections)"}
          </button>
        ))}
      </div>
      {message && <p role="status" className="rounded-xl bg-indigo-50 p-3 text-sm text-indigo-800">{message}</p>}
      {cases.length === 0 && <p className="text-gray-500">{view === "pending" ? "No pending cases." : "No decided cases."}</p>}
      {cases.map((c) => {
        const d = draftOf(c.id);
        return (
          <div key={c.id} className="rounded-2xl bg-white p-5 shadow space-y-3">
            <div className="flex flex-wrap justify-between gap-2 text-sm">
              <span className="font-semibold">Order {c.orderId}</span>
              <span className="text-gray-500">{c.phase === "before-settlement" ? "Holding back settlement" : "After settlement"} · {c.createdAt?.slice(0, 10)}</span>
            </div>
            <p className="text-sm">{REASON_LABEL[c.reason] || c.reason} — refund {c.source} {c.sourceId}, customer refund ₹{c.refundAmount}</p>
            <table className="w-full text-sm">
              <thead><tr className="text-left text-gray-500"><th>Line</th><th>Seller</th><th>Product</th><th>Qty</th><th>Seller value</th></tr></thead>
              <tbody>
                {c.lines.map((l) => (
                  <tr key={l.lineIndex} className={c.candidateVendorIds.includes(l.vendorId) ? "" : "text-gray-400"}>
                    <td>{l.lineIndex + 1}</td><td>{l.vendorId}</td><td>{l.name || l.productId}</td><td>{l.qty}</td>
                    <td>{l.sellerNetValue === null ? "—" : `₹${l.sellerNetValue}`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {c.status !== "pending" && (
              <div className="rounded-xl bg-gray-50 p-3 text-xs space-y-1">
                <p className="font-semibold">Decision history (kept permanently)</p>
                {[{ revision: 0, decision: c.status, ...(c.resolution || {}) }, ...(c.corrections || [])].map((h, i) => (
                  <p key={i}>
                    {h.revision === 0 ? "Original" : `Correction ${h.revision}`}: {i === 0 ? (c.resolution?.decision || (c.corrections?.length ? "decided" : c.status)) : h.decision}
                    {(h.allocations || []).map((a) => ` · line ${a.lineIndex + 1} ${a.vendorId} ×${a.qty} ₹${a.refundedValue}`).join("")}
                    {h.note ? ` — "${h.note}"` : ""} {h.decidedAt ? `(${String(h.decidedAt).slice(0, 10)})` : ""}
                  </p>
                ))}
                <p className="text-amber-700">To change it, enter the corrected decision below. The earlier decision stays on record.</p>
              </div>
            )}
            <div className="grid gap-2 md:grid-cols-4 text-sm">
              <select aria-label="Seller line" className="border rounded-lg p-2" value={d.lineIndex} onChange={(e) => setDraft(c.id, { lineIndex: e.target.value })}>
                <option value="">Seller line…</option>
                {c.lines.filter((l) => c.candidateVendorIds.includes(l.vendorId)).map((l) => (
                  <option key={l.lineIndex} value={String(l.lineIndex)}>Line {l.lineIndex + 1}: {l.vendorId} — {l.name || l.productId}</option>
                ))}
              </select>
              <input aria-label="Units refunded" className="border rounded-lg p-2" type="number" min={1} value={d.qty} onChange={(e) => setDraft(c.id, { qty: e.target.value })} />
              <input aria-label="Seller value refunded (₹)" placeholder="Seller value refunded ₹" className="border rounded-lg p-2" type="number" min={0} step="0.01" value={d.value} onChange={(e) => setDraft(c.id, { value: e.target.value })} />
              <input aria-label="Note" placeholder="Reason / evidence (required)" className="border rounded-lg p-2" value={d.note} onChange={(e) => setDraft(c.id, { note: e.target.value })} />
            </div>
            <div className="flex gap-2">
              <button disabled={busy === c.id} onClick={() => decide(c, "resolve")} className="rounded-lg bg-indigo-600 px-4 py-2 text-white disabled:opacity-50">{c.status === "pending" ? "Resolve with this allocation" : "Correct: use this allocation"}</button>
              <button disabled={busy === c.id} onClick={() => decide(c, "dismiss")} className="rounded-lg border px-4 py-2 disabled:opacity-50">{c.status === "pending" ? "Dismiss — no commission change" : "Correct: dismiss (no commission change)"}</button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
