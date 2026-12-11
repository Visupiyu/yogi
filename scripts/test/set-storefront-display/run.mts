/*
 * LOCAL-ONLY emulator harness — Combo products, Stage 3 CUSTOMER STOREFRONT
 * DISPLAY (stored listingType "set"; customers see "Combo").
 * ---------------------------------------------------------------------------
 * Proves, with an approved, valid Combo and an approved single product in the
 * Firestore EMULATOR:
 *   - GET /api/storefront/set-availability returns exactly { purchasable }
 *     (no-store, no other keys, independent of the creation switch, only
 *     exactly "true" opens it, and it ignores anything the caller sends);
 *   - with the purchase gate OFF the Combo is hidden by the catalogue scan
 *     (the browser's client SDK, here pointed at the emulator), the sitemap,
 *     the public seller storefront mapping and the AI shopping tools, while
 *     the single product is shown and unchanged everywhere;
 *   - with the gate ON (in this process only) the Combo appears in the same
 *     server surfaces with its Combo badge and contents, and the AI tools
 *     describe it read-only, while single-product output gains no key.
 *
 * Firestore EMULATOR only (demo-* project). No real credentials; nothing is
 * sent anywhere else. Both switches start and end OFF.
 *
 * Run:  npm test -- set-storefront-display
 */
import crypto from "node:crypto";

const hostPort = process.env.FIRESTORE_EMULATOR_HOST;
if (!hostPort || !/^(127\.0\.0\.1|localhost):\d+$/.test(hostPort)) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST is not a local emulator. Run under `firebase emulators:exec`.");
  process.exit(2);
}

const PROJECT_ID = "demo-yomico-test";
{
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  process.env.FIREBASE_SERVICE_ACCOUNT_KEY = JSON.stringify({
    type: "service_account",
    project_id: PROJECT_ID,
    private_key_id: "test-key-id",
    private_key: privateKey,
    client_email: `test@${PROJECT_ID}.iam.gserviceaccount.com`,
    client_id: "000000000000000000000",
    token_uri: "https://oauth2.googleapis.com/token",
  });
}
process.env.GCLOUD_PROJECT = PROJECT_ID;
// The browser client SDK (lib/firebase.ts, used by the catalogue scan) in its
// emulator-only mode: it refuses to start unless the project is demo-*.
process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS = "true";
process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = PROJECT_ID;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
const GATE = "YOMICO_SET_PRODUCTS_PURCHASABLE";

// No outbound network: anything that is not the local emulator is refused.
const realFetch = globalThis.fetch;
const outbound: string[] = [];
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)) return realFetch(input, init);
  outbound.push(url);
  return new Response(JSON.stringify({ error: "blocked by test" }), { status: 599 });
}) as typeof fetch;

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { GET: availability } = await import("../../../app/api/storefront/set-availability/route.ts");
const { default: sitemap } = await import("../../../app/sitemap.ts");
const { toStorefrontProduct } = await import("../../../lib/storefront/publicStorefront.ts");
const { customerTools } = await import("../../../lib/ai/tools/customerTools.ts");
const { getVisibleCatalog } = await import("../../../lib/storefront/catalogScan.ts");

const db = getAdminDb();
type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = JSON.stringify;
const tool = (name: string) => {
  const t = customerTools.find((x: { name: string }) => x.name === name);
  if (!t) throw new Error(`tool ${name} missing`);
  return t;
};

const LIVE = { approvalStatus: "approved", approved: true, active: true, featured: false };
const BASE = {
  vendorId: "seller_s3", vendorName: "Asha Traders", description: "Cotton set", brand: "Lumo", categoryId: "FASHION",
  mrp: 999, stock: 4, gstRate: 5, thumbnail: "https://x/t.jpg", images: ["https://x/t.jpg"], sales: 0, rating: 0,
  reviewCount: 0, views: 0, wishlistCount: 0, specifications: {}, returnDays: 7, createdAt: new Date("2026-11-01T00:00:00Z"),
};
const COMBO_ID = "combo_kpd";
const SINGLE_ID = "single_lamp";
const COMBO = {
  ...BASE, ...LIVE, title: "Kurti Pant Dupatta Combo", sellingPrice: 599, listingType: "set",
  setContents: [{ name: "Kurti", qty: 1, description: "Cotton" }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }],
};
const SINGLE = { ...BASE, ...LIVE, title: "Kurti Lamp Single", sellingPrice: 799 };

async function readEndpoint(init?: RequestInit) {
  // The route takes no request; a caller-supplied body or query is ignored.
  const res = await (availability as (r?: Request) => Promise<Response>)(new Request("http://x/api/storefront/set-availability?purchasable=true", init));
  return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() };
}
const sitemapHas = async (id: string) => (await sitemap()).some((e: { url: string }) => e.url.includes(`/product/${id}`));

try {
  for (const name of ["products", "vendors", "vendors_public", "settings"]) await db.recursiveDelete(db.collection(name));
  await db.collection("products").doc(COMBO_ID).set(COMBO);
  await db.collection("products").doc(SINGLE_ID).set(SINGLE);

  // ============ 1. Public availability endpoint ============
  const e0 = await readEndpoint();
  process.env.YOMICO_SET_PRODUCTS_ENABLED = "true"; // creation switch must not leak into this answer
  const eCreation = await readEndpoint();
  delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
  process.env[GATE] = "TRUE";
  const eLoose = await readEndpoint();
  process.env[GATE] = "true";
  const eOn = await readEndpoint();
  delete process.env[GATE];
  const eForged = await readEndpoint({ headers: { "x-set-purchasable": "true" } });
  record("1  GET /api/storefront/set-availability returns exactly { purchasable } with no-store — false by default, false for the creation switch, a non-exact value or a forged query/header; true only when the server gate is exactly \"true\"",
    [e0, eCreation, eLoose, eForged].every((r) => r.status === 200 && J(r.body) === '{"purchasable":false}' && /no-store/.test(r.cache || "")) &&
    eOn.status === 200 && J(eOn.body) === '{"purchasable":true}',
    J({ e0: e0.body, eCreation: eCreation.body, eLoose: eLoose.body, eOn: eOn.body, eForged: eForged.body }));

  // ============ 2. Gate OFF: Combo hidden on every server / catalogue surface ============
  const scanOff = await getVisibleCatalog();
  const scanOffBrowserTrue = await getVisibleCatalog({ setPurchasable: true }); // server-side process: cannot open
  const sfCombo = toStorefrontProduct(COMBO_ID, COMBO as Record<string, unknown>);
  const sfSingle = toStorefrontProduct(SINGLE_ID, SINGLE as Record<string, unknown>);
  const search = await tool("searchProducts").execute({ query: "kurti" }, {} as never) as { results?: { id: string }[] };
  const details = await tool("getProduct").execute({ productId: COMBO_ID }, {} as never) as Record<string, unknown>;
  const singleDetails = await tool("getProduct").execute({ productId: SINGLE_ID }, {} as never) as Record<string, unknown>;
  const idsOff = scanOff.products.map((x) => x.id);
  record("2  gate OFF: the Combo is hidden by the catalogue scan (even when a caller passes setPurchasable:true outside a browser), the sitemap, the seller storefront mapping and the AI shopping tools; the single product is shown everywhere",
    !idsOff.includes(COMBO_ID) && idsOff.includes(SINGLE_ID) &&
    !scanOffBrowserTrue.products.some((x) => x.id === COMBO_ID) &&
    !(await sitemapHas(COMBO_ID)) && (await sitemapHas(SINGLE_ID)) &&
    sfCombo === null && sfSingle !== null &&
    !(search.results || []).some((r) => r.id === COMBO_ID) && (search.results || []).some((r) => r.id === SINGLE_ID) &&
    details.error === "Product not found" && singleDetails.id === SINGLE_ID,
    J({ scan: idsOff, search: (search.results || []).map((r) => r.id), details: details.error }));

  // ============ 3. Single products unchanged (no Combo keys) ============
  const singleKeys = Object.keys(sfSingle || {}).sort();
  record("3  single products gain no Combo key on any surface: seller storefront card, AI search result and AI product details are exactly as before",
    sfSingle !== null && !("setLabel" in sfSingle) &&
    J(singleKeys) === J(["brand", "categoryId", "categoryName", "createdAtMs", "id", "image", "inStock", "mrp", "name", "price", "rating", "reviewCount", "stock"]) &&
    !Object.keys(singleDetails).some((k) => /combo/i.test(k)) &&
    !Object.keys((search.results || []).find((r) => r.id === SINGLE_ID) || {}).some((k) => /combo/i.test(k)),
    J(singleKeys));

  // ============ 4. Gate ON (this process only): Combo shown with badge and contents ============
  process.env[GATE] = "true";
  const sfComboOn = toStorefrontProduct(COMBO_ID, COMBO as Record<string, unknown>);
  const searchOn = await tool("searchProducts").execute({ query: "kurti" }, {} as never) as { results?: Record<string, unknown>[] };
  const detailsOn = await tool("getProduct").execute({ productId: COMBO_ID }, {} as never) as Record<string, unknown>;
  const comboHit = (searchOn.results || []).find((r) => r.id === COMBO_ID) || {};
  const inSitemapOn = await sitemapHas(COMBO_ID);
  delete process.env[GATE];
  record("4  gate ON (isolated): the Combo appears in the sitemap, the seller storefront (badge \"Combo · 3 pieces\", complete price ₹599) and the AI tools, which describe it read-only with its contents and the complete price — and say its items can't be bought separately",
    inSitemapOn && sfComboOn !== null && sfComboOn.setLabel === "Combo · 3 pieces" && sfComboOn.price === 599 &&
    comboHit.isCombo === true && comboHit.comboLabel === "Combo · 3 pieces" && comboHit.price === 599 &&
    comboHit.comboContents === "Kurti × 1, Pant × 1, Dupatta × 1" &&
    detailsOn.isCombo === true && detailsOn.price === 599 && /can't be bought separately/.test(String(detailsOn.comboNote)),
    J({ sf: sfComboOn?.setLabel, hit: comboHit.comboLabel, contents: comboHit.comboContents }));

  // ============ 5. The AI tools offer no way to buy, edit or select items ============
  const toolNames = customerTools.map((t: { name: string }) => t.name);
  const READ_ONLY = ["searchProducts", "getProduct", "getProductRecommendations", "getCustomerOrders", "getOrderStatus"];
  record("5  the AI shopping tools are read-only for Combos: the customer tool set is exactly the known read-only tools — none buys, edits or selects a Combo's items",
    toolNames.length === READ_ONLY.length && toolNames.every((n: string) => READ_ONLY.includes(n)),
    J(toolNames));

  // ============ 6. Switches OFF, nothing sent outside the emulator ============
  record("6  both switches are OFF at the end; no request left the machine (only the local emulator was contacted)",
    process.env[GATE] === undefined && process.env.YOMICO_SET_PRODUCTS_ENABLED === undefined && outbound.length === 0,
    J(outbound));
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

delete process.env[GATE];
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
