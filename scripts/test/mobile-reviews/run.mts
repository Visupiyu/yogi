/*
 * app/api/mobile/reviews (Customer App reviews) + the Customer App's question
 * path (app/api/products/[id]/questions). LOCAL EMULATORS ONLY (Firestore +
 * Storage), demo project, fake token verification — no real service is called.
 *
 * Checks: public review documents carry no customerEmail / userEmail / userId /
 * orderId / vendorId and keep customerName, rating and text; one review per
 * customer + order + product via the admin-only reviewsPrivate guard (also for
 * reviews migrated by the cleanup tool); order ownership / delivery / product
 * checks; photos moved to a uid-free path; question writes carry no ids.
 */
import crypto from "node:crypto";

if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
  console.error("REFUSING TO RUN: the Firestore and Storage emulators must be running. Run under `firebase emulators:exec`.");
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
delete process.env.CUSTOMER_APP_MIN_VERSION;
delete process.env.CUSTOMER_APP_UPDATE_URL;
delete process.env.GEMINI_API_KEY;
delete process.env.RESEND_API_KEY;

const AUTH_CREATED_MS = Date.now();
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input?.url ?? "";
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    let idToken = "";
    try { idToken = JSON.parse(init?.body ?? "{}").idToken ?? ""; } catch {}
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
    return new Response(JSON.stringify({ users: [{ localId: parts[1], email: parts[2] || null, emailVerified: parts[3] === "true", createdAt: String(AUTH_CREATED_MS) }] }),
      { status: 200, headers: { "content-type": "application/json" } });
  }
  if (url.includes("generativelanguage") || url.includes("api.resend.com")) throw new Error("TEST HARNESS: external call attempted");
  return realFetch(input, init);
}) as typeof fetch;

const { FieldValue } = await import("firebase-admin/firestore");
const { getAdminDb, getAdminBucket } = await import("../../../lib/firebaseAdmin.ts");
const { GET: reviewStatus, POST: postReview } = await import("../../../app/api/mobile/reviews/route.ts");
const { POST: askQuestion } = await import("../../../app/api/products/[id]/questions/route.ts");
const { reviewKey, REVIEWS_PRIVATE } = await import("../../../lib/reviews/reviewKey.ts");
const { REVIEW_PUBLIC_FIELDS } = await import("../../../lib/publicData/publicFieldPolicy.ts");
const Tool = await import("../../ops/clean-public-collection-private-fields.ts");

const db = getAdminDb();
const bucket = getAdminBucket();

let pass = 0;
let fail = 0;
function record(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  ok ? pass++ : fail++;
}

const COLLECTIONS = ["users", "orders", "products", "reviews", REVIEWS_PRIVATE, "productQuestions", "productQuestionsPrivate", "rateLimits", "audit_logs"];
async function clearAll() { for (const c of COLLECTIONS) await db.recursiveDelete(db.collection(c)); }

const tok = (uid: string) => `Bearer test:${uid}:${uid}.private@example.com:true`;
async function call(handler: (req: Request, ctx?: any) => Promise<Response>, opts: { uid?: string; body?: unknown; url?: string; params?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.uid) headers.authorization = tok(opts.uid);
  const method = opts.body === undefined ? "GET" : "POST";
  const req = new Request(opts.url || "http://x/api/mobile/reviews", { method, headers, ...(method === "POST" ? { body: JSON.stringify(opts.body) } : {}) });
  const res = opts.params ? await handler(req, { params: Promise.resolve(opts.params) }) : await handler(req);
  const text = await res.text();
  let body: any = {};
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body, text };
}

const A = "cust_a", B = "cust_b", SELLER = "seller_s";
const PRIVATE = ["customerEmail", "userEmail", "userId", "orderId", "vendorId"];

await clearAll();
await db.collection("users").doc(A).set({ name: "Asha Customer", status: "Active" });
await db.collection("users").doc(B).set({ name: "Bala Customer", status: "Active" });
await db.collection("products").doc("p1").set({ title: "Bottle", vendorId: SELLER, vendorName: "Shop S", approved: true, active: true });
await db.collection("products").doc("p2").set({ title: "Pen", vendorId: SELLER, vendorName: "Shop S", approved: true, active: true });
await db.collection("orders").doc("oA").set({ userId: A, customerName: "Asha C", status: "Delivered", items: [{ id: "cart1", productId: "p1", name: "Bottle" }, { id: "p2", name: "Pen" }] });
await db.collection("orders").doc("oA2").set({ userId: A, customerName: "Asha C", status: "Shipped", items: [{ productId: "p1", name: "Bottle" }] });
await db.collection("orders").doc("oB").set({ userId: B, customerName: "Bala C", status: "Delivered", items: [{ productId: "p1", name: "Bottle" }] });

// ---------- creation: public document carries no identifiers ----------
{
  const r = await call(postReview, { uid: A, body: { orderId: "oA", productId: "p1", rating: 4, review: "Keeps water cold." } });
  const pub = r.body.id ? (await db.collection("reviews").doc(r.body.id).get()).data() as any : null;
  const priv = (await db.collection(REVIEWS_PRIVATE).doc(reviewKey(A, "oA", "p1")).get()).data() as any;
  record("M1 review created: public doc has ONLY allow-listed fields (no e-mail, uid, order id, seller uid); name, rating, text kept",
    r.status === 200 && !!pub && Object.keys(pub).every((k) => (REVIEW_PUBLIC_FIELDS as readonly string[]).includes(k)) &&
      PRIVATE.every((k) => !(k in pub)) && pub.customerName === "Asha C" && pub.rating === 4 && pub.review === "Keeps water cold." &&
      pub.productName === "Bottle" && pub.vendorName === "Shop S" && !JSON.stringify(pub).includes(A) && !JSON.stringify(pub).includes("example.com"),
    pub ? Object.keys(pub).sort().join(",") : `status=${r.status} ${r.text}`);
  record("M2 the identifiers are kept in the admin-only reviewsPrivate guard",
    priv?.userId === A && priv?.orderId === "oA" && priv?.productId === "p1" && priv?.vendorId === SELLER && priv?.reviewId === r.body.id);

  const again = await call(postReview, { uid: A, body: { orderId: "oA", productId: "p1", rating: 1, review: "dup" } });
  const count = (await db.collection("reviews").where("productId", "==", "p1").get()).size;
  record("M3 duplicate review for the same order + product refused (409, alreadyReviewed), nothing written", again.status === 409 && again.body.alreadyReviewed === true && count === 1, `${again.status} count=${count}`);

  // Concurrent double-submit: exactly one wins.
  const [c1, c2] = await Promise.all([
    call(postReview, { uid: A, body: { orderId: "oA", productId: "p2", rating: 5, review: "a" } }),
    call(postReview, { uid: A, body: { orderId: "oA", productId: "p2", rating: 5, review: "b" } }),
  ]);
  const p2count = (await db.collection("reviews").where("productId", "==", "p2").get()).size;
  record("M4 two simultaneous submissions for one order + product create exactly one review",
    [c1.status, c2.status].sort().join(",") === "200,409" && p2count === 1, `${c1.status}/${c2.status} count=${p2count}`);

  const st = await call(reviewStatus, { uid: A, url: "http://x/api/mobile/reviews?orderId=oA" });
  const stB = await call(reviewStatus, { uid: B, url: "http://x/api/mobile/reviews?orderId=oA" });
  record("M5 status: the owner sees which products of the order are reviewed; another customer gets 404 for that order",
    st.status === 200 && JSON.stringify([...st.body.reviewedProductIds].sort()) === JSON.stringify(["p1", "p2"]) && stB.status === 404,
    `${st.status} ${JSON.stringify(st.body)} other=${stB.status}`);
}

// ---------- eligibility ----------
{
  const notMine = await call(postReview, { uid: B, body: { orderId: "oA", productId: "p1", rating: 5, review: "x" } });
  const notDelivered = await call(postReview, { uid: A, body: { orderId: "oA2", productId: "p1", rating: 5, review: "x" } });
  const notInOrder = await call(postReview, { uid: B, body: { orderId: "oB", productId: "p2", rating: 5, review: "x" } });
  const badRating = await call(postReview, { uid: B, body: { orderId: "oB", productId: "p1", rating: 6, review: "x" } });
  const anon = await call(postReview, { body: { orderId: "oB", productId: "p1", rating: 5, review: "x" } });
  const otherPhoto = await call(postReview, { uid: B, body: { orderId: "oB", productId: "p1", rating: 5, review: "x", photoPaths: [`reviews/${A}/1-0.jpg`] } });
  record("M6 refused: someone else's order 404, not delivered 403, product not in order 404, bad rating 400, signed out 401, another customer's photo 400",
    notMine.status === 404 && notDelivered.status === 403 && notInOrder.status === 404 && badRating.status === 400 && anon.status === 401 && otherPhoto.status === 400,
    [notMine, notDelivered, notInOrder, badRating, anon, otherPhoto].map((x) => x.status).join("/"));
}

// ---------- photos: moved to a uid-free path ----------
{
  const src = `reviews/${B}/1700000000000-0.jpg`;
  await bucket.file(src).save(Buffer.from([0xff, 0xd8, 0xff, 0xd9]), { contentType: "image/jpeg" });
  const r = await call(postReview, { uid: B, body: { orderId: "oB", productId: "p1", rating: 5, review: "Photo review", photoPaths: [src] } });
  const pub = r.body.id ? (await db.collection("reviews").doc(r.body.id).get()).data() as any : null;
  const dest = `reviewPhotos/${r.body.id}/0.jpg`;
  const [destExists] = await bucket.file(dest).exists();
  const [srcExists] = await bucket.file(src).exists();
  record("M7 photos: moved to reviewPhotos/{reviewId}/ (public link has no uid), original removed",
    r.status === 200 && pub?.photos?.length === 1 && !pub.photos[0].includes(B) && pub.photos[0].includes(encodeURIComponent(dest)) && destExists && !srcExists,
    `${r.status} ${pub?.photos?.[0]?.slice(0, 120)}`);
}

// ---------- legacy reviews migrated by the cleanup tool keep blocking duplicates ----------
{
  await db.collection("orders").doc("oL").set({ userId: B, customerName: "Bala C", status: "Delivered", items: [{ productId: "p2", name: "Pen" }] });
  await db.collection("reviews").doc("legacy1").set({ productId: "p2", productName: "Pen", vendorId: SELLER, vendorName: "Shop S", orderId: "oL", userId: B, customerName: "Bala C", customerEmail: "bala.private@example.com", rating: 3, review: "Old review", photos: [], createdAt: new Date() });
  const run = await Tool.runCleanup(db, { collections: ["reviews"], apply: true, operator: "mobile-reviews-test", pageSize: 50, maxDocs: 1000 },
    { deleteField: () => FieldValue.delete(), serverTimestamp: () => FieldValue.serverTimestamp(), arrayUnion: (...v: unknown[]) => FieldValue.arrayUnion(...v) });
  const legacy = (await db.collection("reviews").doc("legacy1").get()).data() as any;
  const dup = await call(postReview, { uid: B, body: { orderId: "oL", productId: "p2", rating: 5, review: "again" } });
  record("M8 cleanup migrates a legacy review: identifiers off the public doc, content kept, and the customer still cannot review it twice",
    run.ok && PRIVATE.every((k) => !(k in legacy)) && legacy.customerName === "Bala C" && legacy.review === "Old review" && legacy.rating === 3 && dup.status === 409,
    `run=${run.status} dup=${dup.status}`);
}

// ---------- Customer App questions go through the server ----------
{
  const r = await call(askQuestion, { uid: A, body: { question: "Is it leak-proof?" }, url: "http://x/api/products/p1/questions", params: { id: "p1" } });
  const q = r.body.id ? (await db.collection("productQuestions").doc(r.body.id).get()).data() as any : null;
  record("M9 question asked through the API: public doc has the customer's name and question, no e-mail / uid / seller uid",
    r.status === 200 && !!q && q.customerName === "Asha Customer" && q.question === "Is it leak-proof?" && !("customerEmail" in q) && !("userId" in q) && !("vendorId" in q),
    q ? Object.keys(q).sort().join(",") : `${r.status} ${r.text}`);
}

// ---------- High-1: legacy reviews (written directly by the old app, no guard) ----------
{
  const C = "cust_c", D = "cust_d";
  await db.collection("users").doc(C).set({ name: "Chitra", status: "Active" });
  await db.collection("users").doc(D).set({ name: "Dev", status: "Active" });
  await db.collection("products").doc("p3").set({ title: "Lamp", vendorId: SELLER, vendorName: "Shop S", approved: true, active: true });
  for (const [id, uid] of [["oC1", C], ["oC2", C], ["oD1", D]] as const) {
    await db.collection("orders").doc(id).set({ userId: uid, customerName: uid === C ? "Chitra" : "Dev", status: "Delivered", items: [{ productId: "p3", name: "Lamp" }] });
  }
  // The old app's direct write: identifiers on the public doc, NO reviewsPrivate guard.
  await db.collection("reviews").doc("legacyC1").set({ productId: "p3", productName: "Lamp", vendorId: SELLER, vendorName: "Shop S", orderId: "oC1", userId: C, customerName: "Chitra", customerEmail: "chitra.private@example.com", rating: 4, review: "Bright", photos: [], createdAt: new Date() });
  const guardBefore = await db.collection(REVIEWS_PRIVATE).doc(reviewKey(C, "oC1", "p3")).get();
  const countP3 = async () => (await db.collection("reviews").where("productId", "==", "p3").get()).size;

  const dup = await call(postReview, { uid: C, body: { orderId: "oC1", productId: "p3", rating: 1, review: "again" } });
  const guardAfter = await db.collection(REVIEWS_PRIVATE).doc(reviewKey(C, "oC1", "p3")).get();
  record("L1 a legacy review with NO guard blocks a new review for the same customer + order + product (409); no public review or guard is created",
    !guardBefore.exists && dup.status === 409 && dup.body.alreadyReviewed === true && !guardAfter.exists && (await countP3()) === 1,
    `${dup.status} guard=${guardAfter.exists} count=${await countP3()}`);

  const st = await call(reviewStatus, { uid: C, url: "http://x/api/mobile/reviews?orderId=oC1" });
  record("L2 the status call reports the legacy-reviewed product as already reviewed",
    st.status === 200 && JSON.stringify(st.body.reviewedProductIds) === JSON.stringify(["p3"]), JSON.stringify(st.body));

  const conc = await Promise.all([1, 2, 3].map(() => call(postReview, { uid: C, body: { orderId: "oC1", productId: "p3", rating: 5, review: "x" } })));
  record("L3 concurrent submissions against a legacy review: all refused (409), still exactly one review, no guard",
    conc.every((r) => r.status === 409) && (await countP3()) === 1 && !(await db.collection(REVIEWS_PRIVATE).doc(reviewKey(C, "oC1", "p3")).get()).exists,
    conc.map((r) => r.status).join(","));

  const otherOrder = await call(postReview, { uid: C, body: { orderId: "oC2", productId: "p3", rating: 5, review: "Second lamp" } });
  const otherCustomer = await call(postReview, { uid: D, body: { orderId: "oD1", productId: "p3", rating: 3, review: "Dev's lamp" } });
  record("L4 legitimate reviews still accepted: same customer on a DIFFERENT order, and a DIFFERENT customer of the same product",
    otherOrder.status === 200 && otherCustomer.status === 200 && (await countP3()) === 3, `${otherOrder.status}/${otherCustomer.status}`);

  const concNew = await Promise.all([1, 2, 3].map(() => call(postReview, { uid: D, body: { orderId: "oD1", productId: "p3", rating: 2, review: "dup" } })));
  record("L5 concurrent duplicates after a guarded review: all refused", concNew.every((r) => r.status === 409) && (await countP3()) === 3, concNew.map((r) => r.status).join(","));

  // Historical duplicates: one more legacy review for D's already-guarded key,
  // and TWO legacy reviews for a fresh key (C, order oC3) with no guard yet.
  await db.collection("orders").doc("oC3").set({ userId: C, customerName: "Chitra C", status: "Delivered", items: [{ productId: "p3", name: "Lamp" }] });
  await db.collection("reviews").doc("legacyD1").set({ productId: "p3", rating: 1, review: "old dup", customerName: "Dev", orderId: "oD1", userId: D });
  await db.collection("reviews").doc("legacyC3a").set({ productId: "p3", rating: 4, review: "first", customerName: "Chitra", orderId: "oC3", userId: C, customerEmail: "c.private@example.com" });
  await db.collection("reviews").doc("legacyC3b").set({ productId: "p3", rating: 2, review: "second", customerName: "Chitra", orderId: "oC3", userId: C });
  const PRIV_KEYS = new Set(PRIVATE);
  const pub = async (id: string) => JSON.stringify(Object.entries((await db.collection("reviews").doc(id).get()).data() || {}).filter(([k]) => !PRIV_KEYS.has(k)).sort());
  const pubBefore = await Promise.all(["legacyD1", "legacyC3a", "legacyC3b"].map(pub));
  const countBefore = await countP3();
  const guardDBefore = (await db.collection(REVIEWS_PRIVATE).doc(reviewKey(D, "oD1", "p3")).get()).data();

  const run = await Tool.runCleanup(db, { collections: ["reviews"], apply: true, operator: "mobile-reviews-test", pageSize: 50, maxDocs: 1000 },
    { deleteField: () => FieldValue.delete(), serverTimestamp: () => FieldValue.serverTimestamp(), arrayUnion: (...v: unknown[]) => FieldValue.arrayUnion(...v) });
  const guardD = (await db.collection(REVIEWS_PRIVATE).doc(reviewKey(D, "oD1", "p3")).get()).data();
  const guardC3 = (await db.collection(REVIEWS_PRIVATE).doc(reviewKey(C, "oC3", "p3")).get()).data();
  record("L6 cleanup reconciles historical duplicates without data loss: the existing API guard keeps its review and gains the legacy one; two legacy reviews of one key share one guard; every review still public and unchanged apart from private fields",
    run.ok && guardD?.reviewId === guardDBefore?.reviewId && JSON.stringify(guardD?.legacyReviewIds) === "[\"legacyD1\"]" &&
      JSON.stringify(guardC3?.legacyReviewIds) === JSON.stringify(["legacyC3a", "legacyC3b"]) &&
      (await countP3()) === countBefore && JSON.stringify(await Promise.all(["legacyD1", "legacyC3a", "legacyC3b"].map(pub))) === JSON.stringify(pubBefore),
    JSON.stringify({ ok: run.ok, reasons: run.collections.reviews?.refusedReasons, d: guardD?.legacyReviewIds, c: guardC3?.legacyReviewIds }));

  const dupAfter = await Promise.all([1, 2, 3].map(() => call(postReview, { uid: C, body: { orderId: "oC3", productId: "p3", rating: 5, review: "third?" } })));
  const stC3 = await call(reviewStatus, { uid: C, url: "http://x/api/mobile/reviews?orderId=oC3" });
  const dupD = await call(postReview, { uid: D, body: { orderId: "oD1", productId: "p3", rating: 5, review: "again" } });
  record("L7 after reconciliation new duplicate submissions are refused (409, also concurrent) for a key with several historical reviews; status reports it reviewed; review count unchanged",
    dupAfter.every((r) => r.status === 409) && dupD.status === 409 && (await countP3()) === countBefore &&
      JSON.stringify(stC3.body.reviewedProductIds) === "[\"p3\"]",
    dupAfter.map((r) => r.status).join(",") + "/" + dupD.status);

  await db.collection("orders").doc("oC4").set({ userId: C, customerName: "Chitra C", status: "Delivered", items: [{ productId: "p3", name: "Lamp" }] });
  await db.collection("orders").doc("oE1").set({ userId: "cust_e", customerName: "Esha", status: "Delivered", items: [{ productId: "p3", name: "Lamp" }] });
  await db.collection("users").doc("cust_e").set({ name: "Esha", status: "Active" });
  const newOrder = await call(postReview, { uid: C, body: { orderId: "oC4", productId: "p3", rating: 5, review: "Third lamp" } });
  const newCust = await call(postReview, { uid: "cust_e", body: { orderId: "oE1", productId: "p3", rating: 4, review: "Esha's lamp" } });
  record("L8 after reconciliation the same customer on a different order, and a different customer, can still review",
    newOrder.status === 200 && newCust.status === 200 && (await countP3()) === countBefore + 2, `${newOrder.status}/${newCust.status}`);
}

// ---------- Minimum supported Customer App version ----------
{
  const V = await import("../../../lib/customerAppVersion.ts");
  const env = (min?: string, url?: string) => ({ CUSTOMER_APP_MIN_VERSION: min, CUSTOMER_APP_UPDATE_URL: url });
  const d = (h: string | null, mobileOnly: boolean, e: Record<string, string | undefined>) => V.decideAppVersion(h, mobileOnly, e);
  const reasons = [
    d("1.0.0", true, env()), d(null, true, env()),                                 // gate off: everything allowed
    d("1.1.0", true, env("1.1.0")), d("1.2.0", true, env("1.1.0")), d("2.0.0", true, env("1.10.0")), // supported
    d("1.0.9", true, env("1.1.0")), d("1.9.0", true, env("1.10.0")),             // too old (numeric, not string, compare)
    d(null, true, env("1.1.0")), d("", true, env("1.1.0")),                       // missing on mobile-only
    d(null, false, env("1.1.0")),                                                 // missing on shared (web) -> allowed
    d("1.1", true, env("1.1.0")), d("v1.1.0", false, env("1.1.0")), d("1.1.0-beta", true, env("1.1.0")), // malformed
    d(null, true, env("garbage")),                                                // malformed config fails OPEN
  ].map((x) => (x.ok ? "ok" : x.reason)).join(",");
  record("V1 version decisions: gate off allows all; >= minimum allowed; older refused (numeric compare); missing refused only on mobile-only endpoints; malformed refused; malformed config fails open",
    reasons === "ok,ok,ok,ok,ok,too-old,too-old,missing,missing,ok,malformed,malformed,malformed,ok", reasons);

  const { POST: placeOrder } = await import("../../../app/api/mobile/place-order/route.ts");
  const { POST: createPaymentOrder } = await import("../../../app/api/mobile/create-payment-order/route.ts");
  const { POST: finalizePayment } = await import("../../../app/api/mobile/finalize-payment/route.ts");
  const withHeaders = async (handler: any, headers: Record<string, string>, body: unknown, ctx?: any, url = "http://x/api") => {
    const req = new Request(url, { method: body === undefined ? "GET" : "POST", headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const res = ctx ? await handler(req, ctx) : await handler(req);
    const text = await res.text();
    let json: any = {};
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, body: json };
  };
  const auth = (uid: string) => ({ authorization: tok(uid) });
  const ver = (v: string) => ({ "x-yomico-app-version": v });
  const isGate = (r: { status: number; body: any }) => r.status === 400 && r.body.code === "APP_UPDATE_REQUIRED" && r.body.minVersion === "1.1.0";

  process.env.CUSTOMER_APP_MIN_VERSION = "1.1.0";
  process.env.CUSTOMER_APP_UPDATE_URL = "https://play.google.com/store/apps/details?id=com.yomico.app";
  try {
    await db.collection("orders").doc("oV").set({ userId: A, customerName: "Asha C", status: "Delivered", items: [{ productId: "p3", name: "Lamp" }] });
    const body = { orderId: "oV", productId: "p3", rating: 5, review: "v" };
    const missing = await withHeaders(postReview, auth(A), body);
    const old = await withHeaders(postReview, { ...auth(A), ...ver("1.0.0") }, body);
    const bad = await withHeaders(postReview, { ...auth(A), ...ver("latest") }, body);
    const statusOld = await withHeaders(reviewStatus, auth(A), undefined, undefined, "http://x/api/mobile/reviews?orderId=oV");
    const noReviewYet = (await db.collection("reviews").where("productId", "==", "p3").where("review", "==", "v").get()).empty;
    const good = await withHeaders(postReview, { ...auth(A), ...ver("1.1.0") }, body);
    record("V2 reviews API with the gate on: missing / old / malformed version -> 400 APP_UPDATE_REQUIRED (with minVersion and the configured store URL), nothing written; a supported version is processed",
      isGate(missing) && isGate(old) && isGate(bad) && isGate(statusOld) && missing.body.updateUrl?.startsWith("https://play.google.com/") &&
        noReviewYet && good.status === 200,
      `${missing.status}/${old.status}/${bad.status}/${statusOld.status} good=${good.status} ${JSON.stringify(missing.body)}`);

    const po = await withHeaders(placeOrder, auth(A), { idempotencyKey: "abcdefgh12345678" });
    const poOk = await withHeaders(placeOrder, ver("1.1.0"), { idempotencyKey: "abcdefgh12345678" });
    const cpo = await withHeaders(createPaymentOrder, auth(A), {});
    const cpoOk = await withHeaders(createPaymentOrder, ver("9.0.0"), {});
    const fin = await withHeaders(finalizePayment, {}, {});
    record("V3 checkout: an app build without the header (every build released before this gate) gets 400 APP_UPDATE_REQUIRED on place-order and create-payment-order; a supported build passes the gate (then 401 unsigned); finalize-payment (customer already paid) is never gated",
      isGate(po) && isGate(cpo) && !isGate(poOk) && poOk.status === 401 && !isGate(cpoOk) && cpoOk.status === 401 && !isGate(fin),
      `${po.status}/${poOk.status}/${cpo.status}/${cpoOk.status}/${fin.status}`);

    const webQ = await withHeaders(askQuestion, auth(B), { question: "Web question?" }, { params: Promise.resolve({ id: "p3" }) });
    const oldAppQ = await withHeaders(askQuestion, { ...auth(B), ...ver("1.0.0") }, { question: "Old app?" }, { params: Promise.resolve({ id: "p3" }) });
    const newAppQ = await withHeaders(askQuestion, { ...auth(B), ...ver("1.1.0") }, { question: "New app?" }, { params: Promise.resolve({ id: "p3" }) });
    record("V4 shared question API: a web request (no app header) is never blocked; an outdated app header is refused; a supported app is accepted",
      webQ.status === 200 && isGate(oldAppQ) && newAppQ.status === 200, `${webQ.status}/${oldAppQ.status}/${newAppQ.status}`);

    process.env.CUSTOMER_APP_UPDATE_URL = "https://evil.example.com/app";
    const noUrl = await withHeaders(postReview, auth(A), body);
    record("V5 an update URL that is not a Play Store / App Store https link is never sent", isGate(noUrl) && !("updateUrl" in noUrl.body), JSON.stringify(noUrl.body));
  } finally {
    delete process.env.CUSTOMER_APP_MIN_VERSION;
    delete process.env.CUSTOMER_APP_UPDATE_URL;
  }
  const off = await withHeaders(placeOrder, {}, {});
  record("V6 gate unset (the default): requests without a version header are not blocked", !isGate(off), String(off.status));
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
