/*
 * LOCAL-ONLY emulator regression harness — Variant Matrix route
 * (app/api/seller/product-variants).
 *
 * Proves: seller gates and ownership (another seller's product or an unknown
 * id: the same 404, untouched); price/stock edits keep a live product live,
 * keep variant ids and stored extra fields, and set product.stock to the
 * variant total; adding/removing variants on a live product sends it back to
 * review (existing rule) with server-generated ids; the ₹499 / MRP policy,
 * fixed options, duplicate combinations and invented ids are refused; a REAL
 * checkout order placed after the grid was opened makes the old grid's save a
 * 409, so sold stock is never overwritten; concurrent saves apply once; an
 * unchanged save writes nothing; a simple product can gain variants; the
 * mobile catalogue's option shape is never rewritten; rate limit.
 *
 * Run:
 *   npx firebase emulators:exec --only firestore --project demo-yomico-test \
 *     "npx tsx --tsconfig scripts/test/mobile-variant/tsconfig.harness.json scripts/test/variant-matrix/route.mts"
 */
import crypto from "node:crypto";

if (!process.env.FIRESTORE_EMULATOR_HOST) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST is not set. Run under `firebase emulators:exec`.");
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
    type: "service_account", project_id: PROJECT_ID, private_key_id: "test-key-id", private_key: privateKey,
    client_email: `test@${PROJECT_ID}.iam.gserviceaccount.com`, client_id: "000000000000000000000",
    token_uri: "https://oauth2.googleapis.com/token",
  });
}
process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.RAZORPAY_KEY_ID = "rzp_test_LOCALHARNESS";
process.env.RAZORPAY_KEY_SECRET = "test_secret_local_harness";

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input?.url ?? "";
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    let idToken = "";
    try { idToken = JSON.parse(init?.body ?? "{}").idToken ?? ""; } catch {}
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
    return new Response(JSON.stringify({ users: [{ localId: parts[1], email: parts[2] || null, emailVerified: parts[3] === "true" }] }),
      { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(input, init);
}) as typeof fetch;

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { POST: variantsRoute } = await import("../../../app/api/seller/product-variants/route.ts");
const { POST: webPlaceOrder } = await import("../../../app/api/place-order/route.ts");
const { matrixBase } = await import("../../../lib/products/variantMatrix.ts");

const db = getAdminDb();

type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const COLLECTIONS = [
  "products", "vendors", "vendors_public", "counters", "rateLimits", "notifications", "settings", "orders", "sellerOrders",
  "cart", "users", "coupons", "couponRedemptions", "paymentIntents",
];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const A = "seller_vm_a", B = "seller_vm_b", P = "seller_vm_pending", D = "seller_vm_dup", BUYER = "buyer_vm_1";

function req(url: string, body: unknown, uid: string | null) {
  return new Request(url, {
    method: "POST",
    headers: { ...(uid ? { authorization: `Bearer test:${uid}:${uid}@example.com:true` } : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function save(uid: string | null, productId: string, base: unknown, variants: unknown) {
  const res = await variantsRoute(req("http://x/api/seller/product-variants", { productId, base, variants }, uid));
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}
async function getP(id: string) { return (await db.collection("products").doc(id).get()).data() as any; }
async function baseOf(id: string) { return JSON.parse(JSON.stringify(matrixBase(await getP(id)))); }
const rowsOf = (p: any) => (p.variants as any[]).map((v) => ({ id: v.id, attributes: v.attributes, stock: v.stock, price: v.price }));
const adminNotes = async () => (await db.collection("notifications").where("role", "==", "admin").get()).size;

const LIVE = {
  title: "Cotton Tee", description: "A tee", brand: "Lumo", categoryId: "FASHION", subCategoryId: "FASHION_MEN",
  leafCategoryId: "MEN_TSHIRT_ROUND_NECK", mrp: 999, sellingPrice: 799, discount: 20, gstRate: 5, hsn: "6109",
  thumbnail: "https://x/t.jpg", images: ["https://x/t.jpg"], slug: "cotton-tee", returnDays: 7,
  approvalStatus: "approved", approved: true, active: true, featured: false, sales: 0,
};

async function seed() {
  await db.collection("settings").doc("global").set({ freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49 });
  const vendor = (uid: string, status = "Approved") =>
    db.collection("vendors").add({ uid, email: `${uid}@example.com`, businessName: `Shop ${uid}`, status, kycStatus: status, taxProfile: { gstStatus: "UNREGISTERED" } });
  await vendor(A); await vendor(B); await vendor(P, "Pending"); await vendor(D); await vendor(D);
  const shirt = (vendorId: string) => ({
    ...LIVE, vendorId, vendorName: `Shop ${vendorId}`, stock: 7,
    variants: [
      { id: "v1", attributes: { Color: "Black", Size: "M" }, stock: 3, price: 0 },
      { id: "v2", attributes: { Color: "Black", Size: "L" }, stock: 4, price: 899, legacyNote: "kept" },
    ],
  });
  await db.collection("products").doc("shirt").set(shirt(A));
  await db.collection("products").doc("shirt2").set(shirt(A));
  await db.collection("products").doc("shirt3").set(shirt(A));
  await db.collection("products").doc("simple").set({ ...LIVE, vendorId: A, vendorName: `Shop ${A}`, stock: 10, variants: [] });
  await db.collection("products").doc("mobile_shape").set({ ...LIVE, vendorId: A, vendorName: `Shop ${A}`, stock: 5, variants: [{ label: "Size", options: ["S", "M"] }] });
  await db.collection("products").doc("b_shirt").set(shirt(B));
}

try {
  await clearAll();
  await seed();

  // ============ 1. Gates & ownership ============
  const base = await baseOf("shirt");
  const bBefore = JSON.stringify(await getP("b_shirt"));
  const g = [
    await save(null, "shirt", base, rowsOf(await getP("shirt"))),
    await save(P, "shirt", base, rowsOf(await getP("shirt"))),
    await save(D, "shirt", base, rowsOf(await getP("shirt"))),
    await save(A, "b_shirt", await baseOf("b_shirt"), rowsOf(await getP("b_shirt")).map((r) => ({ ...r, stock: 99 }))),
    await save(A, "nope", base, []),
  ];
  record("1 gates: signed out 401; Pending seller 403; two vendor records 403; another seller's product and an unknown id the SAME 404; B's product untouched",
    g.map((x) => x.status).join() === "401,403,403,404,404" && g[3].body.error === g[4].body.error && JSON.stringify(await getP("b_shirt")) === bBefore,
    g.map((x) => x.status).join());

  // ============ 2. Price & stock on a live product ============
  const notes0 = await adminNotes();
  const r2 = await save(A, "shirt", base, [
    { id: "v1", attributes: { Color: "Black", Size: "M" }, stock: 5, price: 0 },
    { id: "v2", attributes: { Color: "Black", Size: "L" }, stock: 4, price: 849 },
  ]);
  const p2 = await getP("shirt");
  record("2 price/stock edit: saved, product stays LIVE (no review), ids kept, extra stored variant field kept, product.stock = variant total 9",
    r2.status === 200 && r2.body.reReview === false && p2.approvalStatus === "approved" && p2.active === true &&
    p2.variants.map((v: any) => v.id).join() === "v1,v2" && p2.variants[1].legacyNote === "kept" && p2.variants[1].price === 849 &&
    p2.variants[0].stock === 5 && p2.stock === 9 && (await adminNotes()) === notes0,
    JSON.stringify({ status: r2.status, body: r2.body, stock: p2.stock }));

  // ============ 3. Unchanged ============
  const stamp = p2.updatedAt?.toMillis?.();
  const r3 = await save(A, "shirt", await baseOf("shirt"), rowsOf(p2));
  record("3 saving an unchanged grid writes nothing", r3.status === 200 && r3.body.unchanged === true && (await getP("shirt")).updatedAt?.toMillis?.() === stamp);

  // ============ 4. Rules refused ============
  const b4 = await baseOf("shirt");
  const before4 = JSON.stringify(await getP("shirt"));
  const floor = await save(A, "shirt", b4, [{ ...rowsOf(p2)[0], price: 498 }, rowsOf(p2)[1]]);
  const overMrp = await save(A, "shirt", b4, [{ ...rowsOf(p2)[0], price: 1200 }, rowsOf(p2)[1]]);
  const renamed = await save(A, "shirt", b4, [{ ...rowsOf(p2)[0], attributes: { Color: "Red", Size: "M" } }, rowsOf(p2)[1]]);
  const dupCombo = await save(A, "shirt", b4, [...rowsOf(p2), { attributes: { Color: "black", Size: "m" }, stock: 1, price: 0 }]);
  const invented = await save(A, "shirt", b4, [...rowsOf(p2), { id: "my-own-id", attributes: { Color: "Red", Size: "S" }, stock: 1, price: 0 }]);
  record("4 refused (400), nothing written: priced variant ₹498 (₹499 floor) and above MRP (shared pricing policy); changed options of an existing variant; duplicate combination; a client-invented id",
    [floor, overMrp, renamed, dupCombo, invented].every((r) => r.status === 400) && JSON.stringify(await getP("shirt")) === before4 &&
    /at least ₹499/.test(floor.body.error) && /more than the MRP/.test(overMrp.body.error) &&
    /options can't be changed/.test(JSON.stringify(renamed.body.rowErrors)) && /listed more than once/.test(JSON.stringify(dupCombo.body.rowErrors)) &&
    /no longer exists/.test(JSON.stringify(invented.body.rowErrors)),
    [floor, overMrp, renamed, dupCombo, invented].map((r) => `${r.status}:${r.body.error}`).join(" | "));

  // ============ 5. A real order after the grid was opened ============
  const opened = await baseOf("shirt"); // grid opened: v1 stock 5
  const order = await webPlaceOrder(req("http://x/api/place-order", {
    customerName: "Buyer", phone: "9898989898", address: "1 Test Road", paymentMethod: "PAY_ON_DELIVERY_UPI",
    idempotencyKey: `vmkey${Date.now()}`, items: [{ id: "shirt", qty: 2, variantId: "v1" }],
  }, BUYER));
  const afterOrder = await getP("shirt");
  const staleSave = await save(A, "shirt", opened, [{ id: "v1", attributes: { Color: "Black", Size: "M" }, stock: 5, price: 0 }, { ...rowsOf(afterOrder)[1], price: 899 }]);
  const afterStale = await getP("shirt");
  record("5 a checkout order decrements variant v1 (5 -> 3); the grid opened BEFORE it is refused (409) — the sold stock is not overwritten back to 5",
    order.status === 200 && afterOrder.variants[0].stock === 3 && afterOrder.stock === 7 &&
    staleSave.status === 409 && afterStale.variants[0].stock === 3 && afterStale.variants[1].price === 849,
    JSON.stringify({ order: order.status, v1: afterOrder.variants?.[0]?.stock, total: afterOrder.stock, stale: staleSave.status }));

  // ============ 6. Add & remove on a live product ============
  const notes6 = await adminNotes();
  const r6 = await save(A, "shirt", await baseOf("shirt"), [
    rowsOf(afterStale)[0],
    { attributes: { Color: "White", Size: "M" }, stock: 6, price: 0 },
    { attributes: { Color: "White", Size: "L" }, stock: 2, price: 899 },
  ]); // v2 (Black / L) removed
  const p6 = await getP("shirt");
  const ids = p6.variants.map((v: any) => v.id);
  record("6 adding 2 variants and removing 1 on a live product: saved with server-generated ids, product.stock = 11, and sent back to review with an admin notification (existing rule)",
    r6.status === 200 && r6.body.reReview === true && ids.length === 3 && ids[0] === "v1" &&
    ids.slice(1).every((id: string) => /^[0-9a-f-]{36}$/.test(id)) && !ids.includes("v2") && p6.stock === 11 &&
    p6.approvalStatus === "pending" && p6.active === false && (p6.reReviewFields || []).includes("variants") && (await adminNotes()) === notes6 + 1 &&
    (r6.body.changes || []).map((c: any) => c.kind).sort().join() === "added,added,removed",
    JSON.stringify({ status: r6.status, ids, stock: p6.stock, st: p6.approvalStatus }));

  // ============ 7. Concurrent saves ============
  const b7 = await baseOf("shirt2");
  const rows7 = rowsOf(await getP("shirt2")).map((r) => (r.id === "v1" ? { ...r, stock: 30 } : r));
  const race = await Promise.all([1, 2, 3].map(() => save(A, "shirt2", b7, rows7)));
  const statuses = race.map((r) => r.status).sort().join();
  const p7 = await getP("shirt2");
  record("7 three concurrent saves of the same grid -> applied once (one 200, the others 409 stale), stock 34",
    statuses === "200,409,409" && p7.variants[0].stock === 30 && p7.stock === 34, statuses);

  // ============ 8. A simple product gains variants ============
  const r8 = await save(A, "simple", await baseOf("simple"), [
    { attributes: { Color: "Blue", Size: "S" }, stock: 4, price: 0 },
    { attributes: { Color: "Blue", Size: "M" }, stock: 6, price: 0 },
  ]);
  const p8 = await getP("simple");
  record("8 a product without variants can gain variants: stock now lives on the variants and product.stock is their total (10); sent for review",
    r8.status === 200 && p8.variants.length === 2 && p8.stock === 10 && p8.variants.every((v: any) => typeof v.id === "string" && v.id) &&
    p8.approvalStatus === "pending", JSON.stringify({ status: r8.status, body: r8.body }));

  // ============ 9. Never rewrite another variant format ============
  const mBefore = JSON.stringify(await getP("mobile_shape"));
  const r9 = await save(A, "mobile_shape", await baseOf("mobile_shape"), [{ attributes: { Size: "S" }, stock: 1, price: 0 }]);
  record("9 the mobile catalogue's {label, options} variants are refused (400) and left exactly as stored",
    r9.status === 400 && JSON.stringify(await getP("mobile_shape")) === mBefore, `${r9.status} ${r9.body.error}`);

  // ============ 10. Rate limit ============
  await db.collection("rateLimits").doc(`product-variants_${A}`).set({ windowStart: Date.now(), count: 60 });
  const limited = await save(A, "shirt3", await baseOf("shirt3"), rowsOf(await getP("shirt3")));
  record("10 rate limit: 60 saves per seller per 10 minutes -> 429", limited.status === 429, String(limited.status));
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
