"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { collection, getDocs, query, where } from "firebase/firestore";
import { onAuthStateChanged } from "firebase/auth";
import { auth, db } from "@/lib/firebase";
import {
  ITEM_FULFILMENT_STAGES,
  deriveFulfilmentStage,
  fulfilmentActionLabel,
  fulfilmentStageLabel,
  isStageComplete,
  sellerNextItemStage,
} from "@/lib/itemFulfilment";
import { requestItemAdvance } from "@/lib/sellerFulfilmentClient";
import { deliveryTiming, formatIst, relativeToNow } from "@/lib/orderTiming";
import { shortOrderLabel } from "@/lib/orderSla";
import { fetchSellerOrders } from "@/lib/sellerOrders/sellerOrdersClient";
import { BULK_ACCEPT_MAX, bulkAcceptEligibility } from "@/lib/sellerOrders/bulkAccept";

const BULK_STATUS_TEXT = {
  accepted: "Accepted",
  partial: "Partly accepted",
  already: "Already accepted — nothing to do",
  failed: "Not accepted",
};

// Seller Orders — backed by the seller's own `sellerOrders` records.
//
// Fulfilment is per LINE ITEM, held in each record's itemFulfilment map, and
// that map is the source of truth. The parent orders.status is not consulted
// here at all: it is the customer-facing order state, not this seller's work.
//
// Two consequences worth knowing:
//
//   * Pending orders cannot appear. A record only exists once an admin has
//     confirmed the order (app/api/confirm-order creates it in the
//     confirmation transaction), so there is nothing to filter out.
//
//   * The query is a plain equality on vendorId. The old
//     array-contains + status != 'Pending' query against `orders` needed a
//     composite index; this one needs none, and firestore.rules independently
//     restricts every record to its own vendor.
//
// The customer's delivery details (name, phone, address) are shown on the order
// detail page, from the seller-scoped order view (app/api/seller/orders/[id]).

export default function SellerOrdersPage() {
  const router = useRouter();
  const [records, setRecords] = useState([]);
  // Delivery assignment per record, keyed by sellerOrder record id, from the
  // seller-scoped order view (app/api/seller/orders) — see the load effect.
  // Only delivery names and this seller's own tracking number are kept.
  const [deliveryByRecord, setDeliveryByRecord] = useState({});
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [busyKey, setBusyKey] = useState(null);
  // The parent order's status per orderId, from the seller-scoped view: a
  // cancelled order keeps its items' stages on the seller record, so it is
  // the only way the page can tell it is closed (display only — the server
  // refuses it regardless).
  const [orderStatusByOrder, setOrderStatusByOrder] = useState({});
  // Bulk Order Processing (V1): selected orderIds, the confirm step, results.
  const [selected, setSelected] = useState(() => new Set());
  const [confirming, setConfirming] = useState(false);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkResult, setBulkResult] = useState(null);

  const loadRecords = useCallback(async (firebaseUser) => {
      try {
        const snapshot = await getDocs(
          query(
            collection(db, "sellerOrders"),
            where("vendorId", "==", firebaseUser.uid)
          )
        );

        const list = [];
        snapshot.forEach((docSnap) => {
          list.push({ id: docSnap.id, ...docSnap.data() });
        });

        // Newest first. Sorted in code so no orderBy index is needed.
        list.sort(
          (a, b) =>
            (b.confirmedAt?.seconds || 0) - (a.confirmedAt?.seconds || 0)
        );

        setRecords(list);

        // Delivery assignment (company / person / tracking number) comes from
        // the seller-scoped order view (app/api/seller/orders) — sellers no
        // longer read the shared orders/{id} document. Delivery names are only
        // given on an order that is entirely this seller's; the tracking
        // number is this seller's own shipment's.
        const deliveryMap = {};
        const views = (await fetchSellerOrders()) || [];
        const viewByOrder = new Map(views.map((v) => [v.orderId, v]));
        setOrderStatusByOrder(Object.fromEntries(views.map((v) => [v.orderId, v.orderStatus])));
        for (const record of list) {
          const v = viewByOrder.get(record.orderId);
          if (!v) continue;
          if (v.delivery.companyName || v.delivery.partnerName || v.shipmentNumber) {
            deliveryMap[record.id] = {
              deliveryCompanyName: v.delivery.companyName || "",
              deliveryPartnerName: v.delivery.partnerName || "",
              shipmentNumber: v.shipmentNumber || "",
            };
          }
        }
        setDeliveryByRecord(deliveryMap);
      } catch (error) {
        console.error("Failed to load seller orders:", error);
      } finally {
        setLoading(false);
      }
  }, []);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      if (!firebaseUser) {
        router.push("/vendor-login");
        return;
      }
      loadRecords(firebaseUser);
    });

    return () => unsub();
  }, [router, loadRecords]);

  const toggleSelected = (orderId) => {
    setBulkResult(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(orderId)) next.delete(orderId);
      else next.add(orderId);
      return next;
    });
  };
  const clearSelection = () => setSelected(new Set());

  // Accept every selected order (Confirmed -> Packed for each of this
  // seller's items still at Confirmed) through app/api/seller/bulk-accept-orders,
  // which re-checks ownership and eligibility for every order and item.
  const runBulkAccept = async () => {
    const user = auth.currentUser;
    if (!user || bulkBusy) return;
    setBulkBusy(true);
    try {
      const res = await fetch("/api/seller/bulk-accept-orders", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${await user.getIdToken()}` },
        body: JSON.stringify({ orderIds: [...selected] }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setBulkResult({ error: data?.error || `Could not accept the selected orders (error ${res.status}). Nothing was changed.` });
      } else {
        setBulkResult(data);
        clearSelection();
        await loadRecords(user);
      }
    } catch {
      setBulkResult({ error: "The request did not finish. You can safely try again — orders already accepted are not changed twice." });
    } finally {
      setBulkBusy(false);
      setConfirming(false);
    }
  };

  // Advancing goes through the server so the parent order's derived status is
  // recalculated in the same transaction. A direct write is refused by the
  // rules — itemFulfilment is server-only.
  const advanceItem = async (record, itemKey) => {
    const current = String(record.itemFulfilment?.[itemKey]?.status);
    if (!sellerNextItemStage(current)) return;

    const user = auth.currentUser;
    if (!user) return;

    setBusyKey(`${record.id}:${itemKey}`);

    try {
      const result = await requestItemAdvance({
        idToken: await user.getIdToken(),
        recordId: record.id,
        itemKey,
        fromStatus: current,
      });

      if (!result.ok) {
        alert(result.error);
        return;
      }

      setRecords((prev) =>
        prev.map((r) =>
          r.id === record.id
            ? {
                ...r,
                itemFulfilment: {
                  ...r.itemFulfilment,
                  [itemKey]: {
                    status: result.itemStatus,
                    updatedAt: new Date(),
                  },
                },
              }
            : r
        )
      );

      alert(
        `Marked ${fulfilmentStageLabel(result.itemStatus)} · order is now ` +
          fulfilmentStageLabel(result.parentStatus)
      );
    } finally {
      setBusyKey(null);
    }
  };

  if (loading) {
    return <div className="p-5">Loading...</div>;
  }

  const filtered = records.filter(
    (record) =>
      record.orderId?.toLowerCase().includes(search.toLowerCase()) ||
      record.customerName?.toLowerCase().includes(search.toLowerCase())
  );

  // Bulk accept: which visible orders can be selected, and the selection's totals.
  const eligibilityOf = (record) => bulkAcceptEligibility(record, orderStatusByOrder[record.orderId]);
  const eligibleVisible = filtered.filter((record) => eligibilityOf(record).ok);
  const allVisibleSelected = eligibleVisible.length > 0 && eligibleVisible.every((r) => selected.has(r.orderId));
  const selectedRecords = records.filter((r) => selected.has(r.orderId));
  const selectedItems = selectedRecords.reduce((sum, r) => {
    const e = eligibilityOf(r);
    return sum + (e.ok ? e.items : 0);
  }, 0);
  const labelFor = (orderId) => {
    const r = records.find((x) => x.orderId === orderId);
    return r?.orderNumber || shortOrderLabel(orderId || "");
  };
  const toggleAllVisible = () => {
    setBulkResult(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) eligibleVisible.forEach((r) => next.delete(r.orderId));
      else eligibleVisible.slice(0, Math.max(0, BULK_ACCEPT_MAX - next.size)).forEach((r) => next.add(r.orderId));
      return next;
    });
  };

  return (
    <div className="p-5">
      <div className="bg-gradient-to-r from-green-600 to-blue-600 text-white p-6 rounded-3xl mb-6">
        <h1 className="text-3xl sm:text-4xl font-bold">Seller Orders</h1>
        <p className="opacity-90">
          Each product moves through Confirmed → Accept → Ready for Delivery →
          Handed Over to Courier → Final Delivery on its own.
        </p>
      </div>

      <div className="mb-6 bg-white p-4 rounded-2xl shadow">
        <p className="text-lg font-semibold">Total Orders: {records.length}</p>
      </div>

      <input
        type="text"
        placeholder="Search Order ID / Customer..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        className="w-full border p-4 rounded-2xl mb-6"
      />

      {/* Bulk accept — select orders, then accept them together. */}
      {records.length > 0 && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-2xl bg-white p-4 shadow">
          <label className="flex items-center gap-2 font-medium">
            <input
              type="checkbox"
              className="h-5 w-5"
              checked={allVisibleSelected}
              disabled={eligibleVisible.length === 0 || bulkBusy}
              onChange={toggleAllVisible}
            />
            Select all orders ready to accept ({eligibleVisible.length})
          </label>
          {selected.size > 0 && (
            <>
              <span className="text-sm text-gray-600">{selected.size} selected</span>
              <button type="button" onClick={clearSelection} disabled={bulkBusy} className="text-sm font-semibold text-blue-600 hover:underline">
                Clear selection
              </button>
            </>
          )}
        </div>
      )}

      {bulkResult && (
        <div className="mb-6 rounded-2xl border bg-white p-4 shadow">
          {bulkResult.error ? (
            <p className="text-red-700">{bulkResult.error}</p>
          ) : (
            <>
              <p className="font-semibold">
                {bulkResult.summary.accepted + bulkResult.summary.partial} order
                {bulkResult.summary.accepted + bulkResult.summary.partial === 1 ? "" : "s"} accepted
                {bulkResult.summary.failed ? ` · ${bulkResult.summary.failed} not accepted` : ""}
                {bulkResult.summary.already ? ` · ${bulkResult.summary.already} already accepted` : ""}
              </p>
              <ul className="mt-2 space-y-1 text-sm">
                {bulkResult.results.map((r) => (
                  <li key={r.orderId} className={r.status === "failed" || r.status === "partial" ? "text-red-700" : r.status === "already" ? "text-gray-600" : "text-green-700"}>
                    <span className="font-medium">{labelFor(r.orderId)}</span>: {BULK_STATUS_TEXT[r.status]}
                    {r.accepted ? ` (${r.accepted} product${r.accepted === 1 ? "" : "s"})` : ""}
                    {r.errors.length ? ` — ${r.errors.join(" ")}` : ""}
                  </li>
                ))}
              </ul>
            </>
          )}
          <button type="button" onClick={() => setBulkResult(null)} className="mt-2 text-sm text-blue-600 hover:underline">Dismiss</button>
        </div>
      )}

      {records.length === 0 ? (
        <div className="bg-white p-10 rounded-3xl text-center shadow">
          <p className="text-gray-500 text-lg">
            No orders available yet. Orders appear here once an admin confirms
            them.
          </p>
        </div>
      ) : (
        <div className="space-y-5">
          {filtered.map((record) => {
            // Derived summary only — the per-product rows below are the truth.
            const stage = deriveFulfilmentStage(record.itemFulfilment) ?? "—";
            const timing = deliveryTiming({
              status: stage,
              confirmedAt: record.confirmedAt,
              deliveryDeadlineAt: record.deliveryDeadlineAt,
            });

            return (
              <div
                key={record.id}
                className={`bg-white border rounded-xl p-5 shadow ${selected.has(record.orderId) ? "ring-2 ring-green-500" : ""}`}
              >
                <div className="flex items-start gap-3">
                  {(() => {
                    const e = eligibilityOf(record);
                    return e.ok ? (
                      <input
                        type="checkbox"
                        aria-label={`Select order ${record.orderNumber || record.orderId}`}
                        className="mt-1 h-5 w-5 shrink-0"
                        checked={selected.has(record.orderId)}
                        disabled={bulkBusy || (!selected.has(record.orderId) && selected.size >= BULK_ACCEPT_MAX)}
                        onChange={() => toggleSelected(record.orderId)}
                      />
                    ) : (
                      <span className="mt-1 shrink-0 rounded-full bg-gray-100 px-2 py-0.5 text-[11px] text-gray-500" title="Not available for bulk accept">
                        {e.reason}
                      </span>
                    );
                  })()}
                  <h2 className="font-bold text-lg break-words" title={record.orderId}>
                    Order ID: {record.orderNumber || shortOrderLabel(record.orderId || "")}
                  </h2>
                </div>

                <p className="break-words">Customer: {record.customerName || "Customer"}</p>

                <p>Confirmed: {formatIst(record.confirmedAt)}</p>

                <p>
                  Deliver by: {formatIst(record.deliveryDeadlineAt)}
                  {timing.deadlineAt && (
                    <span
                      className={
                        timing.state === "overdue"
                          ? " text-red-700 font-semibold"
                          : " text-gray-600"
                      }
                    >
                      {" "}
                      ({relativeToNow(timing.deadlineAt)})
                    </span>
                  )}
                </p>

                <p className="mt-1">
                  Your earnings: ₹
                  {Number(record.vendorEarning || 0).toLocaleString("en-IN")}
                </p>

                {/* Real YOMICO delivery assignment, read from the parent order
                    (order-level info only — no other seller's data, no customer
                    PII). Shown only when assigned/available, so legacy orders
                    are unaffected. Full detail remains on the order page. */}
                {(() => {
                  const d = deliveryByRecord[record.id];
                  if (
                    !d ||
                    (!d.deliveryCompanyName &&
                      !d.deliveryPartnerName &&
                      !d.shipmentNumber)
                  ) {
                    return null;
                  }
                  const who = [d.deliveryCompanyName, d.deliveryPartnerName]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <p className="mt-1 text-sm">
                      <span className="text-gray-500">Delivery: </span>
                      {who || "Assigned"}
                      {d.shipmentNumber ? (
                        <span> · Tracking {d.shipmentNumber}</span>
                      ) : null}
                    </p>
                  );
                })()}

                <p className="mt-2 text-sm">
                  <span className="text-gray-500">Overall (summary): </span>
                  <span className="font-semibold">
                    {fulfilmentStageLabel(stage)}
                  </span>
                </p>

                <hr className="my-4" />

                {/* One row per product. Advancing one never touches another. */}
                <div className="space-y-2">
                  {(record.items || []).map((item, index) => {
                    const key = item.itemKey || `i${index}`;
                    const status =
                      record.itemFulfilment?.[key]?.status ?? "Confirmed";
                    const next = sellerNextItemStage(String(status));
                    const busy = busyKey === `${record.id}:${key}`;

                    return (
                      <div
                        key={key}
                        className="border rounded-xl p-3 flex flex-wrap items-center justify-between gap-3"
                      >
                        <div className="min-w-0">
                          <p className="font-semibold break-words">{item.name}</p>
                          <p className="text-sm text-gray-600">
                            ₹{item.price} × {item.qty} = ₹
                            {(item.price || 0) * (item.qty || 0)}
                          </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {/* Stage strip, per product. Starts at Confirmed —
                              Pending is not a seller stage — and Confirmed
                              stays neutral because the seller has not done
                              anything yet. */}
                          <div className="flex flex-wrap gap-1">
                            {ITEM_FULFILMENT_STAGES.map((step) => (
                              <span
                                key={step}
                                className={`px-2 py-1 rounded-full text-[11px] ${
                                  isStageComplete(step, status)
                                    ? "bg-green-600 text-white"
                                    : "bg-gray-200"
                                }`}
                              >
                                {fulfilmentStageLabel(step)}
                              </span>
                            ))}
                          </div>

                          {next ? (
                            <button
                              onClick={() => advanceItem(record, key)}
                              disabled={busy}
                              className="bg-green-600 hover:bg-green-700 disabled:opacity-60 transition text-white px-3 py-1.5 rounded-lg text-xs font-semibold"
                            >
                              {busy ? "Saving..." : fulfilmentActionLabel(next)}
                            </button>
                          ) : (
                            <span className="text-xs text-gray-400">
                              {status === "Delivered" ? "Complete" : "With delivery partner"}
                            </span>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="mt-4">
                  <Link
                    href={`/seller/orders/${record.orderId}`}
                    className="bg-blue-600 hover:bg-blue-700 transition text-white px-4 py-2 rounded-lg inline-block"
                  >
                    View Details
                  </Link>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Bulk action bar — shown while orders are selected. */}
      {selected.size > 0 && (
        <>
          <div className="h-24" aria-hidden="true" />
          <div className="fixed inset-x-0 bottom-0 z-40 border-t bg-white/95 p-3 shadow-lg backdrop-blur sm:p-4">
            <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-3">
              <p className="text-sm sm:text-base">
                <span className="font-semibold">{selected.size}</span> order{selected.size === 1 ? "" : "s"} selected ·{" "}
                {selectedItems} product{selectedItems === 1 ? "" : "s"} to accept
              </p>
              <div className="flex gap-2">
                <button type="button" onClick={clearSelection} disabled={bulkBusy} className="rounded-lg border px-4 py-2 font-semibold text-gray-700">
                  Clear
                </button>
                <button type="button" onClick={() => setConfirming(true)} disabled={bulkBusy} className="rounded-lg bg-green-600 px-4 py-2 font-semibold text-white hover:bg-green-700 disabled:opacity-60">
                  Accept selected
                </button>
              </div>
            </div>
          </div>
        </>
      )}

      {/* Confirmation before anything is changed. */}
      {confirming && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-4 sm:items-center" role="dialog" aria-modal="true">
          <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl">
            <h2 className="text-lg font-bold">Accept {selected.size} order{selected.size === 1 ? "" : "s"}?</h2>
            <p className="mt-2 text-sm text-gray-600">
              Every product of yours still at &quot;Confirmed&quot; in these orders will be marked{" "}
              <span className="font-semibold">Accept</span> ({selectedItems} product{selectedItems === 1 ? "" : "s"}). This is the same step as
              pressing MARK ACCEPT on each product and can&apos;t be undone.
            </p>
            <ul className="mt-3 max-h-40 overflow-y-auto rounded-lg bg-gray-50 p-3 text-sm">
              {selectedRecords.map((r) => (
                <li key={r.orderId}>
                  {r.orderNumber || shortOrderLabel(r.orderId || "")} — {r.customerName || "Customer"}
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-gray-500">Each order is checked again before it is accepted. Any that can&apos;t be accepted are listed afterwards with the reason.</p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" onClick={() => setConfirming(false)} disabled={bulkBusy} className="rounded-lg border px-4 py-2 font-semibold text-gray-700">
                Cancel
              </button>
              <button type="button" onClick={runBulkAccept} disabled={bulkBusy} className="rounded-lg bg-green-600 px-4 py-2 font-semibold text-white hover:bg-green-700 disabled:opacity-60">
                {bulkBusy ? "Accepting…" : "Accept orders"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
