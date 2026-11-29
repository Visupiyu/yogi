/*
 * LOCAL-ONLY emulator regression harness — AI Listing Assistant route
 * (app/api/ai/listing-assistant).
 *
 * Gemini is NEVER called: the SDK's HTTPS requests to
 * generativelanguage.googleapis.com are intercepted and answered with canned
 * JSON, and every request is recorded so the test can inspect exactly what
 * would have been sent. Proves: sign-in, approved-seller and rate-limit
 * gates; validation; the five suggested fields are returned, cleaned of
 * invented claims; price / MRP / stock / SKU / GST / images / variants /
 * identity / customer data in the request body never reach Gemini; the API
 * key never reaches the browser; the route writes nothing to any product; a
 * provider failure returns a generic message.
 *
 * Run:
 *   npx firebase emulators:exec --only firestore --project demo-yomico-test \
 *     "npx tsx --tsconfig scripts/test/mobile-variant/tsconfig.harness.json scripts/test/ai-listing/route.mts"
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
const FAKE_GEMINI_KEY = "test-gemini-key-NEVER-REAL";
process.env.GEMINI_API_KEY = FAKE_GEMINI_KEY;

// ---- fake Gemini ----
const geminiCalls: { url: string; body: string }[] = [];
let geminiReply: { status: number; json: unknown } = { status: 200, json: {} };
const replyWith = (payload: unknown) => {
  geminiReply = { status: 200, json: { candidates: [{ content: { role: "model", parts: [{ text: JSON.stringify(payload) }] }, finishReason: "STOP" }] } };
};

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  if (url.includes("generativelanguage.googleapis.com")) {
    const body = typeof init?.body === "string" ? init.body : input?.body ? await new Response(input.body).text() : "";
    geminiCalls.push({ url, body });
    return new Response(JSON.stringify(geminiReply.json), { status: geminiReply.status, headers: { "content-type": "application/json" } });
  }
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    let idToken = "";
    try { idToken = JSON.parse(init?.body ?? "{}").idToken ?? ""; } catch {}
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
    return new Response(JSON.stringify({ users: [{ localId: parts[1], email: parts[2] || null, emailVerified: parts[3] === "true" }] }),
      { status: 200, headers: { "content-type": "application/json" } });
  }
  if (!/^https?:\/\/(127\.0\.0\.1|localhost)/.test(url)) throw new Error(`Unexpected external request in test: ${url}`);
  return realFetch(input, init);
}) as typeof fetch;

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { POST: assistant } = await import("../../../app/api/ai/listing-assistant/route.ts");

const db = getAdminDb();
type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const COLLECTIONS = ["products", "vendors", "rateLimits"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const A = "seller_ai_a", P = "seller_ai_pending", D = "seller_ai_dup", X = "not_a_seller_ai";
async function ask(uid: string | null, body: unknown) {
  const res = await assistant(new Request("http://x/api/ai/listing-assistant", {
    method: "POST",
    headers: { ...(uid ? { authorization: `Bearer test:${uid}:${uid}@example.com:true` } : {}), "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
  const text = await res.text();
  let json: any = {};
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, text };
}

const FACTS = { title: "Steel Water Bottle", brand: "Lumo", model: "SB-1", category: "Kitchen", description: "Keeps drinks cold.", features: ["Leak-proof lid"] };
const PROTECTED = {
  price: 799, mrp: 999, sellingPrice: 749, stock: 37, sku: "SKU-PROTECTED-123", gstRate: 18, hsn: "7323",
  images: ["https://x/protected-image.jpg"], variants: [{ id: "variant-protected", stock: 3 }], vendorId: "uid-protected",
  categoryId: "CAT-PROTECTED", customerEmail: "customer@private.example", customerPhone: "9876500000", orderId: "ORDER-PROTECTED",
};

try {
  await clearAll();
  const vendor = (uid: string, status = "Approved") => db.collection("vendors").add({ uid, email: `${uid}@example.com`, businessName: `Shop ${uid}`, status, kycStatus: status });
  await vendor(A); await vendor(P, "Pending"); await vendor(D); await vendor(D);
  await db.collection("products").doc("a_product").set({ vendorId: A, title: "Old title", description: "Old", sellingPrice: 799, stock: 37 });
  const productsBefore = JSON.stringify((await db.collection("products").get()).docs.map((d) => d.data()));

  // ============ 1. Gates ============
  replyWith({ title: "t", shortTitle: "t", shortDescription: "s", description: "d", highlights: [] });
  const g = [await ask(null, FACTS), await ask(X, FACTS), await ask(P, FACTS), await ask(D, FACTS)];
  record("1 gates: signed out 401; not a seller 403; Pending seller 403; two vendor records 403 — and Gemini was never called",
    g.map((r) => r.status).join() === "401,403,403,403" && geminiCalls.length === 0, `${g.map((r) => r.status).join()} calls=${geminiCalls.length}`);

  const bad = [await ask(A, { ...FACTS, title: "" }), await ask(A, "not json"), await ask(A, { title: { $gt: "" } })];
  record("2 validation: no product name / invalid body / non-text name -> 400, Gemini not called",
    bad.every((r) => r.status === 400) && geminiCalls.length === 0, bad.map((r) => r.status).join());

  // ============ 3. Generation ============
  replyWith({
    title: "Lumo SB-1 Steel Water Bottle",
    shortTitle: "Lumo Steel Bottle",
    shortDescription: "A steel bottle for everyday use. Made in Germany.",
    description: "Keeps your drinks cold.\n\nIt has a leak-proof lid. Comes with a 5 year warranty.",
    highlights: ["Leak-proof lid", "Holds 2 litres", "Keeps drinks cold"],
  });
  const ok = await ask(A, { ...FACTS, ...PROTECTED });
  record("3 an approved seller gets the five fields: title, short title, short description, description, highlights",
    ok.status === 200 && ok.body.title === "Lumo SB-1 Steel Water Bottle" && ok.body.shortTitle === "Lumo Steel Bottle" &&
    ok.body.shortDescription === "A steel bottle for everyday use." && ok.body.description === "Keeps your drinks cold.\n\nIt has a leak-proof lid." &&
    JSON.stringify(ok.body.highlights) === JSON.stringify(["Leak-proof lid", "Keeps drinks cold"]), JSON.stringify(ok.body));
  record("4 invented claims from the model (origin, warranty, capacity) were removed and reported",
    ["origin", "warranty", "measurement"].every((k) => (ok.body.removedClaims || []).includes(k)), (ok.body.removedClaims || []).join());

  const sent = geminiCalls.map((c) => c.body).join("\n");
  const leaked = ["799", "999", "749", "SKU-PROTECTED-123", "7323", "protected-image.jpg", "variant-protected", "uid-protected", "CAT-PROTECTED",
    "customer@private.example", "9876500000", "ORDER-PROTECTED", `${A}@example.com`].filter((s) => sent.includes(s));
  record("5 what reached Gemini: the seller's listing facts only — no price, MRP, stock, SKU, GST, HSN, images, variants, seller / category ids, customer or order data, emails",
    geminiCalls.length === 1 && sent.includes("Steel Water Bottle") && sent.includes("Leak-proof lid") && leaked.length === 0,
    leaked.length ? `LEAKED: ${leaked.join(", ")}` : `${sent.length} bytes, clean`);
  record("6 the Gemini key stays server-side: it is not in any response body",
    ![...g, ...bad, ok].some((r) => r.text.includes(FAKE_GEMINI_KEY)) && geminiCalls[0].url.includes("generativelanguage.googleapis.com"));

  record("7 read-only: no product was created or changed (generation never saves)",
    JSON.stringify((await db.collection("products").get()).docs.map((d) => d.data())) === productsBefore);

  // ============ 8. Provider failure ============
  geminiReply = { status: 500, json: { error: { code: 500, message: "internal provider detail XYZ-INTERNAL", status: "INTERNAL" } } };
  const quiet = console.error;
  console.error = () => {};
  let failed: Awaited<ReturnType<typeof ask>>;
  try { failed = await ask(A, FACTS); } finally { console.error = quiet; }
  record("8 a Gemini failure -> 500 with a generic message (no provider internals reach the browser)",
    failed.status === 500 && /Couldn't generate suggestions/.test(failed.body.error) && !failed.text.includes("XYZ-INTERNAL"), `${failed.status} ${failed.text.slice(0, 120)}`);

  replyWith({ not: "the expected shape" });
  const odd = await ask(A, FACTS);
  record("9 a malformed model answer still returns safe, empty suggestions (title = the seller's product name)",
    odd.status === 200 && odd.body.title === "Steel Water Bottle" && odd.body.description === "" && Array.isArray(odd.body.highlights), JSON.stringify(odd.body));

  // ============ 10. Rate limit ============
  await db.collection("rateLimits").doc(`ai-listing-assistant_${A}`).set({ windowStart: Date.now(), count: 20 });
  const before = geminiCalls.length;
  const limited = await ask(A, FACTS);
  record("10 rate limit: 20 requests per seller per 10 minutes -> 429, Gemini not called", limited.status === 429 && geminiCalls.length === before, String(limited.status));
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failedResults = results.filter((r) => !r.pass);
console.log(`\n${results.length - failedResults.length}/${results.length} passed`);
process.exit(failedResults.length ? 1 : 0);
