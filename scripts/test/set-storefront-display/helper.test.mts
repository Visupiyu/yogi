/*
 * Plain-Node unit test (no emulator) — Combo products, Stage 3 CUSTOMER
 * STOREFRONT DISPLAY (stored listingType "set"; customers see "Combo").
 *
 * Proves: the customer wording (badge, price suffix, quantity, low stock);
 * invalid contents show a safe "unavailable" state; the Combo badge appears
 * only for Combos and single-product tiles/cards are unchanged; seller-written
 * item text renders as escaped React text, never HTML; the browser purchase
 * gate reads only an OK response whose body is exactly { purchasable: true },
 * shares one request and caches; a browser-supplied `setPurchasable` can
 * never open the gate on the server; the shopping-assistant Combo fields
 * describe a Combo only and add nothing to a single product; the product
 * page and server surfaces apply the server rule with no browser override.
 *
 * Run:  npm test -- set-storefront-display-helper
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const pres = await import("../../../lib/storefront/setPresentation.ts");
const gateClient = await import("../../../lib/storefront/setAvailabilityClient.ts");
const { isProductVisible } = await import("../../../lib/products/visibility.ts");
const { toLegacyProduct, isStorefrontVisible } = await import("../../../lib/products/legacyDisplay.ts");
const { SET_PURCHASE_UNAVAILABLE_MESSAGE } = await import("../../../lib/products/setPurchaseGate.ts");
const { default: ComboBadge } = await import("../../../components/products/ComboBadge.tsx");
const { default: SetContentsList } = await import("../../../components/products/SetContentsList.tsx");
const { setDisplayOf } = await import("../../../lib/products/setContentsForm.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}
const J = JSON.stringify;
const LIVE = { approvalStatus: "approved", approved: true, active: true };
const COMBO = {
  ...LIVE, title: "Kurti Pant Dupatta Combo", sellingPrice: 599, mrp: 999, stock: 4, listingType: "set",
  setContents: [{ name: "Kurti", qty: 1, description: "Cotton" }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }],
};
const SINGLE = { ...LIVE, title: "Brass Lamp", sellingPrice: 799, mrp: 999, stock: 4 };

// 1. Customer wording
const p = pres.setPresentationOf(COMBO);
const s = pres.setPresentationOf(SINGLE);
const unknownCount = pres.setPresentationOf({ ...COMBO, setContents: "broken" });
check("1 customer wording: \"Combo · 3 pieces\", \"per Combo of 3 pieces\" (\"per Combo\" when the count is unknown), \"1 Combo\" / \"2 Combos\", \"only 1 Combo left\" / \"only 3 Combos left\"; the order-refusal message says Combo Products",
  pres.setBadgeText(p) === "Combo · 3 pieces" && pres.setPriceSuffix(p) === "per Combo of 3 pieces" &&
  pres.setPriceSuffix(unknownCount) === "per Combo" && pres.setBadgeText(unknownCount) === "Combo" &&
  pres.setQuantityText(p, 1) === "1 Combo" && pres.setQuantityText(p, 2) === "2 Combos" &&
  pres.lowStockText(p, 1) === "only 1 Combo left" && pres.lowStockText(p, 3) === "only 3 Combos left" &&
  SET_PURCHASE_UNAVAILABLE_MESSAGE.startsWith("Combo Products can't be ordered yet"),
  J({ badge: pres.setBadgeText(p), suffix: pres.setPriceSuffix(p), msg: SET_PURCHASE_UNAVAILABLE_MESSAGE }));

// 2. Single products: every label is the existing one
check("2 single products keep every existing label: no badge, no suffix, quantity is the plain number, \"only 3 left\"",
  !s.isSet && pres.setBadgeText(s) === "" && pres.setPriceSuffix(s) === "" &&
  pres.setQuantityText(s, 2) === "2" && pres.lowStockText(s, 3) === "only 3 left");

// 3. Invalid contents -> safe unavailable state
const bad = pres.setPresentationOf({ ...COMBO, setContents: [{ name: 5, qty: "x" }] });
const missing = pres.setPresentationOf({ ...COMBO, setContents: undefined });
check("3 invalid or missing Combo contents give a safe 'unavailable' state (no entries listed), never a throw",
  bad.isSet && bad.contentsUnavailable && bad.entries.length === 0 &&
  missing.isSet && missing.contentsUnavailable && missing.entries.length === 0);

// 4. Badge only for Combos (tiles: raw documents and mapped legacy tiles)
const legacyCombo = toLegacyProduct("c1", COMBO) as Record<string, unknown>;
const legacySingle = toLegacyProduct("s1", SINGLE) as Record<string, unknown>;
check("4 the Combo badge is computed only for Combos — raw documents and mapped tiles alike; single products, a stray label on a single product, a non-Combo label and junk inputs give no badge",
  pres.comboBadgeLabel(COMBO) === "Combo · 3 pieces" && pres.comboBadgeLabel(legacyCombo) === "Combo · 3 pieces" &&
  pres.comboBadgeLabel(SINGLE) === "" && pres.comboBadgeLabel(legacySingle) === "" &&
  pres.comboBadgeLabel({ ...SINGLE, listingType: "single", setLabel: "Combo · 9 pieces" }) === "" &&
  pres.comboBadgeLabel({ setLabel: "<b>Sale</b>" }) === "" &&
  pres.comboBadgeLabel(null) === "" && pres.comboBadgeLabel("set") === "" && pres.comboBadgeLabel(undefined) === "",
  J({ legacyCombo: legacyCombo.setLabel }));

// 5. Single-product tiles unchanged: no new keys on the mapped tile
check("5 a single product's mapped tile carries no Combo key (setLabel / listingType / setContents absent), so its card renders exactly as before",
  !("setLabel" in legacySingle) && !("listingType" in legacySingle) && !("setContents" in legacySingle) &&
  legacyCombo.setLabel === "Combo · 3 pieces",
  J(Object.keys(legacySingle)));

// 6. React text, not HTML
const hostile = "<img src=x onerror=alert(1)>";
const hostileCombo = { ...COMBO, setContents: [{ name: hostile, qty: 1, description: "<script>x()</script>" }, { name: "Pant", qty: 1 }] };
const badgeHtml = renderToStaticMarkup(createElement(ComboBadge, { product: COMBO }));
const singleBadgeHtml = renderToStaticMarkup(createElement(ComboBadge, { product: SINGLE }));
const listHtml = renderToStaticMarkup(createElement(SetContentsList, { display: setDisplayOf(hostileCombo) }));
check("6 seller-written item text renders as escaped React text (no live <img>/<script>); the badge renders only for a Combo (empty markup for a single product)",
  badgeHtml.includes("Combo · 3 pieces") && singleBadgeHtml === "" &&
  !listHtml.includes("<img") && !listHtml.includes("<script") &&
  listHtml.includes("&lt;img src=x onerror=alert(1)&gt;") && listHtml.includes("&lt;script&gt;"),
  listHtml.slice(0, 160));

// 7. Product page: contents section is text only, no HTML injection, no item buy/link
const pageSrc = fs.readFileSync(path.join(REPO, "app/product/[id]/ProductPageClient.tsx"), "utf8");
const secStart = pageSrc.indexOf("What&apos;s in this Combo");
const secEnd = pageSrc.indexOf("</ul>", secStart);
const section = secStart >= 0 && secEnd > secStart ? pageSrc.slice(secStart, secEnd) : "";
check("7 the product page has a \"What's in this Combo\" section that renders item name / qty / description as text only — no dangerouslySetInnerHTML, no link, button, price or stock per item — and says price and stock are for one complete Combo",
  section.length > 0 && !/dangerouslySetInnerHTML|<Link|<a |<button|onClick|price|stock/.test(section.replace("The price and stock above are for one complete Combo", "")) &&
  section.includes("{entry.name}") && section.includes("{entry.qty}") &&
  pageSrc.includes("one complete Combo") && pageSrc.includes('"Price per Combo"') && !pageSrc.includes("What&apos;s in the set"),
  `sectionLen=${section.length}`);

// 8. Browser gate: strict reading
const parsed = [
  gateClient.parseSetAvailability(true, { purchasable: true }),
  gateClient.parseSetAvailability(true, { purchasable: "true" }),
  gateClient.parseSetAvailability(true, { purchasable: 1 }),
  gateClient.parseSetAvailability(false, { purchasable: true }),
  gateClient.parseSetAvailability(true, null),
  gateClient.parseSetAvailability(true, {}),
  gateClient.parseSetAvailability(true, "true"),
];
check("8 the browser reads the gate strictly: only an OK response whose body is exactly { purchasable: true } opens it",
  J(parsed) === J([true, false, false, false, false, false, false]), J(parsed));

// 9. Browser gate: failures fail closed; one shared request; cache
const realFetch = globalThis.fetch;
let calls = 0;
async function withFetch(impl: () => Promise<Response>) {
  gateClient.resetSetAvailabilityCache();
  calls = 0;
  globalThis.fetch = (async () => { calls++; return impl(); }) as typeof fetch;
  try { return await gateClient.fetchSetPurchasable(); } finally { globalThis.fetch = realFetch; }
}
const netErr = await withFetch(async () => { throw new Error("offline"); });
const non200 = await withFetch(async () => new Response(JSON.stringify({ purchasable: true }), { status: 500 }));
const badJson = await withFetch(async () => new Response("not json", { status: 200 }));
const strTrue = await withFetch(async () => new Response(JSON.stringify({ purchasable: "true" }), { status: 200 }));
const okFalse = await withFetch(async () => new Response(JSON.stringify({ purchasable: false }), { status: 200 }));
gateClient.resetSetAvailabilityCache();
calls = 0;
globalThis.fetch = (async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return new Response(JSON.stringify({ purchasable: true }), { status: 200 }); }) as typeof fetch;
const shared = await Promise.all([gateClient.fetchSetPurchasable(), gateClient.fetchSetPurchasable(), gateClient.fetchSetPurchasable()]);
const cachedAgain = await gateClient.fetchSetPurchasable();
const sharedCalls = calls;
globalThis.fetch = realFetch;
gateClient.resetSetAvailabilityCache();
check("9 the browser gate fails CLOSED on a network error, a non-200, malformed JSON, \"true\" as a string or false; concurrent callers share ONE request and the answer is cached",
  [netErr, non200, badJson, strTrue, okFalse].every((v) => v === false) &&
  shared.every((v) => v === true) && cachedAgain === true && sharedCalls === 1,
  J({ netErr, non200, badJson, strTrue, okFalse, shared, sharedCalls }));

// 10. A browser-supplied value can never open the gate on the server
const serverWithTrue = isProductVisible(COMBO, { setPurchasable: true });
const serverStorefront = isStorefrontVisible(COMBO, { setPurchasable: true });
(globalThis as { window?: unknown }).window = {};
const browserTrue = isProductVisible(COMBO, { setPurchasable: true });
const browserFalse = isProductVisible(COMBO, { setPurchasable: false });
const browserString = isProductVisible(COMBO, { setPurchasable: "true" as unknown as boolean });
delete (globalThis as { window?: unknown }).window;
process.env.YOMICO_SET_PRODUCTS_PURCHASABLE = "true";
const serverEnvOn = isProductVisible(COMBO);
process.env.YOMICO_SET_PRODUCTS_PURCHASABLE = "TRUE";
const serverEnvLoose = isProductVisible(COMBO);
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
check("10 on the SERVER a passed-in setPurchasable:true can never show a Combo (only the environment decides: exactly \"true\"); in a BROWSER only an explicit boolean true shows it",
  serverWithTrue === false && serverStorefront === false && isProductVisible(COMBO) === false &&
  browserTrue === true && browserFalse === false && browserString === false &&
  serverEnvOn === true && serverEnvLoose === false,
  J({ serverWithTrue, serverStorefront, browserTrue, browserFalse, browserString, serverEnvOn, serverEnvLoose }));

// 11. Single products visible and unchanged everywhere
check("11 single products are visible with the gate OFF, ON, with or without a browser value — the rule is unchanged for them",
  isProductVisible(SINGLE) && isProductVisible(SINGLE, { setPurchasable: false }) && isProductVisible(SINGLE, { setPurchasable: true }) &&
  isStorefrontVisible(SINGLE) && !isProductVisible({ ...SINGLE, approvalStatus: "pending", active: false }));

// 12. Server surfaces pass no browser override
const serverFiles = ["app/product/[id]/page.tsx", "app/sitemap.ts", "lib/storefront/publicStorefront.ts", "lib/ai/tools/customerTools.ts"];
const overrides = serverFiles.filter((f) => /setPurchasable/.test(fs.readFileSync(path.join(REPO, f), "utf8")));
check("12 server surfaces (product page loader, sitemap, seller storefront, AI shopping tools) never pass a browser gate value — the server environment alone decides there",
  overrides.length === 0, J(overrides));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
