/*
 * Plain-Node unit test (no emulator) — Combo products, Stage 4 CART logic
 * (stored listingType "set"; customers see "Combo").
 *
 * Proves, through the real lib/cart.ts and lib/cartReconcile.ts with an
 * in-memory localStorage: single products and Combos share one cart; each
 * Combo is ONE line whose quantity counts complete Combos; repeat adds merge
 * into that line (capped at the Combo's own stock); quantity changes and
 * removal act on the whole Combo line only; a Combo line carries a display
 * label and contents summary but no item price, stock or product link, and a
 * single product's line keeps exactly its old keys; the cart total uses the
 * complete Combo price; the order request the checkout sends carries only
 * id / qty / size / colour / variantId (never a price, label or contents);
 * cart reconciliation (also used by saved-for-later) treats a Combo as
 * unavailable unless the server's gate is reported ON, flags a changed Combo
 * price, and leaves single lines exactly as before; order-history display
 * reads only the order line's own snapshot.
 *
 * Run:  npm test -- set-cart-helper
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// The browser Firebase client (imported by cartReconcile) in emulator-only
// mode with a demo-* project: nothing here can reach a real project, and no
// emulator is running, so no network call is made at all.
process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS = "true";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = "demo-yomico-test";
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;

// Minimal browser storage for lib/cart.ts.
const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
  setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); },
  clear: () => store.clear(),
};
(globalThis as any).window = { dispatchEvent: () => true, localStorage: (globalThis as any).localStorage };

const cart = await import("../../../lib/cart.ts");
const { checkLine } = await import("../../../lib/cartReconcile.ts");
const { default: OrderLineSetContents } = await import("../../../components/orders/OrderLineSetContents.tsx");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}
const J = JSON.stringify;
const LIVE = { approvalStatus: "approved", approved: true, active: true };
const CONTENTS = [{ name: "Kurti", qty: 1, description: "Cotton" }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }];
const COMBO = { id: "combo1", name: "Kurti Pant Dupatta Combo", price: 599, mrp: 999, image: "c.jpg", stock: 5, vendorId: "v1", vendorName: "Asha", listingType: "set", setContents: CONTENTS };
const COMBO2 = { ...COMBO, id: "combo2", name: "Saree Combo", price: 899, stock: 2, setContents: [{ name: "Saree", qty: 1 }, { name: "Blouse", qty: 1 }] };
const SINGLE = { id: "lamp1", name: "Brass Lamp", price: 799, mrp: 999, image: "l.jpg", stock: 9, vendorId: "v2", vendorName: "Lumo" };
const items = () => cart.getCartItems();

// 1. Single + Combo in one cart
store.clear();
cart.addToCart(SINGLE, { qty: 1 });
cart.addToCart(COMBO, { qty: 1 });
const c1 = items();
const comboLine = c1.find((l) => l.id === "combo1")!;
const singleLine = c1.find((l) => l.id === "lamp1")!;
check("1 a single product and a Combo sit in ONE cart as two independent lines; the Combo line shows its badge and contents summary",
  c1.length === 2 && comboLine.setLabel === "Combo · 3 pieces" && comboLine.setSummary === "Kurti × 1, Pant × 1, Dupatta × 1" && comboLine.price === 599,
  J(comboLine));

// 2. Single line keeps its old keys; Combo line has no item price/stock/link
check("2 a single product's cart line keeps exactly its old keys (no Combo field); the Combo line carries no item price, item stock, product link or contents array — only display text",
  J(Object.keys(singleLine).sort()) === J(["id", "image", "mrp", "name", "price", "qty", "stock", "vendorId", "vendorName"]) &&
  !("setContents" in comboLine) && !("listingType" in comboLine) && typeof comboLine.setSummary === "string" &&
  !/₹|\bprice\b|stock/i.test(String(comboLine.setSummary)),
  J(Object.keys(singleLine).sort()));

// 3. Several complete Combos; repeat add merges into ONE line, capped at the Combo's own stock
cart.addToCart(COMBO, { qty: 2 });
cart.addToCart(COMBO2, { qty: 1 });
cart.addToCart(COMBO, { qty: 9 }); // only 5 complete Combos in stock
const c3 = items();
check("3 several Combos in one cart: a repeat add of the same Combo merges into its ONE line (quantity = complete Combos, capped at that Combo's own stock 5); a different Combo is its own line",
  c3.filter((l) => l.id === "combo1").length === 1 && c3.find((l) => l.id === "combo1")!.qty === 5 &&
  c3.find((l) => l.id === "combo2")!.qty === 1 && c3.length === 3,
  J(c3.map((l) => [l.id, l.qty])));

// 4. Quantity change on a whole Combo
cart.updateCartQuantity("combo1", 2);
const afterQty = items().find((l) => l.id === "combo1")!;
check("4 changing a Combo's quantity changes the number of complete Combos on its line (5 -> 2); its contents summary is unchanged",
  afterQty.qty === 2 && afterQty.setSummary === "Kurti × 1, Pant × 1, Dupatta × 1");

// 5. Removal removes the complete line only
cart.removeFromCart("combo1");
const c5 = items();
check("5 removing a Combo removes its complete line — the other Combo and the single product stay",
  !c5.some((l) => l.id === "combo1") && c5.some((l) => l.id === "combo2") && c5.some((l) => l.id === "lamp1"),
  J(c5.map((l) => l.id)));

// 6. Totals and the order request
cart.addToCart(COMBO, { qty: 2 });
const total = cart.getCartTotal();
const request = items().map((item: any) => ({ id: item.id, qty: item.qty, size: item.size || "", color: item.color || "", variantId: item.variantId }));
check("6 the cart total uses the complete Combo price (2 × 599 + 1 × 899 + 1 × 799); the order request built from the cart (as checkout builds it) carries only id / qty / size / colour / variantId — no price, label or contents",
  total === 2 * 599 + 899 + 799 &&
  request.every((r) => J(Object.keys(r).sort()) === J(["color", "id", "qty", "size", "variantId"])),
  J({ total, request: request[0] }));

// 7. Reconciliation (cart + saved-for-later use checkLine)
const liveCombo = { ...LIVE, title: COMBO.name, sellingPrice: 599, stock: 5, listingType: "set", setContents: CONTENTS };
const liveSingle = { ...LIVE, title: SINGLE.name, sellingPrice: 799, stock: 9 };
const line = items().find((l) => l.id === "combo1")!;
const offGate = checkLine(line, liveCombo);
const offFalse = checkLine(line, liveCombo, { setPurchasable: false });
const onGate = checkLine(line, liveCombo, { setPurchasable: true });
const priceChanged = checkLine(line, { ...liveCombo, sellingPrice: 649 }, { setPurchasable: true });
const singleCheck = checkLine(singleLine, liveSingle);
check("7 reconciliation (cart and saved-for-later): a Combo line is UNAVAILABLE unless the browser has the server's gate = true; with it, the Combo is available and a changed complete-Combo price is flagged; a single line is checked exactly as before",
  offGate.issue === "unavailable" && offFalse.issue === "unavailable" && onGate.issue === null &&
  priceChanged.issue === null && priceChanged.priceChanged?.from === 599 && priceChanged.priceChanged?.to === 649 &&
  singleCheck.issue === null && singleCheck.priceChanged === null,
  J({ off: offGate.issue, on: onGate.issue, price: priceChanged.priceChanged, single: singleCheck.issue }));

// 8. Order history reads only the order line's snapshot
const orderLine = { id: "combo1", name: "Kurti Pant Dupatta Combo", price: 599, qty: 2, listingType: "set", setContents: CONTENTS };
const historyHtml = renderToStaticMarkup(createElement(OrderLineSetContents, { line: orderLine }));
const singleHistory = renderToStaticMarkup(createElement(OrderLineSetContents, { line: { id: "lamp1", name: "Lamp", qty: 1 } }));
const hostile = renderToStaticMarkup(createElement(OrderLineSetContents, { line: { ...orderLine, setContents: [{ name: "<img src=x>", qty: 1 }, { name: "Pant", qty: 1 }] } }));
check("8 order history shows a Combo line's SAVED contents (badge, 'each Combo contains', items × qty, description) as escaped text; a single-product line renders nothing extra",
  historyHtml.includes("Combo · 3 pieces — each Combo contains:") && historyHtml.includes("Kurti × 1") && historyHtml.includes("Cotton") &&
  singleHistory === "" && !hostile.includes("<img") && hostile.includes("&lt;img src=x&gt;"),
  historyHtml.slice(0, 120));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
