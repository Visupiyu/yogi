/*
 * Plain-Node test (no emulator, no Firebase, no network) — Smart Pricing
 * Calculator (lib/pricing/sellerPriceCalculator.ts).
 *
 * Proves: the delivery deduction starts exactly at the free-delivery
 * threshold, whatever the customer's charge is; commission is ₹0; costs are
 * subtracted to the paisa; estimates equal what YOMICO's real order split and
 * earnings code gives a made-up one-unit order; a suggestion is the LOWEST
 * whole-rupee price that meets the target within ₹499–MRP (checked against
 * every price), in both delivery cases, or there is none; missing settings
 * use the disclosed fallbacks, 0 is kept and impossible ones are errors; bad
 * inputs are refused. Also checks the source for the page's privacy rules,
 * both seller layout entries and the test suite's registration.
 *
 * Run: npx tsx scripts/test/seller-price-calculator/run.test.mts
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_CALCULATOR_AMOUNT, checkSellingPrice, formatRupees, resolveDeliverySettings, sellerDeliveryDeduction, suggestSellingPrice,
  type DeliverySettings, type PriceResult,
} from "../../../lib/pricing/sellerPriceCalculator.ts";
import { INTRODUCTORY_COMMISSION_RATE, STANDARD_COMMISSION_RATE, commissionTermsAt } from "../../../lib/commissionPolicy.ts";
import { DEFAULT_DELIVERY_COST } from "../../../lib/deliveryRules.ts";
import { MIN_SELLING_PRICE } from "../../../lib/products/sellerProductValidation.ts";
import { FREE_SHIPPING_THRESHOLD, STANDARD_SHIPPING_CHARGE } from "../../../lib/shippingRules.ts";
import { buildSellerOrderSeeds } from "../../../lib/sellerOrderRecord.ts";
import { computeVendorEarningsBreakdown } from "../../../lib/vendorPayable.ts";
import { suites } from "../suites.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const source = (file: string) => readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n");

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}

/** YOMICO's settings at the time of writing. */
const LIVE: DeliverySettings = { freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49 };
/** A threshold above ₹499, so that both delivery cases can happen. */
const T600: DeliverySettings = { ...LIVE, freeShippingThreshold: 600 };

const costs = { productCost: 0, packagingCost: 0, otherCosts: 0 };
// The introductory rate (0%) unless a test says otherwise — explicit, so the
// suite does not change meaning on 2027-04-01.
const price = (sellingPrice: unknown, settings = LIVE, over: Record<string, unknown> = {}, commissionRate = INTRODUCTORY_COMMISSION_RATE) =>
  checkSellingPrice({ ...costs, mrp: 5000, sellingPrice, ...over }, settings, { commissionRate });
const suggest = (targetMargin: unknown, settings = LIVE, over: Record<string, unknown> = {}, commissionRate = INTRODUCTORY_COMMISSION_RATE) =>
  suggestSellingPrice({ ...costs, mrp: 5000, targetMargin, ...over }, settings, { commissionRate });
const est = (r: PriceResult) => (r.ok ? r.estimate : null);
const refused = (r: PriceResult, reason: "invalid" | "no-price", text = /./) =>
  !r.ok && r.reason === reason && !("estimate" in r) && text.test(r.errors.join("\n"));
const show = (r: PriceResult) => JSON.stringify(r.ok ? r.estimate : r.errors);

// ---- delivery deduction ----
check("D1 below the threshold: no deduction", sellerDeliveryDeduction(599, T600) === 0 && sellerDeliveryDeduction(599.99, T600) === 0);
check("D2 exactly at the threshold: the full seller delivery cost", sellerDeliveryDeduction(600, T600) === 49 && sellerDeliveryDeduction(499, LIVE) === 49);
check("D3 above the threshold: the same one cost", sellerDeliveryDeduction(601, T600) === 49 && sellerDeliveryDeduction(4999, T600) === 49);
check("D4 a ₹0 seller delivery cost deducts nothing, and the order still ships free",
  sellerDeliveryDeduction(700, { ...T600, deliveryCost: 0 }) === 0 && est(price(700, { ...T600, deliveryCost: 0 }))?.freeDelivery === true);
check("D5 a ₹0 customer charge is not free delivery: nothing is deducted below the threshold",
  sellerDeliveryDeduction(550, { ...T600, standardShippingCharge: 0 }) === 0 && sellerDeliveryDeduction(600, { ...T600, standardShippingCharge: 0 }) === 49);
check("D6 the customer's charge is never used as the seller's cost", sellerDeliveryDeduction(700, { ...T600, standardShippingCharge: 99, deliveryCost: 35 }) === 35);
check("D7 a ₹0 threshold means every order ships free", sellerDeliveryDeduction(499, { ...LIVE, freeShippingThreshold: 0 }) === 49);
check("D8 a cost in paise is kept exactly", sellerDeliveryDeduction(700, { ...T600, deliveryCost: 49.5 }) === 49.5 && est(price(700, { ...T600, deliveryCost: 49.5 }))?.sellerAmount === 650.5);

// ---- mode A ----
{
  const a = price(499, LIVE, { productCost: 250, packagingCost: 30, otherCosts: 20 });
  const e = est(a);
  check("A1 ₹499 under the current settings: ₹49 delivery, ₹0 commission, ₹450 before costs, ₹300 costs, ₹150 remaining",
    e?.deliveryDeduction === 49 && e.commission === 0 && e.sellerAmount === 450 && e.sellerCosts === 300 && e.remaining === 150, show(a));
  check("A2 at the introductory rate commission is ₹0 at every price",
    INTRODUCTORY_COMMISSION_RATE === 0 && [499, 1234.56, 5000].every((p) => est(price(p))?.commission === 0 && est(price(p))?.commissionRate === 0));
  check("A2b at the standard 5% rate: ₹499 -> ₹25 (24.95 half up), ₹1,234.56 -> ₹62, ₹5,000 -> ₹250, and the seller amount falls by it",
    est(price(499, LIVE, {}, 0.05))?.commission === 25 && est(price(1234.56, LIVE, {}, 0.05))?.commission === 62 &&
    est(price(5000, LIVE, {}, 0.05))?.commission === 250 && est(price(5000, LIVE, {}, 0.05))?.sellerAmount === 5000 - 49 - 250 &&
    est(price(5000, LIVE, {}, 0.05))?.commissionRate === 0.05);
  {
    const rateNow = (iso: string) => commissionTermsAt(new Date(iso)).rate;
    const auto = (iso: string) => checkSellingPrice({ ...costs, mrp: 5000, sellingPrice: 1000 }, LIVE, { commissionRate: rateNow(iso) });
    check("A2c the default rate follows the dated policy: 1 Apr 2027 00:00:59 IST -> ₹0, 1 Apr 2027 12:01 AM IST -> ₹50",
      est(auto("2027-04-01T00:00:59+05:30"))?.commission === 0 && est(auto("2027-04-01T00:01:00+05:30"))?.commission === 50);
    check("A2d an invalid rate option falls back to the policy rate, never a made-up one",
      [0.1, -1, "5", NaN].every((r) => { const e = est(checkSellingPrice({ ...costs, mrp: 5000, sellingPrice: 1000 }, LIVE, { commissionRate: r as number })); return e !== null && (e.commissionRate === INTRODUCTORY_COMMISSION_RATE || e.commissionRate === STANDARD_COMMISSION_RATE); }));
  }
  check("A3 crossing the threshold lowers the seller amount: ₹599 keeps ₹599, ₹600 keeps ₹551, ₹648 equals ₹599",
    est(price(599, T600))?.sellerAmount === 599 && est(price(600, T600))?.sellerAmount === 551 && est(price(648, T600))?.sellerAmount === 599);
  const paise = est(price("999.99", LIVE, { productCost: "0.10", packagingCost: "0.20", otherCosts: "0.30" }));
  check("A4 paise add up exactly (0.10 + 0.20 + 0.30 = 0.60)", paise?.sellerCosts === 0.6 && paise.sellerAmount === 950.99 && paise.remaining === 950.39, JSON.stringify(paise));
  const loss = price(499, LIVE, { productCost: 600 });
  check("A5 a loss is shown as a loss, and its margin is rounded down, not towards 0", est(loss)?.remaining === -150 && est(loss)?.marginPercent === -30.07, show(loss));
  check("A6 each cost is subtracted once",
    (["productCost", "packagingCost", "otherCosts"] as const).every((key) => est(price(1000, LIVE, { [key]: 100 }))?.remaining === 851));
}
check("A7 the ₹499 minimum: ₹498.99 is refused, ₹499 is accepted", MIN_SELLING_PRICE === 499 && refused(price(498.99), "invalid", /at least ₹499/) && price(499).ok);
check("A8 the MRP: a price equal to it is accepted, 1 paisa more is refused", price(800, LIVE, { mrp: 800 }).ok && refused(price("800.01", LIVE, { mrp: 800 }), "invalid", /more than the MRP/));
check("A9 an MRP of 0 is refused", refused(price(499, LIVE, { mrp: 0 }), "invalid", /MRP is required/));

// ---- estimates against YOMICO's real order code ----
{
  const wrong: string[] = [];
  for (const settings of [LIVE, T600, { ...T600, deliveryCost: 0 }, { ...T600, deliveryCost: 37.25 }, { ...LIVE, freeShippingThreshold: 0 }]) {
    for (const p of [499, 500, 599, 599.99, 600, 648, 1299.5, 4999]) {
      // A made-up, delivered and paid order, as lib/orderPricing.ts would
      // snapshot it; its seller record as it is made when confirmed.
      const order = {
        id: "o1", status: "Delivered", paymentStatus: "Paid", vendorIds: ["s1"], items: [{ id: "p1", vendorId: "s1", price: p, qty: 1 }],
        total: p, finalTotal: p, deliveryCost: settings.deliveryCost, freeDeliveryApplied: p >= settings.freeShippingThreshold,
      };
      const real = computeVendorEarningsBreakdown({ vendorUid: "s1", orders: [order], sellerOrders: buildSellerOrderSeeds("o1", order) });
      const e = est(price(p, settings));
      if (real.eligibleOrders !== 1 || !e || Math.abs(e.sellerAmount - real.adjustedEarnings) > 1e-9 || e.deliveryDeduction !== real.sellerDeliveryCharges || e.commission !== real.commission) {
        wrong.push(`${p}@${settings.freeShippingThreshold}/${settings.deliveryCost}: ${e?.sellerAmount} vs ${real.adjustedEarnings}`);
      }
    }
  }
  check("E1 delivery, commission and seller amount equal the real earnings calculation for 40 made-up one-unit orders", wrong.length === 0, wrong.join("; "));
}
{
  // At 5%: the estimate equals the real payout once that order's commission
  // is SETTLED (the payout maths subtracts the settled amount).
  const wrong: string[] = [];
  for (const p of [499, 600, 1299.5, 4999]) {
    const order = { id: "o5", status: "Delivered", paymentStatus: "Paid", vendorIds: ["s1"], items: [{ id: "p1", vendorId: "s1", price: p, qty: 1 }],
      total: p, finalTotal: p, deliveryCost: 49, freeDeliveryApplied: p >= 499 };
    const e = est(price(p, LIVE, {}, 0.05));
    const seeds = buildSellerOrderSeeds("o5", order).map((so) => ({ ...so, commissionSettlement: { amount: e?.commission, rate: 0.05 } }));
    const real = computeVendorEarningsBreakdown({ vendorUid: "s1", orders: [order], sellerOrders: seeds });
    if (!e || Math.abs(e.sellerAmount - real.adjustedEarnings) > 1e-9 || e.commission !== real.commission) wrong.push(`${p}: ${e?.sellerAmount}/${e?.commission} vs ${real.adjustedEarnings}/${real.commission}`);
  }
  check("E2 at 5%, the estimate equals the real payout after settlement for 4 made-up orders", wrong.length === 0, wrong.join("; "));
}
{
  // Mode B at 5%: the suggestion meets the target and is the lowest such price.
  const bad: string[] = [];
  for (const [cost, target] of [[300, 20], [100, 0], [1000, 35.5], [250, 10]] as const) {
    const r = suggest(target, LIVE, { productCost: cost }, 0.05);
    const e = est(r);
    if (!e) { bad.push(`${cost}/${target}: none`); continue; }
    const meets = (pr: number) => { const x = est(price(pr, LIVE, { productCost: cost }, 0.05)); return !!x && Math.round(x.marginPercent * 100) >= Math.round(target * 100); };
    if (!meets(e.sellingPrice)) bad.push(`${cost}/${target}: ${e.sellingPrice} misses`);
    for (let pr = 499; pr < e.sellingPrice; pr++) if (meets(pr)) { bad.push(`${cost}/${target}: ${pr} < ${e.sellingPrice} also meets`); break; }
    if (e.commission !== Math.round(e.sellingPrice * 0.05)) bad.push(`${cost}/${target}: commission ${e.commission}`);
  }
  check("B-5 at 5%, each suggestion includes commission, meets the target and is the lowest whole-rupee price that does", bad.length === 0, bad.join("; "));
  check("B-5b at 5% a 95% target can never be met", refused(suggest(95, LIVE, {}, 0.05), "no-price"));
}

// ---- mode B ----
{
  const s = suggest(20, LIVE, { productCost: 400 });
  check("B1 free-delivery case: (400 + 49) ÷ 0.8 = 561.25 → ₹562", est(s)?.sellingPrice === 562 && est(s)?.deliveryDeduction === 49 && est(s)?.freeDelivery === true, show(s));
  check("B2 the amount and margin are worked out again at the rounded price (₹113, 20.10%, not ₹112.25, 20%)", est(s)?.remaining === 113 && est(s)?.marginPercent === 20.1, show(s));
}
{
  const s = suggest(20, T600, { productCost: 450 });
  check("B3 below-threshold case: 450 ÷ 0.8 = 562.50 → ₹563, with no deduction", est(s)?.sellingPrice === 563 && est(s)?.deliveryDeduction === 0 && est(s)?.freeDelivery === false, show(s));
}
{
  const exact = suggest(20, T600, { productCost: 479.2 }); // ÷ 0.8 = 599 exactly
  const over = suggest(20, T600, { productCost: 479.21 }); // 599.0125 → 600, which is the threshold
  check("B4 an exact whole-rupee answer just below the threshold is not rounded up", est(exact)?.sellingPrice === 599 && est(exact)?.marginPercent === 20, show(exact));
  check("B5 rounding up onto the threshold moves to the free-delivery case: (479.21 + 49) ÷ 0.8 → ₹661, never ₹600",
    est(over)?.sellingPrice === 661 && est(over)?.deliveryDeduction === 49, show(over));
  check("B6 if the MRP then rules out the free-delivery price, there is no suggestion", refused(suggest(20, T600, { productCost: 479.21, mrp: 660 }), "no-price", /No valid price suggestion/));
}
check("B7 a fractional threshold (599.5): ₹599 is below it, and free delivery starts at ₹600",
  est(suggest(0, { ...T600, freeShippingThreshold: 599.5 }, { productCost: 599 }))?.freeDelivery === false &&
  est(suggest(0, { ...T600, freeShippingThreshold: 599.5, deliveryCost: 0 }, { productCost: 599.2 }))?.sellingPrice === 600);
check("B8 never below ₹499, even with no costs and a 0% target; the real margin is shown", est(suggest(0))?.sellingPrice === 499 && est(suggest(0))?.marginPercent === 90.18);
check("B9 0% target: the price that covers costs and delivery exactly", est(suggest(0, LIVE, { productCost: 951 }))?.sellingPrice === 1000 && est(suggest(0, LIVE, { productCost: 951 }))?.remaining === 0);
check("B10 a ₹0 delivery cost: 400 ÷ 0.8 = ₹500", est(suggest(20, { ...LIVE, deliveryCost: 0 }, { productCost: 400 }))?.sellingPrice === 500);
check("B11 a suggestion equal to the MRP is accepted; with an MRP 1 paisa lower there is none, and no price is returned",
  est(suggest(20, LIVE, { productCost: 400, mrp: 562 }))?.sellingPrice === 562 && refused(suggest(20, LIVE, { productCost: 400, mrp: "561.99" }), "no-price", /MRP of ₹561\.99/));
check("B12 an MRP below ₹499 has no valid price", refused(suggest(0, LIVE, { mrp: 498 }), "no-price"));
check("B13 a target of 99.99% is never lowered to fit the MRP", refused(suggest(99.99, LIVE, { productCost: 100 }), "no-price", /at least 99\.99%/));
check("B14 all three costs count towards the price", est(suggest(20, LIVE, { productCost: 300, packagingCost: 60, otherCosts: 40 }))?.sellingPrice === 562);
check("B15 a very high threshold (free delivery off): below-threshold case only",
  est(suggest(20, { ...LIVE, freeShippingThreshold: Number.MAX_SAFE_INTEGER }, { productCost: 1000 }))?.sellingPrice === 1250);

{
  // Every price, the slow way: whole paise and hundredths of a percent only.
  let seed = 20261201;
  const random = (max: number) => { seed = (seed * 48271) % 2147483647; return seed % (max + 1); };
  const wrong: string[] = [];
  let below = 0, free = 0, none = 0;
  for (let i = 0; i < 4000; i++) {
    const threshold = [0, 499, 600, 750, 899.5, 1200][random(5)];
    const deliveryPaise = [0, 4900, 4950, 12000][random(3)];
    const costPaise = random(120_000), target = random(6000), mrpPaise = 45_000 + random(155_000);
    let lowest: number | null = null;
    for (let p = 499; p * 100 <= mrpPaise && lowest === null; p++) {
      const left = p * 100 - (p >= threshold ? deliveryPaise : 0) - costPaise;
      if (left * 10_000 >= p * 100 * target) lowest = p;
    }
    const r = suggest(target / 100, { ...LIVE, freeShippingThreshold: threshold, deliveryCost: deliveryPaise / 100 }, { productCost: costPaise / 100, mrp: mrpPaise / 100 });
    const e = est(r);
    if (lowest === null) none++; else if (lowest < threshold) below++; else free++;
    const matches = lowest === null
      ? refused(r, "no-price")
      : e?.sellingPrice === lowest && e.marginPercent * 100 >= target - 1e-6 && e.freeDelivery === lowest >= threshold;
    if (!matches) wrong.push(`#${i} T=${threshold} D=${deliveryPaise} K=${costPaise} m=${target} MRP=${mrpPaise}: expected ${lowest}, got ${show(r)}`);
  }
  check("B16 4,000 random cases: exactly the lowest price that works, or none, with every outcome covered",
    wrong.length === 0 && below > 100 && free > 100 && none > 100, wrong[0] || `below ${below}, free ${free}, none ${none}`);
}

// ---- inputs ----
{
  const BAD: unknown[] = ["", " ", "abc", "-1", -1, "+5", "1e3", "1,299", "₹500", "12.345", ".5", "5.", "NaN", NaN, "Infinity", Infinity, -Infinity, 1e21, 0.1 + 0.2, null, undefined, true, {}, [500]];
  const accepted: string[] = [];
  for (const bad of BAD) {
    for (const key of ["sellingPrice", "mrp", "productCost", "packagingCost", "otherCosts"]) {
      if (!refused(price(800, LIVE, { [key]: bad }), "invalid")) accepted.push(`check ${key}=${String(bad)}`);
    }
    for (const key of ["mrp", "productCost", "packagingCost", "otherCosts", "targetMargin"]) {
      if (!refused(suggest(20, LIVE, { [key]: bad }), "invalid")) accepted.push(`suggest ${key}=${String(bad)}`);
    }
  }
  check(`I1 blank, negative, NaN, infinite, exponent, comma, 3-decimal and non-number values are refused in every field (${BAD.length * 10} cases)`, accepted.length === 0, accepted.slice(0, 5).join("; "));
}
check("I2 target margin: 0 and 99.99 are valid; 100, 150 and −1 are refused",
  suggest(0).ok && !refused(suggest("99.99"), "invalid") && [100, "100", 150, -1].every((t) => refused(suggest(t), "invalid", /less than 100%/)));
check("I3 the largest amounts still add up exactly; 1 paisa more is refused",
  est(price(MAX_CALCULATOR_AMOUNT, LIVE, { mrp: MAX_CALCULATOR_AMOUNT, productCost: MAX_CALCULATOR_AMOUNT, packagingCost: "9999999.99" }))?.remaining === -10_000_048.99 &&
  refused(price(800, LIVE, { productCost: "10000000.01" }), "invalid", /can't be more than/));
check("I4 the largest costs with a 99.99% target: no suggestion, not a wrong price",
  refused(suggest(99.99, LIVE, { mrp: MAX_CALCULATOR_AMOUNT, productCost: MAX_CALCULATOR_AMOUNT, packagingCost: MAX_CALCULATOR_AMOUNT, otherCosts: MAX_CALCULATOR_AMOUNT }), "no-price"));
check("I5 every problem is reported, not just the first", refused(price("x", LIVE, { mrp: "y" }), "invalid", /Selling price must[\s\S]*MRP must/));
check("I6 typed text and numbers give the same estimate", show(price(" 799.50 ", LIVE, { productCost: "100" })) === show(price(799.5, LIVE, { productCost: 100 })));
check("I7 rupees: ₹1,29,900, ₹450.50 and −₹50", [formatRupees(129900), formatRupees(450.5), formatRupees(-50)].join(" ") === "₹1,29,900 ₹450.50 −₹50");

// ---- settings ----
{
  const ok = resolveDeliverySettings({ ...LIVE, deliveryCost: 60, upiEnabled: true });
  check("S1 live values are used as they are, with no fallbacks", ok.ok && ok.fallbacks.length === 0 && ok.settings.deliveryCost === 60 && Object.keys(ok.settings).length === 3);
  const zero = resolveDeliverySettings({ freeShippingThreshold: 0, standardShippingCharge: 0, deliveryCost: 0 });
  check("S2 ₹0 is a real value, not a missing one", zero.ok && zero.fallbacks.length === 0 && Object.values(zero.settings).every((v) => v === 0));
  const absent = [null, undefined, {}, "x"].map(resolveDeliverySettings);
  check("S3 no settings: all three existing fallbacks (499 / 49 / 49), each one named",
    absent.every((r) => r.ok && r.fallbacks.length === 3 && r.settings.freeShippingThreshold === FREE_SHIPPING_THRESHOLD &&
      r.settings.standardShippingCharge === STANDARD_SHIPPING_CHARGE && r.settings.deliveryCost === DEFAULT_DELIVERY_COST) &&
    [FREE_SHIPPING_THRESHOLD, STANDARD_SHIPPING_CHARGE, DEFAULT_DELIVERY_COST].join() === "499,49,49");
  check("S4 a non-number (text, null, true) uses only its own fallback",
    ["60", null, true].every((v) => { const r = resolveDeliverySettings({ ...LIVE, freeShippingThreshold: 700, deliveryCost: v }); return r.ok && r.fallbacks.join() === "deliveryCost" && r.settings.deliveryCost === 49 && r.settings.freeShippingThreshold === 700; }));
  const missed: string[] = [];
  for (const key of ["freeShippingThreshold", "standardShippingCharge", "deliveryCost"] as const) {
    for (const bad of [-1, -0.01, NaN, Infinity, -Infinity, 1e300]) {
      const settings = { ...LIVE, [key]: bad };
      if (resolveDeliverySettings(settings).ok || !refused(price(800, settings), "invalid", /setting is not valid/) || !refused(suggest(20, settings), "invalid", /setting is not valid/)) missed.push(`${key}=${bad}`);
    }
  }
  check("S5 negative, NaN, infinite or absurd settings are errors, and neither mode gives an estimate", missed.length === 0, missed.join());
}

// ---- source checks: layout, page and registration ----
{
  const layout = source("app/seller/layout.js");
  const nav = layout.slice(layout.indexOf("const navItems = ["), layout.indexOf("];"));
  const segments = layout.slice(layout.indexOf("SELLER_ROUTE_SEGMENTS = new Set(["), layout.indexOf("]);"));
  check("L1 the seller menu links to the calculator once", nav.split('{ href: "/seller/pricing-calculator", label: "Pricing Calculator"').length === 2);
  check("L2 the route is registered, so it gets the seller login check and menu (not the public storefront path)", segments.split('"pricing-calculator"').length === 2);
  check("L3 the page is at the linked address", existsSync(path.join(root, "app/seller/pricing-calculator/page.tsx")));
}
{
  const page = source("app/seller/pricing-calculator/page.tsx");
  const lib = source("lib/pricing/sellerPriceCalculator.ts");
  const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const forbidden = /\b(setDoc|addDoc|updateDoc|deleteDoc|writeBatch|runTransaction|fetch|XMLHttpRequest|sendBeacon|localStorage|sessionStorage|indexedDB|cookie|getAdminDb)\b|@\/lib\/ai|\/api\//;
  check("P1 neither file writes data, uses browser storage, or calls an API or AI service", !forbidden.test(code(page)) && !forbidden.test(code(lib)), code(page).match(forbidden)?.[0] || code(lib).match(forbidden)?.[0] || "");
  const firestore = page.match(/import \{([^}]*)\} from "firebase\/firestore"/)?.[1].trim();
  check("P2 the page only imports Firestore's doc and getDoc, and reads only settings/global",
    firestore === "doc, getDoc" && page.split("getDoc(").length === 2 && page.includes('getDoc(doc(db, "settings", "global"))'));
  const logs = [...code(page).matchAll(/console\.\w+\([^)]*\)/g)].map((m) => m[0]);
  check("P3 the only log is the settings read error; the calculations log nothing",
    logs.join() === 'console.error("Could not load delivery settings:", error)' && !/console\./.test(code(lib)));
  check("P4 the page turns off browser autocomplete for its inputs", page.includes('autoComplete="off"'));
  check("P5 the calculations import only the existing calculation-only rules",
    [...lib.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort().join() === "@/lib/commissionPolicy,@/lib/deliveryRules,@/lib/products/sellerProductValidation,@/lib/shippingRules");
  const said = page.replace(/\s+/g, " ");
  check("P6 the page says: estimate, before taxes, returns and other costs; one unit and seller; settings can change; which values are defaults",
    ["These are estimates, not your payout", "before GST and other taxes, returns, and any costs you haven&apos;t entered", "one unit of one product from one seller",
      "Each order keeps the ones in place when it was placed", "We couldn't load YOMICO's current delivery settings", "(default, not a live setting)"].every((t) => said.includes(t)));
}
{
  const mine = suites.filter((s: { name: string }) => s.name === "seller-price-calculator");
  check("R1 the suite is registered once, at this file, without an emulator",
    mine.length === 1 && mine[0].emulators === "" && path.join(root, mine[0].file) === fileURLToPath(import.meta.url));
}

console.log(`\n${pass}/${pass + fail} seller price calculator checks passed`);
process.exit(fail === 0 ? 0 : 1);
