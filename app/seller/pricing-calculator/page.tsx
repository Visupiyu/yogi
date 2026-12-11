"use client";

// Smart Pricing Calculator: estimates what a seller keeps at a price, or
// suggests a price for a target margin. Rules: lib/pricing/sellerPriceCalculator.ts.
//
// What the seller types stays in this page's memory only: it is never saved,
// logged or sent anywhere, and no product is changed. The page's one request
// reads the public delivery settings (settings/global).

import { useEffect, useState } from "react";
import { doc, getDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";
import {
  DELIVERY_SETTING_FIELDS,
  checkSellingPrice,
  formatRupees,
  resolveDeliverySettings,
  suggestSellingPrice,
  type PriceEstimate,
  type ResolvedDeliverySettings,
} from "@/lib/pricing/sellerPriceCalculator";

type Mode = "check" | "suggest";

const EMPTY_INPUTS = {
  sellingPrice: "",
  mrp: "",
  productCost: "",
  packagingCost: "0",
  otherCosts: "0",
  targetMargin: "",
};
type InputKey = keyof typeof EMPTY_INPUTS;

const COST_FIELDS: { key: InputKey; label: string; help?: string }[] = [
  { key: "mrp", label: "MRP (₹)" },
  { key: "productCost", label: "Product cost (₹)", help: "What one unit costs you." },
  { key: "packagingCost", label: "Packaging cost (₹)", help: "Enter 0 if none." },
  {
    key: "otherCosts",
    label: "Other seller costs (₹)",
    help: "For one unit. Enter 0 if none. Don't add YOMICO's delivery charge: it's already included.",
  },
];

const FIELDS: Record<Mode, { key: InputKey; label: string; help?: string }[]> = {
  check: [{ key: "sellingPrice", label: "Selling price (₹)" }, ...COST_FIELDS],
  suggest: [
    ...COST_FIELDS,
    {
      key: "targetMargin",
      label: "Target margin (% of selling price)",
      help: "How much of the selling price you want left after delivery and your costs, before GST and other taxes.",
    },
  ],
};

/** null while loading; `failed` when the settings could not be read. */
type LoadedSettings = { failed: boolean; resolved: ResolvedDeliverySettings } | null;

function Row({ label, value, strong = false }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={`flex items-start justify-between gap-4 py-3 ${strong ? "font-bold text-gray-900" : "text-gray-700"}`}>
      <dt>{label}</dt>
      <dd className="shrink-0">{value}</dd>
    </div>
  );
}

/** "− ₹49", or plain "₹0". */
const deducted = (amount: number) => (amount ? `− ${formatRupees(amount)}` : formatRupees(0));

function Estimate({ estimate, mode }: { estimate: PriceEstimate; mode: Mode }) {
  const loss = estimate.remaining < 0;
  return (
    <div className="space-y-4">
      {mode === "suggest" && (
        <div className="rounded-xl bg-indigo-50 p-4">
          <p className="text-sm text-indigo-700">Suggested selling price</p>
          <p className="mt-1 text-3xl font-bold text-indigo-900">{formatRupees(estimate.sellingPrice)}</p>
          <p className="mt-1 text-sm text-indigo-700">
            The lowest whole-rupee price that meets your target. Estimated margin at this price:{" "}
            {estimate.marginPercent}%.
          </p>
        </div>
      )}

      <dl className="divide-y divide-gray-100 text-sm">
        <Row label="Selling price" value={formatRupees(estimate.sellingPrice)} />
        <Row label="Estimated seller delivery deduction" value={deducted(estimate.deliveryDeduction)} />
        <Row
          label={`Estimated YOMICO commission (${Math.round(estimate.commissionRate * 10000) / 100}%, charged only after a successful sale)`}
          value={deducted(estimate.commission)}
        />
        <Row label="Estimated seller amount, before your costs" value={formatRupees(estimate.sellerAmount)} strong />
        <Row label="Your costs (product + packaging + other)" value={deducted(estimate.sellerCosts)} />
      </dl>

      <div className={`rounded-xl p-4 ${loss ? "bg-red-50 text-red-800" : "bg-green-50 text-green-800"}`}>
        <p className="text-sm">Estimated amount remaining, before GST and other taxes</p>
        <p className="mt-1 text-3xl font-bold">{formatRupees(estimate.remaining)}</p>
        {loss && <p className="mt-1 text-sm">This price doesn&apos;t cover delivery and the costs you entered.</p>}
      </div>

      <div className="text-sm text-gray-600">
        <p className="font-semibold text-gray-800">How this is worked out</p>
        <p className="mt-1">
          {formatRupees(estimate.sellingPrice)} selling price − {formatRupees(estimate.deliveryDeduction)} delivery −{" "}
          {formatRupees(estimate.commission)} estimated commission = {formatRupees(estimate.sellerAmount)}.
        </p>
        <p className="mt-1">
          Commission is 0% on orders placed up to 31 March 2027 (India time) and 5% on orders placed from
          1 April 2027, on your product value after your own discounts, excluding delivery. It is only charged
          once the order is delivered and its return window has closed, at the rate that applied when the
          order was placed. This is an estimate, not a deduction already made.
        </p>
        <p className="mt-1">
          {formatRupees(estimate.sellerAmount)} − {formatRupees(estimate.sellerCosts)} of your costs ={" "}
          {formatRupees(estimate.remaining)}.
        </p>
        <p className="mt-1">
          {estimate.freeDelivery
            ? "This order reaches the free-delivery threshold, so the seller pays YOMICO's seller delivery cost."
            : "This order is below the free-delivery threshold, so there is no seller delivery deduction."}
        </p>
      </div>
    </div>
  );
}

function DeliverySettingsPanel({ loaded }: { loaded: LoadedSettings }) {
  if (!loaded) return <p className="text-sm text-gray-500">Loading YOMICO&apos;s delivery settings…</p>;
  if (!loaded.resolved.ok) {
    return (
      <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
        {loaded.resolved.errors.map((error) => <p key={error}>{error}</p>)}
        <p className="mt-1">The calculator can&apos;t give an estimate until this is fixed. Please contact YOMICO support.</p>
      </div>
    );
  }

  const { settings, fallbacks } = loaded.resolved;
  return (
    <div className="space-y-3">
      {fallbacks.length > 0 && (
        <div role="alert" className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
          {loaded.failed
            ? "We couldn't load YOMICO's current delivery settings. These estimates use the default values below, which may be different from the current ones. Reload the page to try again."
            : "Some delivery settings are missing or aren't numbers, so YOMICO's defaults are used for the ones marked below."}
        </div>
      )}
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        {DELIVERY_SETTING_FIELDS.map(({ key, label }) => (
          <div key={key} className="rounded-xl bg-gray-50 p-3">
            <dt className="text-xs text-gray-500">{label}</dt>
            <dd className="mt-1 font-semibold text-gray-900">
              {formatRupees(settings[key])}{" "}
              <span className={`text-xs font-normal ${fallbacks.includes(key) ? "text-amber-700" : "text-green-700"}`}>
                {fallbacks.includes(key) ? "(default, not a live setting)" : "(current setting)"}
              </span>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

export default function PricingCalculatorPage() {
  const [mode, setMode] = useState<Mode>("check");
  const [inputs, setInputs] = useState(EMPTY_INPUTS);
  const [loaded, setLoaded] = useState<LoadedSettings>(null);

  useEffect(() => {
    let cancelled = false;
    getDoc(doc(db, "settings", "global"))
      .then((snap) => ({ failed: false, resolved: resolveDeliverySettings(snap.exists() ? snap.data() : null) }))
      .catch((error) => {
        console.error("Could not load delivery settings:", error);
        return { failed: true, resolved: resolveDeliverySettings(null) };
      })
      .then((next) => {
        if (!cancelled) setLoaded(next);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const fields = FIELDS[mode];
  const settings = loaded?.resolved.ok ? loaded.resolved.settings : null;
  // Worked out again on every change, so a result never belongs to old values.
  const complete = fields.every(({ key }) => inputs[key].trim() !== "");
  const result =
    settings && complete
      ? mode === "check"
        ? checkSellingPrice(inputs, settings)
        : suggestSellingPrice(inputs, settings)
      : null;

  const tab = (value: Mode, label: string) => (
    <button
      type="button"
      aria-pressed={mode === value}
      onClick={() => setMode(value)}
      className={`rounded-xl px-4 py-2 text-sm font-semibold ${mode === value ? "bg-indigo-600 text-white" : "bg-white text-gray-700 shadow-sm hover:bg-gray-50"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <div>
        <p className="text-sm font-semibold uppercase tracking-widest text-indigo-600">Seller Engine</p>
        <h1 className="mt-1 text-3xl font-bold text-gray-900">Pricing Calculator</h1>
        <p className="mt-1 text-gray-500">
          See what a price could leave you, or find a price for your target margin. Nothing you enter is saved, and your
          products aren&apos;t changed.
        </p>
      </div>

      <div className="rounded-2xl bg-white p-5 shadow-sm">
        <h2 className="mb-3 text-lg font-bold text-gray-900">Delivery settings</h2>
        <DeliverySettingsPanel loaded={loaded} />
      </div>

      <div className="flex flex-wrap gap-3">
        {tab("check", "Check a selling price")}
        {tab("suggest", "Suggest a selling price")}
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="space-y-4 rounded-2xl bg-white p-5 shadow-sm">
          <h2 className="text-lg font-bold text-gray-900">Your numbers</h2>
          {fields.map(({ key, label, help }) => (
            <div key={key}>
              <label htmlFor={`calc-${key}`} className="mb-1 block text-sm font-semibold text-gray-800">{label}</label>
              {/* Text, not number: the rules see exactly what was typed. No
                  autocomplete: the browser shouldn't remember it. No
                  spellcheck: some browsers check text online. */}
              <input
                id={`calc-${key}`}
                type="text"
                inputMode="decimal"
                autoComplete="off"
                spellCheck={false}
                value={inputs[key]}
                onChange={(e) => {
                  const { value } = e.target;
                  setInputs((previous) => ({ ...previous, [key]: value }));
                }}
                aria-describedby={help ? `calc-${key}-help` : undefined}
                className="w-full rounded-lg border border-gray-300 p-3 outline-none focus:border-indigo-600"
              />
              {help && <p id={`calc-${key}-help`} className="mt-1 text-xs text-gray-500">{help}</p>}
            </div>
          ))}
        </div>

        <div className="rounded-2xl bg-white p-5 shadow-sm">
          <h2 className="mb-3 text-lg font-bold text-gray-900">Estimate</h2>
          {/* Repeats the settings warning where the result is read: on a phone
              the panel above is off-screen. Outside aria-live, so it isn't
              announced again on every change. */}
          {loaded?.resolved.ok && loaded.resolved.fallbacks.length > 0 && (
            <p className="mb-3 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm font-semibold text-amber-800">
              {loaded.failed
                ? "Estimate uses default delivery settings: we couldn't load the current ones."
                : "Estimate uses YOMICO's defaults for delivery settings that are missing or aren't numbers."}
            </p>
          )}
          <div aria-live="polite">
            {result?.ok ? (
              <Estimate estimate={result.estimate} mode={mode} />
            ) : result ? (
              <div className={`rounded-xl border p-4 text-sm ${result.reason === "no-price" ? "border-amber-200 bg-amber-50 text-amber-800" : "border-red-200 bg-red-50 text-red-700"}`}>
                {result.errors.map((error) => <p key={error}>{error}</p>)}
              </div>
            ) : (
              <p className="text-sm text-gray-500">
                {!loaded
                  ? "Loading delivery settings…"
                  : !settings
                    ? "No estimate is available because a delivery setting is not valid."
                    : "Fill in every box to see your estimate. Enter 0 for a cost you don't have."}
              </p>
            )}
          </div>
        </div>
      </div>

      <div className="rounded-2xl border border-gray-200 bg-white p-5 text-sm text-gray-600">
        <p className="font-semibold text-gray-800">These are estimates, not your payout</p>
        <ul className="mt-2 list-disc space-y-1 pl-5">
          <li>They are before GST and other taxes, returns, and any costs you haven&apos;t entered.</li>
          <li>They are for an order with one unit of one product from one seller. In other orders, the delivery deduction can be different.</li>
          <li>
            The delivery settings can change. Each order keeps the ones in place when it was placed, so a future order may
            use different values from those shown here.
          </li>
        </ul>
      </div>
    </div>
  );
}
