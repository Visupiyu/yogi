/*
 * Plain-Node test (no emulator) — low-stock digest logic
 * (lib/products/lowStockAlerts.ts).
 *
 * Proves: first sighting of a low / out item is new; the same stock again is
 * not (idempotent); Low -> Out alerts again; Out -> Low (partly restocked) does
 * not, but a later sell-out does; recovering above the level resets the item
 * so a later drop alerts again; each variant is its own item; a stored state
 * is read defensively; and the digest wording (out of stock first, at most 3
 * named, the rest counted, variant names shown).
 *
 * Run: npx tsx scripts/test/low-stock-alerts/run.test.mts
 */
import { buildLowStockReport, type LowStockItem } from "../../../lib/products/lowStock.ts";
import { DIGEST_ITEMS_SHOWN, alertKey, diffLowStockAlerts, lowStockDigest, readAlertState, type AlertState } from "../../../lib/products/lowStockAlerts.ts";

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}

const LIVE = { approvalStatus: "approved", approved: true, active: true, minStock: 5 };
const report = (products: Record<string, Record<string, unknown>>) =>
  buildLowStockReport(Object.entries(products).map(([id, data]) => ({ id, data: { ...LIVE, ...data } }))).items;
const keys = (items: LowStockItem[]) => items.map(alertKey).sort().join(",");
const shirt = (m: number, l: number) => ({
  title: "Tee", stock: m + l,
  variants: [
    { id: "m", attributes: { Color: "Black", Size: "M" }, stock: m, price: 0 },
    { id: "l", attributes: { Color: "Black", Size: "L" }, stock: l, price: 0 },
  ],
});

// ---- keys & state ----
check("K1 an item's key is the product, or product:variant", alertKey({ productId: "p", variantId: null }) === "p" && alertKey({ productId: "p", variantId: "v" }) === "p:v");
check("K2 a stored state is read defensively (bad shapes / levels ignored)",
  JSON.stringify(readAlertState({ items: { a: "low", b: "out", c: "high", d: 3, "": "low" } })) === '{"a":"low","b":"out"}' &&
  JSON.stringify(readAlertState(null)) === "{}" && JSON.stringify(readAlertState({ items: ["low"] })) === "{}");

// ---- the lifecycle ----
let state: AlertState = {};
const step = (products: Record<string, Record<string, unknown>>) => {
  const d = diffLowStockAlerts(state, report(products));
  state = d.nextState;
  return d;
};

const d1 = step({ lamp: { title: "Lamp", stock: 3 }, mug: { title: "Mug", stock: 50 }, tee: shirt(0, 40) });
check("L1 first sighting: Lamp (low) and Tee Black / M (out) are new; Mug and Tee L are fine", keys(d1.newAlerts) === "lamp,tee:m" && d1.changed, keys(d1.newAlerts));
check("L2 each variant is its own item (the Tee's product total of 40 never hides M)", d1.newAlerts.some((i) => i.variantId === "m" && i.level === "out"));

const d2 = step({ lamp: { title: "Lamp", stock: 3 }, mug: { title: "Mug", stock: 50 }, tee: shirt(0, 40) });
check("L3 the same stock again: nothing new, state unchanged (re-running a day is a no-op)", d2.newAlerts.length === 0 && !d2.changed);

const d3 = step({ lamp: { title: "Lamp", stock: 2 }, mug: { title: "Mug", stock: 50 }, tee: shirt(0, 40) });
check("L4 a still-low item selling down further (3 -> 2) is NOT re-alerted", d3.newAlerts.length === 0);

const d4 = step({ lamp: { title: "Lamp", stock: 0 }, mug: { title: "Mug", stock: 50 }, tee: shirt(0, 40) });
check("L5 Low -> Out alerts again (Lamp)", keys(d4.newAlerts) === "lamp" && d4.newAlerts[0].level === "out" && state.lamp === "out");

const d5 = step({ lamp: { title: "Lamp", stock: 0 }, mug: { title: "Mug", stock: 50 }, tee: shirt(2, 40) });
check("L6 Out -> Low (Tee M partly restocked to 2) is not new, and is remembered as low", d5.newAlerts.length === 0 && state["tee:m"] === "low");
const d6 = step({ lamp: { title: "Lamp", stock: 0 }, mug: { title: "Mug", stock: 50 }, tee: shirt(0, 40) });
check("L7 …and selling out again after that alerts again", keys(d6.newAlerts) === "tee:m");

const d7 = step({ lamp: { title: "Lamp", stock: 30 }, mug: { title: "Mug", stock: 50 }, tee: shirt(0, 40) });
check("L8 recovery above the level drops the item from the state, without a notification", d7.newAlerts.length === 0 && !("lamp" in state) && d7.changed);
const d8 = step({ lamp: { title: "Lamp", stock: 4 }, mug: { title: "Mug", stock: 50 }, tee: shirt(0, 40) });
check("L9 …so a later drop to low alerts again", keys(d8.newAlerts) === "lamp" && d8.newAlerts[0].level === "low");

const d9 = step({ lamp: { title: "Lamp", stock: 4, archived: true, active: false }, mug: { title: "Mug", stock: 50 }, tee: shirt(0, 40) });
check("L10 archiving a low product removes it from the state (archived products are never alerted)", d9.newAlerts.length === 0 && !("lamp" in state));
check("L11 a deleted product simply leaves the state", (() => { const d = diffLowStockAlerts({ gone: "low" }, []); return d.newAlerts.length === 0 && JSON.stringify(d.nextState) === "{}" && d.changed; })());

// ---- digest wording ----
{
  const items = report({
    a: { title: "Alpha", stock: 4 }, b: { title: "Beta", stock: 0 }, c: { title: "Gamma", stock: 1 },
    d: { title: "Delta", stock: 0 }, tee: shirt(0, 40),
  });
  const n = lowStockDigest("seller_1", items);
  check("D1 one notification addressed to the seller, in the seller feed", n.userId === "seller_1" && n.role === "seller" && n.type === "inventory" && n.read === false);
  check("D2 title counts out of stock and running low", n.title === "⚠️ 3 items out of stock, 2 items running low", n.title);
  check(`D3 out of stock first, at most ${DIGEST_ITEMS_SHOWN} named (variant shown), the rest counted, and where to act`,
    n.message === "Beta is out of stock; Delta is out of stock; Tee (Black / M) is out of stock; and 2 more items. Restock from Inventory → Low Stock Alerts.", n.message);
  const one = lowStockDigest("s", items.filter((i) => i.productId === "c"));
  check("D4 a single low item reads naturally", one.title === "⚠️ 1 item running low" && one.message === "Gamma has 1 left. Restock from Inventory → Low Stock Alerts.", `${one.title} | ${one.message}`);
}

console.log(`\n${pass}/${pass + fail} low-stock-alerts checks passed`);
process.exit(fail === 0 ? 0 : 1);
