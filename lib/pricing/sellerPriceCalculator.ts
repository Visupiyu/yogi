// ==========================================
// YOMICO Marketplace
// lib/pricing/sellerPriceCalculator.ts
// ==========================================
//
// Smart Pricing Calculator: ESTIMATES for a seller deciding on a price. It
// models one order of one unit from one seller, so the selling price is also
// the order's item total. Real earnings always come from lib/vendorPayable.ts.
//
//   seller amount = selling price − seller delivery deduction − commission
//   remaining     = seller amount − the seller's own costs
//                   (before GST and other taxes, returns and unentered costs)
//
// The delivery deduction, commission and price limits are the existing rules,
// not copies. No other fee exists, so none is included.
//
// Commission is an ESTIMATE at the rate an order placed now would be stamped
// with (lib/commissionPolicy commissionRateNow: 0% until 2027-04-01 IST, then
// 5%), on the selling price, whole rupees half up. It is only actually
// charged once a sale succeeds (delivered, return window closed), at the rate
// stamped when that order was placed.
//
// Amounts are added up in whole paise and margins compared in whole
// hundredths of a percent, so floating-point error can't accept a price that
// misses the target or skip one that meets it.
//
// Pure: no Firebase, storage, logging or network. Safe for the browser and
// plain-Node tests.

import { commissionAmount, commissionRateNow, isPolicyCommissionRate } from "@/lib/commissionPolicy";
import { DEFAULT_DELIVERY_COST, sellerBearsForwardDelivery, splitOrderDeliveryCost } from "@/lib/deliveryRules";
import { MIN_SELLING_PRICE, validateSellerProductPricing } from "@/lib/products/sellerProductValidation";
import { FREE_SHIPPING_THRESHOLD, STANDARD_SHIPPING_CHARGE } from "@/lib/shippingRules";

/** The largest amount the calculator accepts (₹1 crore); keeps the sums exact. */
export const MAX_CALCULATOR_AMOUNT = 10_000_000;

// ------------------------------------------
// Delivery settings (settings/global)
// ------------------------------------------

export type DeliverySettings = {
  freeShippingThreshold: number;
  standardShippingCharge: number;
  deliveryCost: number;
};
export type DeliverySettingKey = keyof DeliverySettings;

/** `max` leaves room for a very high threshold, which turns free delivery off. */
export const DELIVERY_SETTING_FIELDS: readonly { key: DeliverySettingKey; label: string; fallback: number; max: number }[] = [
  { key: "freeShippingThreshold", label: "Free-delivery threshold", fallback: FREE_SHIPPING_THRESHOLD, max: Number.MAX_SAFE_INTEGER },
  { key: "standardShippingCharge", label: "Standard customer shipping", fallback: STANDARD_SHIPPING_CHARGE, max: MAX_CALCULATOR_AMOUNT },
  { key: "deliveryCost", label: "Seller delivery cost", fallback: DEFAULT_DELIVERY_COST, max: MAX_CALCULATOR_AMOUNT },
];

export type ResolvedDeliverySettings =
  | { ok: true; settings: DeliverySettings; fallbacks: DeliverySettingKey[] }
  | { ok: false; errors: string[] };

/**
 * The delivery settings in a settings/global document (null = no document).
 * As when an order is placed, a missing or non-number value uses its existing
 * fallback, and 0 is a real value. `fallbacks` names the ones that did, so
 * they are never shown as live. An impossible number is an error.
 */
export function resolveDeliverySettings(data: unknown): ResolvedDeliverySettings {
  const source = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const settings: DeliverySettings = { freeShippingThreshold: 0, standardShippingCharge: 0, deliveryCost: 0 };
  const fallbacks: DeliverySettingKey[] = [];
  const errors: string[] = [];
  for (const { key, label, fallback, max } of DELIVERY_SETTING_FIELDS) {
    const value = source[key];
    if (typeof value !== "number") {
      settings[key] = fallback;
      fallbacks.push(key);
    } else if (!Number.isFinite(value) || value < 0 || value > max) {
      errors.push(`YOMICO's "${label}" setting is not valid.`);
    } else {
      settings[key] = value;
    }
  }
  return errors.length ? { ok: false, errors } : { ok: true, settings, fallbacks };
}

/**
 * What the seller pays for delivery on this one-unit order. Free delivery is
 * the order code's own test (item total >= threshold), not "the customer's
 * charge is 0", which is also true when that charge is set to ₹0.
 */
export function sellerDeliveryDeduction(sellingPrice: number, settings: DeliverySettings): number {
  const order = {
    freeDeliveryApplied: sellingPrice >= settings.freeShippingThreshold,
    deliveryCost: settings.deliveryCost,
  };
  if (!sellerBearsForwardDelivery(order)) return 0;
  return splitOrderDeliveryCost(order.deliveryCost, [{ vendorId: "seller", value: sellingPrice }]).seller;
}

// ------------------------------------------
// Inputs
// ------------------------------------------

/** Amounts in rupees and a percentage, as typed or as numbers. */
type CostInput = { mrp: unknown; productCost: unknown; packagingCost: unknown; otherCosts: unknown };
export type CheckPriceInput = CostInput & { sellingPrice: unknown };
export type SuggestPriceInput = CostInput & { targetMargin: unknown };

/**
 * A non-negative number with at most two decimals, in whole hundredths, or
 * null. Nothing is guessed: blanks, signs, commas, exponents, NaN and
 * Infinity are refused.
 */
function toHundredths(value: unknown): number | null {
  const typed = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  return /^\d+(\.\d{1,2})?$/.test(typed) ? Math.round(Number(typed) * 100) : null;
}

/** Reads amounts as paise, collecting one error for each that can't be used. */
function amountReader(errors: string[]) {
  return (label: string, value: unknown): number => {
    const paise = toHundredths(value);
    if (paise === null) {
      errors.push(`${label} must be 0 or more, using digits and up to 2 decimals (no commas).`);
    } else if (paise > MAX_CALCULATOR_AMOUNT * 100) {
      errors.push(`${label} can't be more than ${formatRupees(MAX_CALCULATOR_AMOUNT)}.`);
    } else {
      return paise;
    }
    return 0;
  };
}

function readCosts(input: CostInput, read: ReturnType<typeof amountReader>): number {
  return (
    read("Product cost", input.productCost) +
    read("Packaging cost", input.packagingCost) +
    read("Other seller costs", input.otherCosts)
  );
}

/** YOMICO's own listing rules: MRP above 0, and ₹499 <= price <= MRP. */
function priceErrors(sellingPrice: number, mrp: number): string[] {
  const result = validateSellerProductPricing({ sellingPrice, mrp }, { checkLegacyPrice: false });
  return result.ok ? [] : result.errors;
}

function settingsErrors(settings: DeliverySettings): string[] {
  const result = resolveDeliverySettings(settings);
  return result.ok ? [] : result.errors;
}

/** "₹1,299", "₹450.50" or "−₹50". */
export function formatRupees(amount: number): string {
  const digits = Number.isInteger(amount) ? 0 : 2;
  const text = Math.abs(amount).toLocaleString("en-IN", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${amount < 0 ? "−" : ""}₹${text}`;
}

// ------------------------------------------
// The estimate
// ------------------------------------------

/** Every amount in rupees. */
export type PriceEstimate = {
  sellingPrice: number;
  /** The order reaches the free-delivery threshold. */
  freeDelivery: boolean;
  deliveryDeduction: number;
  /** ESTIMATED commission at `commissionRate` — not yet charged. */
  commission: number;
  /** The rate the estimate used (a fraction, e.g. 0.05). */
  commissionRate: number;
  /** Selling price − delivery − commission: before the seller's own costs. */
  sellerAmount: number;
  /** Product + packaging + other costs. */
  sellerCosts: number;
  /** Before GST and other taxes. Negative = the price doesn't cover the costs. */
  remaining: number;
  /** `remaining` as a % of the selling price, rounded down: never overstated. */
  marginPercent: number;
};

export type PriceResult =
  | { ok: true; estimate: PriceEstimate }
  /** invalid: a value or setting can't be used. no-price: nothing meets the target. */
  | { ok: false; reason: "invalid" | "no-price"; errors: string[] };

const invalid = (errors: string[]): PriceResult => ({ ok: false, reason: "invalid", errors });

/** Options: the commission rate to estimate with (defaults to the policy rate for an order placed now). */
export type CalculatorOptions = { commissionRate?: number };
const rateOf = (opts?: CalculatorOptions) =>
  opts && isPolicyCommissionRate(opts.commissionRate) ? opts.commissionRate : commissionRateNow().rate;

function estimateFor(pricePaise: number, costPaise: number, settings: DeliverySettings, rate: number): PriceEstimate {
  const sellingPrice = pricePaise / 100;
  const deliveryPaise = Math.round(sellerDeliveryDeduction(sellingPrice, settings) * 100);
  // Whole rupees, half up, as settlement rounds it (lib/commissionPolicy).
  const commission = commissionAmount(sellingPrice, rate);
  const sellerPaise = pricePaise - deliveryPaise - commission * 100;
  const remainingPaise = sellerPaise - costPaise;
  return {
    sellingPrice,
    freeDelivery: sellingPrice >= settings.freeShippingThreshold,
    deliveryDeduction: deliveryPaise / 100,
    commission,
    commissionRate: rate,
    sellerAmount: sellerPaise / 100,
    sellerCosts: costPaise / 100,
    remaining: remainingPaise / 100,
    marginPercent: Math.floor((remainingPaise * 10_000) / pricePaise) / 100,
  };
}

/** Mode A: what is left at a price the seller already has in mind. */
export function checkSellingPrice(input: CheckPriceInput, settings: DeliverySettings, opts?: CalculatorOptions): PriceResult {
  const errors = settingsErrors(settings);
  const read = amountReader(errors);
  const pricePaise = read("Selling price", input.sellingPrice);
  const mrpPaise = read("MRP", input.mrp);
  const costPaise = readCosts(input, read);
  if (!errors.length) errors.push(...priceErrors(pricePaise / 100, mrpPaise / 100));
  return errors.length ? invalid(errors) : { ok: true, estimate: estimateFor(pricePaise, costPaise, settings, rateOf(opts)) };
}

/**
 * Mode B: the lowest whole-rupee price that keeps at least the target margin
 * (a % of the selling price) and is within YOMICO's limits and the MRP.
 *
 *   price >= (costs + delivery deduction) ÷ (1 − commission rate − target margin)
 *
 * The deduction depends on the price, so both cases are solved: below the
 * threshold (no deduction, and the rounded price must still be below it), and
 * at or above it. The target is never lowered and the MRP never raised: when
 * no price works, there is no suggestion.
 */
export function suggestSellingPrice(input: SuggestPriceInput, settings: DeliverySettings, opts?: CalculatorOptions): PriceResult {
  const rate = rateOf(opts);
  const ratePoints = Math.round(rate * 10_000); // 5% = 500
  const errors = settingsErrors(settings);
  const read = amountReader(errors);
  const mrpPaise = read("MRP", input.mrp);
  const costPaise = readCosts(input, read);
  const target = toHundredths(input.targetMargin); // 20% = 2000
  if (target === null || target >= 10_000) {
    errors.push("Target margin must be at least 0% and less than 100%, with up to 2 decimals.");
  }
  if (!errors.length && mrpPaise === 0) errors.push("MRP must be more than 0.");
  if (errors.length || target === null) return invalid(errors);
  const mrp = mrpPaise / 100;
  const noPrice: PriceResult = {
    ok: false,
    reason: "no-price",
    errors: [
      `No valid price suggestion is available. No whole-rupee price from ${formatRupees(MIN_SELLING_PRICE)} up to your MRP of ${formatRupees(mrp)} keeps a margin of at least ${target / 100}%.`,
    ],
  };
  if (target + ratePoints >= 10_000) return noPrice;

  // In whole numbers: price ₹ = paise × 100 ÷ (10000 − commission − target), rounded up.
  const wholeRupees = (paise: number) => Math.ceil((paise * 100) / (10_000 - ratePoints - target));
  const threshold = settings.freeShippingThreshold;

  const withoutFreeDelivery = Math.max(MIN_SELLING_PRICE, wholeRupees(costPaise));
  const freeDeliveryFrom = Math.max(MIN_SELLING_PRICE, Math.ceil(threshold));
  const deliveryPaise = Math.round(sellerDeliveryDeduction(freeDeliveryFrom, settings) * 100);
  const withFreeDelivery = Math.max(freeDeliveryFrom, wholeRupees(costPaise + deliveryPaise));

  // Lowest first: any price below the threshold is lower than any at or above it.
  const candidates = [...(withoutFreeDelivery < threshold ? [withoutFreeDelivery] : []), withFreeDelivery];
  // Commission is rounded to whole rupees (half up), so the formula's price
  // can be off either way by up to ½ rupee of commission ÷ the margin left
  // over: every price within that span of it, in the same delivery band, is
  // tried, lowest first. (At 0% the span is 1, i.e. the formula price itself.)
  const span = ratePoints === 0 ? 0 : Math.ceil(5_000 / (10_000 - ratePoints - target)) + 1;
  for (const candidate of candidates) {
    const bandFloor = candidate < threshold ? MIN_SELLING_PRICE : freeDeliveryFrom;
    for (let price = Math.max(bandFloor, candidate - span); price <= candidate + span; price++) {
      if (price > mrp) break;
      if (candidate < threshold && price >= threshold) break;
      const estimate = estimateFor(price * 100, costPaise, settings, rate);
      if (!priceErrors(price, mrp).length && Math.round(estimate.marginPercent * 100) >= target) {
        return { ok: true, estimate };
      }
    }
  }
  return noPrice;
}
