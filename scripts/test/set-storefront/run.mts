/*
 * LOCAL-ONLY emulator regression harness — Set Products P4 (customer-facing).
 * ---------------------------------------------------------------------------
 *   app/api/storefront/set-availability (new), lib/storefront/publicStorefront,
 *   the order paths, app/api/confirm-order and lib/orderStatusEmail (through
 *   the real send path with a fake transport).
 *
 * Proves: the public gate endpoint returns exactly { purchasable } from the
 * server gate (no-store, no other data, independent of the creation switch);
 * with the gate OFF an approved set is hidden server-side and refused on
 * order; order emails and the customer order view are built from the order
 * line's IMMUTABLE snapshot — editing the product after ordering changes
 * neither — on web and mobile orders; seller-supplied text containing HTML is
 * escaped in emails; single-product orders and emails are unchanged.
 *
 * Firestore EMULATOR only; `razorpay` aliased to the local fake; email
 * transport faked. Switches are set only inside this process and end OFF.
 *
 * Run:  npm test -- set-storefront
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
process.env.RAZORPAY_KEY_ID = "rzp_test_LOCALHARNESS";
process.env.RAZORPAY_KEY_SECRET = "test_secret_local_harness";
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input?.url ?? "";
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    let idToken = "";
    try { idToken = JSON.parse(init?.body ?? "{}").idToken ?? ""; } catch {}
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) {
      return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
    }
    return new Response(
      JSON.stringify({ users: [{ localId: parts[1], email: parts[2] || null, emailVerified: parts[3] === "true" }] }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  return realFetch(input, init);
}) as typeof fetch;

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { ADMIN_EMAIL } = await import("../../../lib/adminConfig.ts");
const { GET: setAvailability } = await import("../../../app/api/storefront/set-availability/route.ts");
const { POST: webPlaceOrder } = await import("../../../app/api/place-order/route.ts");
const { POST: mobilePlaceOrder } = await import("../../../app/api/mobile/place-order/route.ts");
const { POST: confirmOrder } = await import("../../../app/api/confirm-order/route.ts");
const M = await import("../../../lib/orderStatusEmail.ts");
const { toStorefrontProduct } = await import("../../../lib/storefront/publicStorefront.ts");
const { isProductVisible } = await import("../../../lib/products/visibility.ts");
const { setPresentationOf, setContentsSummary } = await import("../../../lib/storefront/setPresentation.ts");
const { SET_PURCHASE_GATE_ENV } = await import("../../../lib/products/setPurchaseGate.ts");
const { SET_PRODUCTS_FLAG_ENV } = await import("../../../lib/products/setProductsFlag.ts");

const db = getAdminDb();

type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const COLLECTIONS = ["products", "orders", "sellerOrders", "cart", "paymentIntents", "counters", "rateLimits", "settings",
  "notifications", "users", "vendors", "vendors_public", "audit_logs", "adminLogs", "orderEmails", "deliveryJobs", "couponRedemptions",
  "productTaxPrivate", "orderTaxPrivate"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

type Sent = { to: string; subject: string; html: string; text: string; key: string };
let sent: Sent[] = [];
M.setOrderEmailTransportForTests(async (message, key) => {
  sent.push({ to: message.to, subject: message.subject, html: message.html, text: message.text, key });
  return { ok: true, id: `fake_${sent.length}` };
});
const mailFor = (orderId: string, event: string) => sent.find((s) => s.key === `order-email/${orderId}/${event}`);

const ADMIN_UID = "admin_p4";
const VENDOR = "vendor_p4";
const LIVE = { active: true, approved: true, approvalStatus: "approved", archived: false, vendorId: VENDOR, vendorName: "P4 Traders", sales: 0 };
const CONTENTS = [{ name: "Kurti", qty: 1, description: "Cotton" }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }];
const EVIL = [{ name: "<img src=x onerror=alert(1)>", qty: 1 }, { name: "Pant & \"Co\"", qty: 1 }];

function req(url: string, body: unknown, uid: string, email = `${uid}@example.com`) {
  return new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer test:${uid}:${email}:true`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}
async function json(res: Response): Promise<any> { return res.json().catch(() => ({})); }
const BODY = { customerName: "Asha Buyer", phone: "9898989898", address: "1 Test Road" };
let n = 0;
const key = () => `p4key${++n}x${Date.now()}`;
async function webCod(uid: string, items: unknown[]) {
  const k = key();
  const res = await webPlaceOrder(req("http://x/api/place-order", { ...BODY, paymentMethod: "PAY_ON_DELIVERY_UPI", idempotencyKey: k, items }, uid));
  return { status: res.status, body: await json(res), orderId: `${uid}_${k}` };
}
async function mobileCod(uid: string, productId: string) {
  for (const d of (await db.collection("cart").where("userId", "==", uid).get()).docs) await d.ref.delete();
  await db.collection("cart").add({ userId: uid, savedForLater: false, productId, quantity: 1, name: "x", price: 1 });
  const k = key();
  const res = await mobilePlaceOrder(req("http://x/api/mobile/place-order", { ...BODY, deliverySlot: "", idempotencyKey: k }, uid));
  return { status: res.status, body: await json(res), orderId: `${uid}_${k}` };
}
async function confirm(orderId: string) {
  const res = await confirmOrder(req("http://x/api/confirm-order", { orderId }, ADMIN_UID, ADMIN_EMAIL));
  return res.status;
}
async function gateAnswer() {
  const res = await setAvailability();
  return { status: res.status, cache: res.headers.get("cache-control"), body: await json(res) };
}
async function order(id: string) { return (await db.collection("orders").doc(id).get()).data() as any; }
// Give async post-order email sends time to settle.
const settle = () => new Promise((r) => setTimeout(r, 300));

try {
  await clearAll();
  await db.collection("settings").doc("global").set({
    commissionEnabled: false, commissionRate: 0, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  await db.collection("vendors").add({ uid: VENDOR, status: "Approved", kycStatus: "Approved", businessName: "P4 Traders", taxProfile: { gstStatus: "UNREGISTERED" } });
  await db.collection("products").doc("p_set").set({ ...LIVE, title: "Kurti Set", name: "Kurti Set", sellingPrice: 1299, mrp: 1999, stock: 20, listingType: "set", setContents: CONTENTS });
  await db.collection("products").doc("p_evil").set({ ...LIVE, title: "Gift Set", name: "Gift Set", sellingPrice: 999, mrp: 1499, stock: 20, listingType: "set", setContents: EVIL });
  await db.collection("products").doc("p_single").set({ ...LIVE, title: "Brass Lamp", name: "Brass Lamp", sellingPrice: 1000, mrp: 1500, stock: 20 });

  // ============ 1. Public gate endpoint ============
  const g0 = await gateAnswer();
  process.env[SET_PRODUCTS_FLAG_ENV] = "true";       // the CREATION switch must not leak in
  const g1 = await gateAnswer();
  delete process.env[SET_PRODUCTS_FLAG_ENV];
  process.env[SET_PURCHASE_GATE_ENV] = "TRUE";
  const g2 = await gateAnswer();
  process.env[SET_PURCHASE_GATE_ENV] = "true";
  const g3 = await gateAnswer();
  delete process.env[SET_PURCHASE_GATE_ENV];
  record("1  GET /api/storefront/set-availability: public, no-store, returns EXACTLY { purchasable } from the server gate — false by default, false for the creation switch or a non-exact value, true only for exactly \"true\"",
    g0.status === 200 && g0.cache === "no-store" && JSON.stringify(g0.body) === '{"purchasable":false}' &&
    JSON.stringify(g1.body) === '{"purchasable":false}' && JSON.stringify(g2.body) === '{"purchasable":false}' &&
    JSON.stringify(g3.body) === '{"purchasable":true}',
    `${JSON.stringify(g0)} ${JSON.stringify(g1.body)} ${JSON.stringify(g2.body)} ${JSON.stringify(g3.body)}`);

  // ============ 2. Gate OFF: hidden server-side and not orderable ============
  const setDoc = (await db.collection("products").doc("p_set").get()).data()!;
  const hiddenServer = !isProductVisible(setDoc) && toStorefrontProduct("p_set", setDoc) === null &&
    !isProductVisible(setDoc, { setPurchasable: true });
  const offOrder = await webCod("buyer_p4_off", [{ id: "p_set", qty: 1 }]);
  const offMob = await mobileCod("buyer_p4_off_m", "p_set");
  record("2  gate OFF: the approved set is hidden on the server (even if a caller passes setPurchasable: true) and refused 409 on web and mobile COD; no order and no email",
    hiddenServer && offOrder.status === 409 && offMob.status === 409 &&
    (await db.collection("orders").get()).empty && sent.length === 0,
    `hidden=${hiddenServer} web=${offOrder.status} mob=${offMob.status} mails=${sent.length}`);

  // ============ 3. Snapshot-based emails and order view (gate ON in-process) ============
  process.env[SET_PURCHASE_GATE_ENV] = "true";
  const w = await webCod("buyer_p4_web", [{ id: "p_set", qty: 2 }, { id: "p_single", qty: 1 }]);
  const m = await mobileCod("buyer_p4_mob", "p_set");
  await settle();
  const placedWeb = mailFor(w.orderId, "placed");
  const placedMob = mailFor(m.orderId, "placed");
  // The seller (or an admin) edits the product AFTER the orders.
  await db.collection("products").doc("p_set").update({ setContents: [{ name: "EDITED ITEM", qty: 5 }] });
  // confirm-order resolves a Combo's GST rate strictly (never a 0% default):
  // give the Combo a valid private tax record, as create-product writes one.
  {
    const now = { seconds: 1_700_000_000, nanoseconds: 0 };
    await db.collection("productTaxPrivate").doc("p_set").set({
      vendorId: VENDOR, combo: { hsn: "6204", gstRate: 5 }, items: {},
      comboTaxReview: { status: "UNVERIFIED", updatedAt: now }, updatedAt: now,
    });
  }
  const cw = await confirm(w.orderId);
  const cm = await confirm(m.orderId);
  await settle();
  const confirmedWeb = mailFor(w.orderId, "confirmed");
  const confirmedMob = mailFor(m.orderId, "confirmed");
  const ow = await order(w.orderId);
  const om = await order(m.orderId);
  const expected = "Combo · 3 pieces — each Combo contains: Kurti × 1, Pant × 1, Dupatta × 1";
  const viewWeb = setPresentationOf(ow.items[0]);
  const viewMob = setPresentationOf(om.items[0]);
  record("3  order emails (placed + confirmed) and the customer order view use the order line's SNAPSHOT: after the product's contents are edited, web and mobile orders still show the original contents everywhere",
    w.status === 200 && m.status === 200 && cw === 200 && cm === 200 &&
    !!placedWeb && placedWeb.html.includes(expected) && placedWeb.text.includes(expected) &&
    !!confirmedWeb && confirmedWeb.html.includes(expected) && !confirmedWeb.html.includes("EDITED") &&
    !!placedMob && placedMob.html.includes(expected) && !!confirmedMob && confirmedMob.html.includes(expected) && !confirmedMob.html.includes("EDITED") &&
    setContentsSummary(viewWeb) === "Kurti × 1, Pant × 1, Dupatta × 1" && setContentsSummary(viewMob) === "Kurti × 1, Pant × 1, Dupatta × 1",
    `web=${w.status}/${cw} mob=${m.status}/${cm} mails=${sent.length}`);

  // ============ 4. Single-product lines unchanged in the same email ============
  record("4  in the same email the single-product line is rendered exactly as before (no set text attached)",
    !!placedWeb && placedWeb.html.includes("<li>Brass Lamp × 1</li>") && placedWeb.text.split("\n").includes("- Brass Lamp x 1"),
    placedWeb?.text.split("\n").filter((l) => l.startsWith("- ")).join(" | "));

  // ============ 5. Seller-supplied HTML is escaped end to end ============
  const e = await webCod("buyer_p4_evil", [{ id: "p_evil", qty: 1 }]);
  await settle();
  const evilMail = mailFor(e.orderId, "placed");
  record("5  set contents containing HTML (allowed text, e.g. \"<img … onerror=…>\") are escaped in the email — no raw tag reaches the HTML; quotes and & are encoded",
    e.status === 200 && !!evilMail && !evilMail.html.includes("<img") && evilMail.html.includes("&lt;img src=x onerror=alert(1)&gt; × 1") &&
    evilMail.html.includes("Pant &amp; &quot;Co&quot; × 1"),
    `${e.status} ${evilMail ? "mail" : "no mail"}`);

  delete process.env[SET_PURCHASE_GATE_ENV];

  // ============ 6. Both switches end OFF ============
  record("6  both switches are OFF at the end of the suite",
    process.env[SET_PURCHASE_GATE_ENV] === undefined && process.env[SET_PRODUCTS_FLAG_ENV] === undefined &&
    JSON.stringify((await gateAnswer()).body) === '{"purchasable":false}');
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

M.setOrderEmailTransportForTests(null);
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
