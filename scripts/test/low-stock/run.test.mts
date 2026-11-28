/*
 * Plain-Node test (no emulator) — Smart Low-Stock Alerts rules
 * (lib/products/lowStock.ts).
 *
 * Proves: the alert level is the product's own minStock (else the default);
 * simple products are judged on product.stock; variant products are judged
 * per variant on each variant's OWN stock — the aggregate product.stock never
 * decides it, in either direction; the mobile catalogue's non-stock variant
 * shape falls back to product.stock like checkout; archived products are not
 * listed; out-of-stock sorts first; and submitted alert levels are validated.
 *
 * Run: npx tsx scripts/test/low-stock/run.test.mts
 */
import {
  DEFAULT_LOW_STOCK_THRESHOLD, buildLowStockReport, lowStockItemsFor, lowStockThreshold, stockLevel, validateLowStockThreshold,
} from "../../../lib/products/lowStock.ts";

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}

const LIVE = { approvalStatus: "approved", approved: true, active: true, title: "Lamp", productNumber: "PCT000001", sku: "LAMP-1", thumbnail: "https://x/t.jpg" };
const shirt = (variants: unknown[], extra: Record<string, unknown> = {}) => ({ ...LIVE, title: "Tee", minStock: 5, variants, ...extra });
const v = (id: string, color: string, size: string, stock: unknown) => ({ id, attributes: { Color: color, Size: size }, stock, price: 0 });

// ---- thresholds ----
check("T1 the alert level is the product's own minStock", lowStockThreshold({ minStock: 12 }) === 12 && lowStockThreshold({ minStock: 0 }) === 0);
check("T2 missing / invalid minStock (absent, negative, fraction, text, huge) -> the default",
  [undefined, -1, 2.5, "7", 1e9, null].every((m) => lowStockThreshold({ minStock: m }) === DEFAULT_LOW_STOCK_THRESHOLD));
check("T3 submitted levels: whole numbers 0–100000 only",
  validateLowStockThreshold(0).ok && validateLowStockThreshold(100000).ok &&
  [-1, 2.5, "5", 100001, NaN, null].every((x) => !validateLowStockThreshold(x).ok));
check("T4 levels: 0 = out; at or below the level = low; above = no alert", stockLevel(0, 5) === "out" && stockLevel(5, 5) === "low" && stockLevel(6, 5) === null && stockLevel(1, 0) === null);

// ---- simple products ----
{
  const at = lowStockItemsFor("p1", { ...LIVE, stock: 5, minStock: 5 });
  const above = lowStockItemsFor("p1", { ...LIVE, stock: 6, minStock: 5 });
  const out = lowStockItemsFor("p1", { ...LIVE, stock: 0, minStock: 5 });
  check("S1 a simple product at its level is 'low', with name, number, SKU, stock and level", at.length === 1 && at[0].level === "low" &&
    at[0].title === "Lamp" && at[0].productNumber === "PCT000001" && at[0].sku === "LAMP-1" && at[0].stock === 5 && at[0].threshold === 5 && at[0].variantId === null);
  check("S2 above its level -> no alert; at 0 -> 'out'", above.length === 0 && out.length === 1 && out[0].level === "out");
  check("S3 a seller-set level is respected (stock 8, level 10 -> low; default would say fine)",
    lowStockItemsFor("p1", { ...LIVE, stock: 8, minStock: 10 }).length === 1 && lowStockItemsFor("p1", { ...LIVE, stock: 8 }).length === 0);
  check("S4 broken stock values (negative, missing, text) count as 0 -> out", ["x", -3, undefined].every((s) => lowStockItemsFor("p", { ...LIVE, stock: s })[0]?.level === "out"));
}

// ---- variant products: variant stock is authoritative ----
{
  const p = shirt([v("m", "Black", "M", 0), v("l", "Black", "L", 40), v("s", "Black", "S", 3)], { stock: 43 });
  const items = lowStockItemsFor("shirt", p);
  check("V1 M at 0 is OUT and S at 3 is LOW even though the product total is 43; L at 40 has no alert",
    items.length === 2 && items.find((i) => i.variantId === "m")?.level === "out" && items.find((i) => i.variantId === "s")?.level === "low" &&
    !items.some((i) => i.variantId === "l"), JSON.stringify(items.map((i) => [i.variantLabel, i.stock, i.level])));
  check("V2 each alert names its variant ('Black / M') and carries that variant's own stock",
    items.find((i) => i.variantId === "m")?.variantLabel === "Black / M" && items.find((i) => i.variantId === "s")?.stock === 3);
  const healthyVariants = lowStockItemsFor("shirt", shirt([v("m", "Black", "M", 20), v("l", "Black", "L", 20)], { stock: 1 }));
  check("V3 the reverse: a low aggregate product.stock (1) never raises an alert when every variant is well stocked", healthyVariants.length === 0);
  const noAggregate = lowStockItemsFor("shirt", shirt([v("m", "Black", "M", 2), v("l", "Black", "L", 2)], { stock: 100 }));
  check("V4 a high aggregate (100) never hides low variants (2 and 2)", noAggregate.length === 2 && noAggregate.every((i) => i.level === "low"));
  const mobileShape = lowStockItemsFor("m1", { ...LIVE, minStock: 5, stock: 2, variants: [{ label: "Size", options: ["S", "M"] }] });
  check("V5 the mobile catalogue's {label, options} shape (no per-variant stock) uses product.stock, like checkout",
    mobileShape.length === 1 && mobileShape[0].variantId === null && mobileShape[0].stock === 2);
}

// ---- report ----
{
  const report = buildLowStockReport([
    { id: "a", data: { ...LIVE, title: "Alpha", stock: 4, minStock: 5 } },
    { id: "b", data: { ...LIVE, title: "Beta", stock: 0, minStock: 5 } },
    { id: "c", data: { ...LIVE, title: "Gamma", stock: 50, minStock: 5 } },
    { id: "d", data: { ...LIVE, title: "Archived", stock: 0, minStock: 5, archived: true, active: false } },
    { id: "e", data: shirt([v("m", "Red", "M", 0), v("l", "Red", "L", 1)], { title: "Tee" }) },
    { id: "f", data: { ...LIVE, title: "Pending", stock: 1, minStock: 5, approvalStatus: "pending", approved: false, active: false } },
  ]);
  const order = report.items.map((i) => `${i.title}${i.variantLabel ? ` ${i.variantLabel}` : ""}:${i.level}`).join(", ");
  check("R1 archived products are not listed; healthy ones neither", !report.items.some((i) => i.productId === "d" || i.productId === "c"));
  check("R2 out of stock first, then lowest stock", order === "Beta:out, Tee Red / M:out, Pending:low, Tee Red / L:low, Alpha:low", order);
  check("R3 summary: 2 out, 3 low, 4 products affected", report.summary.out === 2 && report.summary.low === 3 && report.summary.products === 4, JSON.stringify(report.summary));
  check("R4 a pending product still shows (its stock matters once approved) with its status", report.items.find((i) => i.productId === "f")?.status === "pending");
}

console.log(`\n${pass}/${pass + fail} low-stock checks passed`);
process.exit(fail === 0 ? 0 : 1);
