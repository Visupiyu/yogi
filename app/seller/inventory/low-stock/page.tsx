"use client";

// Smart Low-Stock Alerts (V1): every product — and, for variant products,
// every variant — that is out of stock or at / below its alert level, with
// the alert level editable per product. Rules: lib/products/lowStock.ts.
// Data and the alert-level save: app/api/seller/low-stock (read-only for
// stock; never changes inventory).

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "@/lib/firebase";
import ProductImage from "@/components/ProductImage";
import { MAX_LOW_STOCK_THRESHOLD, type LowStockItem, type LowStockReport } from "@/lib/products/lowStock";

type Filter = "all" | "out" | "low";

async function authedFetch(input: string, init: RequestInit = {}) {
  const user = auth.currentUser;
  if (!user) throw new Error("Please sign in again.");
  const token = await user.getIdToken();
  return fetch(input, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token}`, "Content-Type": "application/json" } });
}

function LevelBadge({ level }: { level: LowStockItem["level"] }) {
  return level === "out" ? (
    <span className="inline-flex rounded-full bg-red-100 px-2.5 py-1 text-xs font-semibold text-red-700">Out of stock</span>
  ) : (
    <span className="inline-flex rounded-full bg-amber-100 px-2.5 py-1 text-xs font-semibold text-amber-800">Low stock</span>
  );
}

export default function LowStockPage() {
  const [ready, setReady] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [report, setReport] = useState<LowStockReport | null>(null);
  const [error, setError] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [editing, setEditing] = useState<{ productId: string; value: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const fetchReport = useCallback(async (): Promise<LowStockReport | { error: string }> => {
    try {
      const res = await authedFetch("/api/seller/low-stock");
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { error: data?.error || "Could not load low-stock alerts." };
      return data as LowStockReport;
    } catch (e) {
      return { error: (e as Error)?.message || "Could not load low-stock alerts." };
    }
  }, []);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (user) => {
      setSignedIn(Boolean(user));
      setReady(true);
      if (!user) return;
      fetchReport().then((next) => {
        if ("error" in next) setError(next.error);
        else { setError(""); setReport(next); }
      });
    });
    return () => unsubscribe();
  }, [fetchReport]);

  const items = useMemo(
    () => (report?.items || []).filter((i) => filter === "all" || i.level === filter),
    [report, filter]
  );

  async function saveThreshold() {
    if (!editing || !report) return;
    const raw = editing.value.trim();
    const threshold = Number(raw);
    if (raw === "" || !Number.isSafeInteger(threshold) || threshold < 0 || threshold > MAX_LOW_STOCK_THRESHOLD) {
      setNotice({ tone: "error", text: `Enter a whole number from 0 to ${MAX_LOW_STOCK_THRESHOLD}.` });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const res = await authedFetch("/api/seller/low-stock", { method: "POST", body: JSON.stringify({ productId: editing.productId, threshold }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setNotice({ tone: "error", text: data?.error || "Could not save the alert level." }); return; }
      // Re-read so the list and counts reflect the new level everywhere.
      const next = await fetchReport();
      if (!("error" in next)) setReport(next);
      setEditing(null);
      setNotice({ tone: "ok", text: `Alert level saved: you'll see this product here when stock is ${threshold} or less.` });
    } catch (e) {
      setNotice({ tone: "error", text: (e as Error)?.message || "Could not save the alert level." });
    } finally {
      setSaving(false);
    }
  }

  if (!ready) return <div className="p-10 text-center text-gray-500">Loading...</div>;
  if (!signedIn) return <div className="p-10 text-center text-gray-500">Please sign in to see your stock alerts.</div>;

  const tab = (value: Filter, label: string, count: number) => (
    <button
      type="button"
      onClick={() => setFilter(value)}
      className={`rounded-xl px-4 py-2 text-sm font-semibold ${filter === value ? "bg-indigo-600 text-white" : "bg-white text-gray-700 shadow-sm hover:bg-gray-50"}`}
    >
      {label} ({count})
    </button>
  );

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div>
          <p className="text-sm font-semibold uppercase tracking-widest text-indigo-600">Seller Engine</p>
          <h1 className="mt-1 text-3xl font-bold text-gray-900">Low Stock Alerts</h1>
          <p className="mt-1 text-gray-500">Products and variants that are out of stock or at their alert level. Restock them before customers can&apos;t buy.</p>
        </div>
        <Link href="/seller/inventory" className="rounded-xl border border-gray-300 bg-white px-5 py-3 text-center font-semibold text-gray-700 hover:bg-gray-50">
          Back to Inventory
        </Link>
      </div>

      {error && <div className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">{error}</div>}
      {!report && !error && <div className="rounded-2xl bg-white p-10 text-center text-gray-500 shadow-sm">Loading alerts…</div>}

      {report && (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="rounded-2xl bg-white p-5 shadow-sm">
              <p className="text-sm text-gray-500">Out of stock</p>
              <p className="mt-2 text-3xl font-bold text-red-600">{report.summary.out}</p>
            </div>
            <div className="rounded-2xl bg-white p-5 shadow-sm">
              <p className="text-sm text-gray-500">Low stock</p>
              <p className="mt-2 text-3xl font-bold text-amber-600">{report.summary.low}</p>
            </div>
            <div className="rounded-2xl bg-white p-5 shadow-sm">
              <p className="text-sm text-gray-500">Products affected</p>
              <p className="mt-2 text-3xl font-bold text-gray-900">{report.summary.products}</p>
            </div>
          </div>

          <div className="flex flex-wrap gap-2">
            {tab("all", "All", report.items.length)}
            {tab("out", "Out of stock", report.summary.out)}
            {tab("low", "Low stock", report.summary.low)}
          </div>

          {notice && (
            <p className={`rounded-xl p-3 text-sm ${notice.tone === "ok" ? "bg-green-50 text-green-800" : "bg-red-50 text-red-700"}`}>{notice.text}</p>
          )}

          <div className="rounded-2xl bg-white shadow-sm">
            {items.length === 0 ? (
              <div className="p-10 text-center font-medium text-green-600">
                {report.items.length === 0 ? "🎉 Everything is above its alert level." : "Nothing in this view."}
              </div>
            ) : (
              <ul className="divide-y">
                {items.map((item) => {
                  const isEditing = editing?.productId === item.productId;
                  return (
                    <li key={`${item.productId}:${item.variantId || ""}`} className="flex flex-col gap-4 p-4 md:flex-row md:items-center">
                      <div className="flex min-w-0 flex-1 items-center gap-4">
                        <div className="h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-gray-100">
                          <ProductImage src={item.image} alt={item.title} width={56} height={56} className="h-14 w-14 object-cover" />
                        </div>
                        <div className="min-w-0">
                          <p className="truncate font-semibold text-gray-900">{item.title}</p>
                          {item.variantLabel && <p className="text-sm font-medium text-indigo-700">Variant: {item.variantLabel}</p>}
                          <p className="text-xs text-gray-500">
                            {[item.productNumber, item.sku && `SKU ${item.sku}`].filter(Boolean).join(" · ") || "No product number"}
                            {item.status !== "live" && <span className="ml-1 capitalize">· {item.status}</span>}
                          </p>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 md:justify-end">
                        <div className="text-sm">
                          <p className="text-gray-500">In stock</p>
                          <p className={`text-xl font-bold ${item.level === "out" ? "text-red-600" : "text-amber-600"}`}>{item.stock}</p>
                        </div>
                        <div className="text-sm">
                          <p className="text-gray-500">Alert at</p>
                          {isEditing ? (
                            <div className="flex items-center gap-2">
                              <input
                                value={editing.value}
                                onChange={(e) => setEditing({ productId: item.productId, value: e.target.value })}
                                inputMode="numeric"
                                aria-label="Alert level"
                                className="w-20 rounded-lg border p-1.5"
                                autoFocus
                              />
                              <button type="button" disabled={saving} onClick={saveThreshold} className="rounded-lg bg-indigo-600 px-3 py-1.5 font-semibold text-white disabled:bg-gray-300">
                                {saving ? "…" : "Save"}
                              </button>
                              <button type="button" disabled={saving} onClick={() => setEditing(null)} className="rounded-lg border px-3 py-1.5 text-gray-700">Cancel</button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              onClick={() => { setNotice(null); setEditing({ productId: item.productId, value: String(item.threshold) }); }}
                              className="text-xl font-bold text-gray-900 underline decoration-dotted underline-offset-4"
                              title={item.variantLabel ? "Applies to every variant of this product" : "Change alert level"}
                            >
                              {item.threshold}
                            </button>
                          )}
                        </div>
                        <LevelBadge level={item.level} />
                        <Link href={`/seller/products/edit/${item.productId}`} className="rounded-lg border border-gray-200 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50">
                          Update stock
                        </Link>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <p className="text-xs text-gray-500">
            For products with variants, each variant&apos;s own stock is checked against the product&apos;s alert level. Stock is never changed here — use Update stock.
          </p>
        </>
      )}
    </div>
  );
}
