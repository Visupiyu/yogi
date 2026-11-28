"use client";

// Variant Matrix (V1): every variant of one product in a grid — price and
// stock per variant, add variants (one, or every missing combination of the
// values listed), remove variants — with the changes shown before saving.
// Rules: lib/products/variantMatrix.ts. Enforcement and the shared product
// edit rules: app/api/seller/product-variants.

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { onAuthStateChanged } from "firebase/auth";
import { doc, getDoc } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import { MIN_SELLING_PRICE } from "@/lib/products/sellerProductValidation";
import { isApprovedForSale } from "@/lib/products/visibility";
import {
  MAX_VARIANTS,
  categoryVariantFields,
  changesVariantSet,
  combinations,
  diffMatrix,
  matrixBase,
  matrixDimensions,
  matrixSupport,
  missingCombinations,
  storedMatrixVariants,
  validateMatrix,
  type MatrixBase,
  type MatrixChange,
  type MatrixVariant,
} from "@/lib/products/variantMatrix";

type GridRow = { key: string; id?: string; attributes: Record<string, string>; stock: string; price: string };
type Loaded = { product: Record<string, unknown>; base: MatrixBase; stored: MatrixVariant[]; dims: string[] };

let rowSeq = 0;
const newKey = () => `row-${++rowSeq}`;
const toGrid = (stored: MatrixVariant[]): GridRow[] =>
  stored.map((v) => ({ key: newKey(), id: v.id, attributes: { ...v.attributes }, stock: String(v.stock), price: v.price ? String(v.price) : "" }));
const num = (s: string) => (s.trim() === "" ? NaN : Number(s));
const money = (n: number) => `₹${n.toLocaleString("en-IN")}`;

function describe(c: MatrixChange): string {
  if (c.kind === "added") return `Add ${c.label} — stock ${c.stock}, ${c.price ? money(c.price) : "product price"}`;
  if (c.kind === "removed") return `Remove ${c.label}${c.stock ? ` (has ${c.stock} in stock)` : ""}`;
  if (c.kind === "price") return `${c.label}: price ${c.from ? money(c.from) : "product price"} → ${c.to ? money(c.to) : "product price"}`;
  return `${c.label}: stock ${c.from} → ${c.to}`;
}

export default function VariantMatrixPage() {
  const params = useParams();
  const productId = String(params?.id || "");
  const [uid, setUid] = useState<string | null | undefined>(undefined);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState("");
  const [rows, setRows] = useState<GridRow[]>([]);
  const [genValues, setGenValues] = useState<Record<string, string>>({});
  const [bulkStock, setBulkStock] = useState("");
  const [bulkPrice, setBulkPrice] = useState("");
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [stale, setStale] = useState(false);
  const [serverRowErrors, setServerRowErrors] = useState<Record<number, string[]>>({});

  useEffect(() => onAuthStateChanged(auth, (user) => setUid(user ? user.uid : null)), []);

  // Reads the product (no state changes) — applied by applyLoaded below.
  const fetchLoaded = useCallback(async (): Promise<Loaded | { error: string } | null> => {
    if (!uid || !productId) return null;
    try {
      const snap = await getDoc(doc(db, "products", productId));
      const product = snap.exists() ? (snap.data() as Record<string, unknown>) : null;
      if (!product || product.vendorId !== uid) return { error: "Product not found in your products." };
      const stored = storedMatrixVariants(product);
      return { product, base: matrixBase(product), stored, dims: matrixDimensions(product) };
    } catch (error) {
      console.error("Could not load product:", error);
      return { error: "We couldn't load this product. Please check your connection and try again." };
    }
  }, [uid, productId]);

  const applyLoaded = useCallback((next: Loaded | { error: string } | null) => {
    if (!next) return;
    if ("error" in next) {
      setLoaded(null);
      setLoadError(next.error);
      return;
    }
    setLoadError("");
    setLoaded(next);
    setRows(toGrid(next.stored));
    // Pre-filled with the values the product already uses, so adding one
    // new colour means typing just that colour.
    setGenValues(Object.fromEntries(next.dims.map((d) => [d, [...new Set(next.stored.map((v) => v.attributes[d]).filter(Boolean))].join(", ")])));
    setStale(false);
    setServerRowErrors({});
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchLoaded().then((next) => { if (!cancelled) applyLoaded(next); });
    return () => { cancelled = true; };
  }, [fetchLoaded, applyLoaded]);

  const load = async () => applyLoaded(await fetchLoaded());

  const dims = useMemo(() => loaded?.dims || [], [loaded]);
  const fields = useMemo(() => (loaded ? categoryVariantFields(loaded.product) : []), [loaded]);
  const mrp = Number(loaded?.product.mrp) || 0;
  const basePrice = Number(loaded?.product.sellingPrice) || 0;

  // The grid as the server will see it, validated with the same rules.
  const submitted = useMemo(
    () => rows.map((r) => ({ ...(r.id ? { id: r.id } : {}), attributes: r.attributes, stock: num(r.stock), price: r.price.trim() === "" ? 0 : num(r.price) })),
    [rows]
  );
  const check = useMemo(() => (loaded ? validateMatrix(loaded.stored, submitted, dims) : null), [loaded, submitted, dims]);
  const rowErrors = useMemo(() => {
    const out: Record<number, string[]> = { ...(check && !check.ok ? check.rowErrors : {}) };
    submitted.forEach((r, i) => {
      // The ₹499 / MRP policy for a priced variant, as the server applies it.
      if (typeof r.price === "number" && r.price > 0) {
        if (r.price < MIN_SELLING_PRICE) (out[i] ||= []).push(`Price must be at least ₹${MIN_SELLING_PRICE} (or blank for the product price).`);
        if (mrp > 0 && r.price > mrp) (out[i] ||= []).push(`Price cannot be more than the MRP (${money(mrp)}).`);
      }
    });
    for (const [i, errs] of Object.entries(serverRowErrors)) out[Number(i)] = [...(out[Number(i)] || []), ...errs];
    return out;
  }, [check, submitted, mrp, serverRowErrors]);
  const changes = useMemo(() => (loaded && check?.ok ? diffMatrix(loaded.stored, check.variants, dims) : []), [loaded, check, dims]);
  const hasErrors = Object.keys(rowErrors).length > 0 || (check !== null && !check.ok && check.errors.length > 0);
  const willReview = loaded ? changesVariantSet(changes) && isApprovedForSale(loaded.product as never) : false;
  const totalStock = submitted.reduce((s, r) => s + (Number.isFinite(r.stock) ? r.stock : 0), 0);

  const edit = (key: string, patch: Partial<GridRow>) => {
    setServerRowErrors({});
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  };
  const addOne = () => {
    if (rows.length >= MAX_VARIANTS) return;
    setRows((prev) => [...prev, { key: newKey(), attributes: Object.fromEntries(dims.map((d) => [d, ""])), stock: "0", price: "" }]);
  };
  const addMissing = () => {
    const values = Object.fromEntries(dims.map((d) => [d, (genValues[d] || "").split(",")]));
    const combos = combinations(values, dims);
    const missing = missingCombinations(rows, combos, dims).slice(0, Math.max(0, MAX_VARIANTS - rows.length));
    if (missing.length === 0) {
      setMessage({ tone: "error", text: combos.length ? "Every combination of those values is already in the grid." : `Enter at least one value for each of: ${dims.join(", ")}.` });
      return;
    }
    setMessage(null);
    setRows((prev) => [...prev, ...missing.map((attributes) => ({ key: newKey(), attributes, stock: "0", price: "" }))]);
  };
  const applyToAll = (field: "stock" | "price", value: string) => {
    setServerRowErrors({});
    setRows((prev) => prev.map((r) => ({ ...r, [field]: value })));
  };

  async function save() {
    if (!loaded || !check?.ok || hasErrors || changes.length === 0) return;
    const user = auth.currentUser;
    if (!user) { setMessage({ tone: "error", text: "Please sign in again." }); return; }
    setSaving(true);
    setMessage(null);
    try {
      const token = await user.getIdToken();
      const res = await fetch("/api/seller/product-variants", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ productId, base: loaded.base, variants: submitted }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) { setStale(true); setMessage({ tone: "error", text: data?.error || "This product changed. Reload and try again." }); return; }
      if (!res.ok) {
        if (data?.rowErrors) setServerRowErrors(data.rowErrors);
        setMessage({ tone: "error", text: (data?.errors || [data?.error || "Could not save the variants."]).join(" ") });
        return;
      }
      await load();
      setMessage({
        tone: "ok",
        text: data?.unchanged
          ? "Nothing to save — the variants already match."
          : `Saved ${data.changes?.length || 0} change${data.changes?.length === 1 ? "" : "s"}. Total stock is now ${data.stock}.` +
            (data.reReview ? " The product was sent for review and is hidden until YOMICO approves it." : ""),
      });
    } catch (error) {
      console.error(error);
      setMessage({ tone: "error", text: "Could not save the variants. Please try again — nothing was saved twice." });
    } finally {
      setSaving(false);
    }
  }

  if (uid === undefined) return <div className="p-10 text-center text-gray-500">Loading...</div>;
  if (uid === null) return <div className="p-10 text-center text-gray-500">Please sign in to manage your products.</div>;

  const support = loaded ? matrixSupport(loaded.product) : null;
  const title = String(loaded?.product.title || loaded?.product.name || "Product");

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div>
          <p className="text-sm font-semibold uppercase tracking-widest text-indigo-600">Seller Engine</p>
          <h1 className="mt-1 text-3xl font-bold text-gray-900">Manage Variants</h1>
          <p className="mt-1 text-gray-500">{loaded ? title : "Every size, colour and option of one product in one place."}</p>
        </div>
        <div className="flex gap-3">
          {loaded && (
            <Link href={`/seller/products/edit/${productId}`} className="rounded-xl border border-gray-300 bg-white px-5 py-3 font-semibold text-gray-700 hover:bg-gray-50">
              Edit Product
            </Link>
          )}
          <Link href="/seller/products" className="rounded-xl border border-gray-300 bg-white px-5 py-3 font-semibold text-gray-700 hover:bg-gray-50">
            Back to My Products
          </Link>
        </div>
      </div>

      {loadError && <div className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">{loadError}</div>}
      {!loaded && !loadError && <div className="p-10 text-center text-gray-500">Loading...</div>}

      {loaded && support && !support.ok && (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 p-6 text-gray-700">{support.reason}</div>
      )}

      {loaded && support?.ok && (
        <>
          <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
            <div className="rounded-2xl bg-white p-5 shadow-sm">
              <p className="text-sm text-gray-500">Variants</p>
              <p className="mt-2 text-3xl font-bold text-gray-900">{rows.length}</p>
            </div>
            <div className="rounded-2xl bg-white p-5 shadow-sm">
              <p className="text-sm text-gray-500">Total stock</p>
              <p className="mt-2 text-3xl font-bold text-gray-900">{totalStock}</p>
            </div>
            <div className="rounded-2xl bg-white p-5 shadow-sm">
              <p className="text-sm text-gray-500">Product price / MRP</p>
              <p className="mt-2 text-xl font-bold text-gray-900">{money(basePrice)} / {mrp ? money(mrp) : "—"}</p>
            </div>
          </div>

          {/* ADD COMBINATIONS */}
          <div className="rounded-2xl bg-white p-5 shadow-sm">
            <h2 className="text-lg font-bold text-gray-900">Add combinations</h2>
            <p className="mt-1 text-sm text-gray-500">List the values for each option, separated by commas. Every combination not already in the grid is added with stock 0.</p>
            <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-2">
              {dims.map((d) => {
                const suggestions = fields.find((f) => f.name === d)?.values || [];
                return (
                  <label key={d} className="block text-sm">
                    <span className="font-semibold text-gray-700">{d}</span>
                    <input
                      value={genValues[d] || ""}
                      onChange={(e) => setGenValues((g) => ({ ...g, [d]: e.target.value }))}
                      placeholder={suggestions.slice(0, 4).join(", ") || "e.g. Small, Large"}
                      className="mt-1 w-full rounded-lg border p-3"
                    />
                    {suggestions.length > 0 && <span className="mt-1 block text-xs text-gray-400">Suggested: {suggestions.join(", ")}</span>}
                  </label>
                );
              })}
            </div>
            <div className="mt-4 flex flex-wrap gap-3">
              <button type="button" onClick={addMissing} className="rounded-xl bg-indigo-600 px-5 py-3 font-semibold text-white hover:bg-indigo-700">Add missing combinations</button>
              <button type="button" onClick={addOne} className="rounded-xl border border-indigo-200 bg-white px-5 py-3 font-semibold text-indigo-700 hover:bg-indigo-50">Add one variant</button>
            </div>
          </div>

          {/* GRID */}
          <div className="rounded-2xl bg-white p-5 shadow-sm">
            <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
              <div>
                <h2 className="text-lg font-bold text-gray-900">Variants</h2>
                <p className="mt-1 text-sm text-gray-500">
                  Leave Price blank to use the product price ({money(basePrice)}). A variant price must be at least ₹{MIN_SELLING_PRICE} and not above the MRP.
                </p>
              </div>
              <div className="flex flex-wrap items-end gap-2 text-sm">
                <input value={bulkStock} onChange={(e) => setBulkStock(e.target.value)} placeholder="Stock" inputMode="numeric" className="w-24 rounded-lg border p-2" />
                <button type="button" onClick={() => bulkStock.trim() !== "" && applyToAll("stock", bulkStock)} className="rounded-lg border px-3 py-2 font-medium text-gray-700 hover:bg-gray-50">Set all stock</button>
                <input value={bulkPrice} onChange={(e) => setBulkPrice(e.target.value)} placeholder="Price" inputMode="decimal" className="w-24 rounded-lg border p-2" />
                <button type="button" onClick={() => applyToAll("price", bulkPrice)} className="rounded-lg border px-3 py-2 font-medium text-gray-700 hover:bg-gray-50">Set all prices</button>
              </div>
            </div>

            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b text-gray-500">
                    {dims.map((d) => <th key={d} className="py-2 pr-3">{d}</th>)}
                    <th className="py-2 pr-3">Price (₹)</th>
                    <th className="py-2 pr-3">Stock</th>
                    <th className="py-2" />
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r, i) => (
                    <tr key={r.key} className="border-b align-top last:border-0">
                      {dims.map((d) => (
                        <td key={d} className="py-2 pr-3">
                          {r.id ? (
                            <span className="inline-block py-2 font-medium text-gray-900">{r.attributes[d]}</span>
                          ) : (
                            <>
                              <input
                                list={`values-${d}`}
                                value={r.attributes[d] || ""}
                                onChange={(e) => edit(r.key, { attributes: { ...r.attributes, [d]: e.target.value } })}
                                className="w-32 rounded-lg border p-2"
                                placeholder={d}
                              />
                            </>
                          )}
                        </td>
                      ))}
                      <td className="py-2 pr-3">
                        <input value={r.price} onChange={(e) => edit(r.key, { price: e.target.value })} inputMode="decimal" placeholder={String(basePrice)} className="w-28 rounded-lg border p-2" />
                      </td>
                      <td className="py-2 pr-3">
                        <input value={r.stock} onChange={(e) => edit(r.key, { stock: e.target.value })} inputMode="numeric" className="w-24 rounded-lg border p-2" />
                      </td>
                      <td className="py-2">
                        <button type="button" onClick={() => { setServerRowErrors({}); setRows((prev) => prev.filter((x) => x.key !== r.key)); }} className="rounded-lg bg-red-50 px-3 py-2 font-medium text-red-600 hover:bg-red-100">
                          Remove
                        </button>
                        {!r.id && <span className="ml-2 text-xs font-semibold text-green-700">New</span>}
                        {rowErrors[i] && (
                          <ul className="mt-1 list-disc pl-4 text-xs text-red-700">
                            {[...new Set(rowErrors[i])].map((e, j) => <li key={j}>{e}</li>)}
                          </ul>
                        )}
                      </td>
                    </tr>
                  ))}
                  {rows.length === 0 && (
                    <tr><td colSpan={dims.length + 3} className="py-8 text-center text-gray-500">No variants yet — add combinations above.</td></tr>
                  )}
                </tbody>
              </table>
              {dims.map((d) => (
                <datalist key={d} id={`values-${d}`}>
                  {(fields.find((f) => f.name === d)?.values || []).map((v) => <option key={v} value={v} />)}
                </datalist>
              ))}
            </div>
            {check && !check.ok && check.errors.length > 0 && (
              <p className="mt-3 text-sm text-red-700">{check.errors.join(" ")}</p>
            )}
          </div>

          {/* CHANGES + SAVE */}
          <div className="rounded-2xl bg-white p-5 shadow-sm">
            <div className="flex flex-col gap-4 md:flex-row md:items-start md:justify-between">
              <div>
                <h2 className="text-lg font-bold text-gray-900">Changes</h2>
                {changes.length === 0 ? (
                  <p className="mt-1 text-sm text-gray-500">{hasErrors ? "Fix the highlighted rows to see your changes." : "No changes yet."}</p>
                ) : (
                  <ul className="mt-2 space-y-1 text-sm text-gray-800">
                    {changes.map((c, i) => <li key={i}>• {describe(c)}</li>)}
                  </ul>
                )}
                {willReview && (
                  <p className="mt-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-800">
                    Adding or removing variants changes what YOMICO approved, so this product will be hidden and sent for review when you save. Price and stock changes alone don&apos;t need review.
                  </p>
                )}
                {changes.some((c) => c.kind === "removed") && (
                  <p className="mt-2 text-xs text-gray-500">Removed variants can no longer be ordered. Existing orders for them are not affected.</p>
                )}
              </div>
              <div className="flex shrink-0 gap-3">
                <button
                  type="button"
                  onClick={() => { setRows(toGrid(loaded.stored)); setServerRowErrors({}); setMessage(null); }}
                  disabled={saving}
                  className="rounded-xl border border-gray-300 px-5 py-3 font-semibold text-gray-700 hover:bg-gray-50"
                >
                  Undo changes
                </button>
                <button
                  type="button"
                  onClick={save}
                  disabled={saving || hasErrors || changes.length === 0 || stale}
                  className="rounded-xl bg-indigo-600 px-5 py-3 font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-gray-300"
                >
                  {saving ? "Saving…" : changes.length ? `Save ${changes.length} change${changes.length === 1 ? "" : "s"}` : "Save changes"}
                </button>
              </div>
            </div>
            {message && (
              <p className={`mt-3 rounded-xl p-3 text-sm ${message.tone === "ok" ? "bg-green-50 text-green-800" : "bg-red-50 text-red-700"}`}>
                {message.text}
                {stale && (
                  <button type="button" onClick={load} className="ml-3 font-semibold underline">Reload</button>
                )}
              </p>
            )}
          </div>
        </>
      )}
    </div>
  );
}
