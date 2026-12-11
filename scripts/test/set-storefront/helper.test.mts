/*
 * Plain-Node unit test (no emulator) — Set Products P4 customer presentation
 * and the browser purchase-gate design.
 *
 * Proves: the browser reads the gate strictly (only an OK response whose body
 * is exactly { purchasable: true } opens it; loading, errors, non-200, "true"
 * as a string, malformed JSON all fail closed) and shares one request;
 * isProductVisible's explicit `setPurchasable` is honoured ONLY in a browser
 * and only when exactly true — on the server it can never open the gate;
 * single products are unaffected everywhere; the customer labels describe a
 * set as complete sets; cart lines and card views carry a set label only for
 * sets; cart reconcile / reorder respect the gate value; order emails list a
 * set line's SNAPSHOT contents, HTML-escaped, and single-product emails are
 * unchanged.
 *
 * Run:  npm test -- set-storefront-helper
 */
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;

const pres = await import("../../../lib/storefront/setPresentation.ts");
const client = await import("../../../lib/storefront/setAvailabilityClient.ts");
const { isProductVisible } = await import("../../../lib/products/visibility.ts");
const { isStorefrontVisible, toLegacyProduct } = await import("../../../lib/products/legacyDisplay.ts");
const { buildCartLine } = await import("../../../lib/cart.ts");
const { checkLine } = await import("../../../lib/cartReconcile.ts");
const { planReorderLine } = await import("../../../lib/cartReorder.ts");
const { buildOrderStatusEmail } = await import("../../../lib/orderStatusEmail.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}
const J = JSON.stringify;
const LIVE = { active: true, approvalStatus: "approved", vendorId: "v1", title: "Kurti Set", sellingPrice: 1299, stock: 4 };
const CONTENTS = [{ name: "Kurti", qty: 1, description: "Cotton" }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }];
const SET = { ...LIVE, listingType: "set", setContents: CONTENTS };
const SINGLE = { ...LIVE, title: "Brass Lamp" };
const asBrowser = <T,>(fn: () => T): T => {
  (globalThis as any).window = {};
  try { return fn(); } finally { delete (globalThis as any).window; }
};

// 1. strict parsing of the endpoint answer
const parsed = [
  client.parseSetAvailability(true, { purchasable: true }),
  client.parseSetAvailability(true, { purchasable: "true" }),
  client.parseSetAvailability(true, { purchasable: 1 }),
  client.parseSetAvailability(false, { purchasable: true }),
  client.parseSetAvailability(true, null),
  client.parseSetAvailability(true, "true"),
  client.parseSetAvailability(true, {}),
];
check("1 parseSetAvailability: only an OK response with exactly { purchasable: true } opens the browser gate",
  J(parsed) === J([true, false, false, false, false, false, false]), J(parsed));

// 2. fetchSetPurchasable fails closed and shares one request
const realFetch = globalThis.fetch;
const run = async (impl: () => Promise<Response>) => {
  client.resetSetAvailabilityCache();
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return impl(); }) as typeof fetch;
  const [a, b] = await Promise.all([client.fetchSetPurchasable(), client.fetchSetPurchasable()]);
  const c = await client.fetchSetPurchasable();
  return { a, b, c, calls };
};
const ok = await run(async () => new Response(JSON.stringify({ purchasable: true }), { status: 200 }));
const off = await run(async () => new Response(JSON.stringify({ purchasable: false }), { status: 200 }));
const str = await run(async () => new Response(JSON.stringify({ purchasable: "true" }), { status: 200 }));
const e500 = await run(async () => new Response(JSON.stringify({ purchasable: true }), { status: 500 }));
const bad = await run(async () => new Response("not json", { status: 200 }));
const thrown = await run(async () => { throw new Error("offline"); });
globalThis.fetch = realFetch;
client.resetSetAvailabilityCache();
check("2 fetchSetPurchasable: true only for { purchasable: true }; false for false / \"true\" / HTTP 500 / malformed JSON / network error; concurrent and repeat callers share ONE request",
  ok.a && ok.b && ok.c && ok.calls === 1 && !off.a && !str.a && !e500.a && !bad.a && !thrown.a && thrown.calls === 1,
  J({ ok, off: off.a, str: str.a, e500: e500.a, bad: bad.a, thrown: thrown.a }));

// 3. the explicit gate value: browser only, exactly true only
const server = {
  noOpt: isProductVisible(SET),
  optTrue: isProductVisible(SET, { setPurchasable: true }),
};
const browser = asBrowser(() => ({
  noOpt: isProductVisible(SET),
  optFalse: isProductVisible(SET, { setPurchasable: false }),
  optTruthy: isProductVisible(SET, { setPurchasable: "true" as unknown as boolean }),
  optTrue: isProductVisible(SET, { setPurchasable: true }),
  pendingSetTrue: isProductVisible({ ...SET, approvalStatus: "pending" }, { setPurchasable: true }),
  blockedSetTrue: isProductVisible({ ...SET, active: false }, { setPurchasable: true }),
  storefront: isStorefrontVisible(SET, { setPurchasable: true }),
}));
check("3 isProductVisible(product, { setPurchasable }): on the SERVER the option can never open the gate; in a BROWSER only exactly true shows a set, and never a pending or blocked one",
  !server.noOpt && !server.optTrue &&
  !browser.noOpt && !browser.optFalse && !browser.optTruthy && browser.optTrue && !browser.pendingSetTrue && !browser.blockedSetTrue && browser.storefront,
  J({ server, browser }));

// 4. the server env gate still rules on the server
process.env.YOMICO_SET_PRODUCTS_PURCHASABLE = "true";
const envOn = isProductVisible(SET);
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
check("4 the server-side environment gate remains the authority on the server (ON -> visible, OFF -> hidden whatever the option)", envOn && !isProductVisible(SET, { setPurchasable: true }));

// 5. single products unaffected
const singles = [isProductVisible(SINGLE), isProductVisible(SINGLE, { setPurchasable: false }), asBrowser(() => isProductVisible(SINGLE)), isStorefrontVisible(SINGLE)];
check("5 single products are visible exactly as before, with or without the option, on server and browser", singles.every(Boolean), J(singles));

// 6. customer labels
const p = pres.setPresentationOf(SET);
const s = pres.setPresentationOf(SINGLE);
const broken = pres.setPresentationOf({ listingType: "set", setContents: [{ name: 5 }] });
check("6 labels: a Combo reads as complete Combos (\"Combo · 3 pieces\", \"per Combo of 3 pieces\", \"2 Combos\", \"only 1 Combo left\"); single products keep their wording; unusable stored contents show no list",
  p.isSet && p.pieceCount === 3 && pres.setBadgeText(p) === "Combo · 3 pieces" && pres.setPriceSuffix(p) === "per Combo of 3 pieces" &&
  pres.setQuantityText(p, 2) === "2 Combos" && pres.setQuantityText(p, 1) === "1 Combo" && pres.lowStockText(p, 1) === "only 1 Combo left" &&
  pres.setContentsSummary(p) === "Kurti × 1, Pant × 1, Dupatta × 1" &&
  !s.isSet && pres.setBadgeText(s) === "" && pres.setPriceSuffix(s) === "" && pres.setQuantityText(s, 2) === "2" && pres.lowStockText(s, 3) === "only 3 left" &&
  broken.isSet && broken.contentsUnavailable && broken.entries.length === 0 && pres.setBadgeText(broken) === "Combo",
  J({ p, broken }));

// 7. cart line + card view
const setLine = buildCartLine({ id: "p_set", name: "Kurti Set", price: 1299, stock: 4, ...SET }, { qty: 1 });
const singleLine = buildCartLine({ id: "p_single", name: "Lamp", price: 999, stock: 4, vendorId: "v1" }, { qty: 1 });
const setView = toLegacyProduct("p_set", SET);
const singleView = toLegacyProduct("p_single", SINGLE);
check("7 cart lines and card views carry a display-only set label ONLY for sets; a single product's cart line keeps exactly its old keys",
  setLine.setLabel === "Combo · 3 pieces" && !("setLabel" in singleLine) &&
  J(Object.keys(singleLine).sort()) === J(["color", "id", "image", "mrp", "name", "price", "qty", "size", "stock", "vendorId", "vendorName"]) &&
  setView.setLabel === "Combo · 3 pieces" && !("setLabel" in singleView),
  J({ setLine, singleKeys: Object.keys(singleLine).sort() }));

// 8. cart reconcile + reorder follow the gate value
const cartSet = { id: "p_set", name: "Kurti Set", price: 1299, stock: 4, qty: 1 } as any;
const reconcile = asBrowser(() => ({
  off: checkLine(cartSet, SET).issue,
  on: checkLine(cartSet, SET, { setPurchasable: true }).issue,
  single: checkLine({ ...cartSet, id: "p_single" }, SINGLE).issue,
}));
const reorder = asBrowser(() => ({
  off: planReorderLine({ id: "p_set", qty: 1 }, SET).ok,
  on: planReorderLine({ id: "p_set", qty: 1 }, SET, { setPurchasable: true }).ok,
}));
check("8 cart reconcile and reorder treat a set as unavailable unless the browser has the server's gate = true; single lines unchanged",
  reconcile.off === "unavailable" && reconcile.on === null && reconcile.single === null && reorder.off === false && reorder.on === true,
  J({ reconcile, reorder }));

// 9. emails: snapshot contents, escaped; single unchanged
const evil = [{ name: "<script>alert(1)</script>", qty: 1 }, { name: "Pant & \"Co\"", qty: 2, description: "x" }];
const order = {
  customerName: "Asha", orderNumber: "ORD1", finalTotal: 2598,
  items: [
    { name: "Kurti Set", qty: 2, listingType: "set", setContents: CONTENTS },
    { name: "Evil Set", qty: 1, listingType: "set", setContents: evil },
    { name: "Lamp", qty: 3 },
  ],
};
const mail = buildOrderStatusEmail("o1", order, "placed");
const singleMail = buildOrderStatusEmail("o2", { customerName: "Asha", orderNumber: "ORD2", finalTotal: 10, items: [{ name: "Lamp", qty: 3 }] }, "placed");
check("9 order emails list each set line's SNAPSHOT contents (HTML-escaped: no raw <script>, & and quotes encoded; plain-text part too); a single-product line is rendered exactly as before",
  mail.html.includes("Combo · 3 pieces — each Combo contains: Kurti × 1, Pant × 1, Dupatta × 1") &&
  !mail.html.includes("<script>") && mail.html.includes("&lt;script&gt;alert(1)&lt;/script&gt; × 1") &&
  mail.html.includes("Pant &amp; &quot;Co&quot; × 2") &&
  mail.text.includes("  Combo · 3 pieces — each Combo contains: Kurti × 1, Pant × 1, Dupatta × 1") &&
  mail.html.includes("<li>Lamp × 3</li>") &&
  singleMail.html.includes("<ul><li>Lamp × 3</li></ul>") && !singleMail.html.includes("Set") && !singleMail.text.includes("Set") &&
  singleMail.text.split("\n").includes("- Lamp x 3"),
  mail.html.slice(0, 0));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
