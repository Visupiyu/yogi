"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { onAuthStateChanged } from "firebase/auth";
import { auth } from "@/lib/firebase";
import type { LowStockReport } from "@/lib/products/lowStock";

// The dashboard's low-stock card: the most urgent alerts from
// app/api/seller/low-stock (lib/products/lowStock.ts) — each product at or
// below its own alert level, and for variant products each variant on its own
// stock (never the aggregate). The full list is /seller/inventory/low-stock.

const SHOWN = 5;

export default function LowStockProducts() {
  const [report, setReport] = useState<LowStockReport | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      if (!user) return;
      try {
        const token = await user.getIdToken();
        const res = await fetch("/api/seller/low-stock", { headers: { Authorization: `Bearer ${token}` } });
        const data = await res.json().catch(() => null);
        if (cancelled) return;
        if (res.ok && data) setReport(data as LowStockReport);
        else setFailed(true);
      } catch {
        if (!cancelled) setFailed(true);
      }
    });
    return () => { cancelled = true; unsubscribe(); };
  }, []);

  const items = report?.items.slice(0, SHOWN) || [];

  return (
    <div className="rounded-2xl border bg-white p-6 shadow-sm">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-xl font-bold">📦 Low Stock Alerts</h2>
        <Link href="/seller/inventory/low-stock" className="text-blue-600 hover:underline">
          {report && report.items.length > SHOWN ? `View all ${report.items.length}` : "View all"}
        </Link>
      </div>

      {failed ? (
        <div className="py-10 text-center text-gray-500">Couldn&apos;t load stock alerts. Open the full list to retry.</div>
      ) : !report ? (
        <div className="py-10 text-center">Loading...</div>
      ) : items.length === 0 ? (
        <div className="py-10 text-center font-medium text-green-600">🎉 All products are above their alert level.</div>
      ) : (
        <ul className="divide-y">
          {items.map((item) => (
            <li key={`${item.productId}:${item.variantId || ""}`} className="flex items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="truncate font-medium">{item.title}</p>
                {item.variantLabel && <p className="text-sm text-indigo-700">{item.variantLabel}</p>}
              </div>
              <div className="flex shrink-0 items-center gap-3">
                <span className="font-bold">{item.stock}</span>
                <span className={`rounded-full px-3 py-1 text-sm font-medium ${item.level === "out" ? "bg-red-100 text-red-700" : "bg-amber-100 text-amber-800"}`}>
                  {item.level === "out" ? "Out of Stock" : "Low Stock"}
                </span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
