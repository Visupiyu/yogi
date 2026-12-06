/*
 * LOCAL-ONLY emulator harness — server-side seller email-verification guard
 * (lib/sellerEmailVerification.ts) on the REAL route handlers.
 *
 * Proves, by calling every guarded handler:
 *   - an authenticated but UNVERIFIED seller (approved, KYC approved — so
 *     nothing else would stop them) gets 403 { code: "EMAIL_NOT_VERIFIED" }
 *     from all 26 app/api/seller handlers, request-withdrawal and the three
 *     seller AI routes, and that the refusal writes NOTHING (not even a rate
 *     limit entry);
 *   - the same seller with a VERIFIED email is never refused by the guard
 *     (each route answers with its own, unchanged behaviour);
 *   - signed-out callers still get the existing 401;
 *   - cancel-order and item-request/transition: only the SELLER branch is
 *     guarded — an unverified customer, an unverified non-party, a verified
 *     seller and a verified admin all get their existing behaviour;
 *   - /api/vendor-registered stays open to a newly registered, unverified
 *     seller.
 *
 * Firestore EMULATOR only. Auth is faked by intercepting the Identity Toolkit
 * fetch ("test:<uid>:<email>:<emailVerified>"); a throwaway service-account
 * key is generated. Every non-local request is refused and reported.
 *
 * Run:
 *   npx firebase emulators:exec --only firestore --project demo-yomico-test \
 *     "npx tsx --tsconfig scripts/test/mobile-variant/tsconfig.harness.json scripts/test/seller-email-guard/routes.mts"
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
delete process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS;
for (const k of ["RESEND_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "RAZORPAY_KEY_ID", "RAZORPAY_KEY_SECRET"]) delete process.env[k];

const refusedExternal: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    let idToken = "";
    try { idToken = JSON.parse(String(init?.body ?? "{}")).idToken ?? ""; } catch { /* invalid */ }
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
    return new Response(
      JSON.stringify({ users: [{ localId: parts[1], email: parts[2] || null, emailVerified: parts[3] === "true" }] }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(url)) {
    refusedExternal.push(new URL(url).host);
    throw new Error("TEST: external network refused");
  }
  return realFetch(input, init);
}) as typeof fetch;

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const db = getAdminDb();

let pass = 0, fail = 0;
function record(name: string, ok: boolean, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const SELLER = "seller_guard_uid_1";
const CUSTOMER = "customer_guard_uid_1";
const STRANGER = "stranger_guard_uid_1";
const OWNER = "adminyogimart@gmail.com"; // the owner account (lib/siteConfig) — verified admin
const tokenFor = (uid: string, verified: boolean, email = `${uid}@example.com`) => `test:${uid}:${email}:${verified}`;

type Handler = (req: Request, ctx?: unknown) => Promise<Response>;
type Target = { label: string; handler: Handler; method: "GET" | "POST"; url: string; body?: unknown; ctx?: () => unknown };

const mod = async (p: string) => (await import(`../../../${p}`)) as Record<string, Handler>;
const params = (o: Record<string, string>) => () => ({ params: Promise.resolve(o) });

async function targets(): Promise<Target[]> {
  const t: Target[] = [];
  const add = async (route: string, methods: ("GET" | "POST")[], opts: { body?: unknown; ctx?: () => unknown; url?: string } = {}) => {
    const m = await mod(`app/api/${route}/route.ts`);
    for (const method of methods) {
      t.push({ label: `${method} /api/${route}`, handler: m[method], method, url: opts.url ?? `http://localhost/api/${route}`, body: method === "POST" ? (opts.body ?? {}) : undefined, ctx: opts.ctx });
    }
  };
  await add("seller/advance-item", ["POST"]);
  await add("seller/analytics", ["GET"]);
  await add("seller/bulk-accept-orders", ["POST"]);
  await add("seller/bulk-create-products", ["POST"]);
  await add("seller/bulk-edit-products", ["POST"]);
  await add("seller/business/change-request", ["POST"]);
  await add("seller/business", ["GET"]);
  await add("seller/create-product", ["POST"]);
  await add("seller/kyc", ["GET", "POST"]);
  await add("seller/low-stock", ["GET", "POST"]);
  await add("seller/orders/[orderId]", ["GET"], { ctx: params({ orderId: "order_guard_1" }), url: "http://localhost/api/seller/orders/order_guard_1" });
  await add("seller/orders/[orderId]/shipping", ["POST"], { ctx: params({ orderId: "order_guard_1" }), url: "http://localhost/api/seller/orders/order_guard_1/shipping" });
  await add("seller/orders", ["GET"]);
  await add("seller/order-statement", ["GET"]);
  await add("seller/payable", ["GET"]);
  await add("seller/product-status", ["POST"]);
  await add("seller/questions/[id]/answer", ["POST"], { ctx: params({ id: "question_guard_1" }), url: "http://localhost/api/seller/questions/question_guard_1/answer" });
  await add("seller/reports", ["GET"]);
  await add("seller/stock-notifications", ["GET", "POST"]);
  await add("seller/storefront", ["GET", "POST"]);
  await add("seller/tax-profile", ["POST"]);
  await add("seller/update-product", ["POST"]);
  await add("request-withdrawal", ["POST"]);
  await add("ai/listing-assistant", ["POST"]);
  await add("ai/seller-assistant", ["POST"]);
  await add("ai/seller/chat", ["POST"]);
  return t;
}

async function call(tg: Target, token: string | null) {
  const req = new Request(tg.url, {
    method: tg.method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    ...(tg.body !== undefined ? { body: JSON.stringify(tg.body) } : {}),
  });
  const res = await tg.handler(req, tg.ctx?.());
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

async function snapshotAll(): Promise<string> {
  const out: [string, unknown][] = [];
  for (const c of (await db.listCollections()).sort((a, b) => a.id.localeCompare(b.id))) {
    const s = await c.get();
    out.push([c.id, s.docs.map((d) => [d.id, d.data()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);
  }
  return JSON.stringify(out);
}

try {
  for (const c of await db.listCollections()) await db.recursiveDelete(c);
  await db.collection("vendors").doc("vendor_guard_doc").set({
    uid: SELLER, email: `${SELLER}@example.com`, businessName: "Guard Test Store", storeName: "Guard Test Store",
    status: "Approved", kycStatus: "Approved",
  });
  await db.collection("vendors_public").doc(SELLER).set({ uid: SELLER, businessName: "Guard Test Store", status: "Approved" });

  const all = await targets();
  record("R0 30 guarded handlers loaded: 26 app/api/seller handlers + request-withdrawal + 3 seller AI routes",
    all.length === 30 && all.filter((x) => x.url.includes("/api/seller/")).length === 26 && all.every((x) => typeof x.handler === "function"),
    String(all.length));

  // ---- signed out: unchanged 401 ----
  const signedOut = [];
  for (const tg of all) signedOut.push([tg.label, (await call(tg, null)).status] as const);
  record("R1 signed out → 401 on every guarded handler (existing behaviour, unchanged)",
    signedOut.every(([, s]) => s === 401), signedOut.filter(([, s]) => s !== 401).map(([l, s]) => `${l}=${s}`).join(", "));

  // ---- unverified seller: 403 EMAIL_NOT_VERIFIED everywhere, no writes ----
  const before = await snapshotAll();
  const unv = [];
  for (const tg of all) unv.push([tg.label, await call(tg, tokenFor(SELLER, false))] as const);
  const bad = unv.filter(([, r]) => !(r.status === 403 && r.body.code === "EMAIL_NOT_VERIFIED" && typeof r.body.error === "string"));
  record("R2 unverified (approved, KYC-approved) seller → 403 { code: EMAIL_NOT_VERIFIED } from all 30 guarded handlers",
    bad.length === 0, bad.map(([l, r]) => `${l}=${r.status}/${String(r.body.code ?? r.body.error ?? "")}`).join("; "));
  record("R3 the refusal writes nothing at all (no rate-limit entry, no record, no audit, no notification)",
    (await snapshotAll()) === before);

  // ---- verified seller: never refused by the guard ----
  const ver = [];
  for (const tg of all) ver.push([tg.label, await call(tg, tokenFor(SELLER, true))] as const);
  const refused = ver.filter(([, r]) => r.body.code === "EMAIL_NOT_VERIFIED");
  record("R4 the same seller with a VERIFIED email is never refused by the guard (each route answers with its own existing checks)",
    refused.length === 0 && ver.every(([, r]) => r.status !== 401), refused.map(([l]) => l).join(", "));
  console.log("      verified-seller statuses: " + ver.map(([l, r]) => `${l.replace(" /api/", " ")}=${r.status}`).join(", "));

  // ---- cancel-order: seller branch only ----
  const { POST: cancelPost } = await mod("app/api/cancel-order/route.ts");
  const cancel = async (orderId: string, token: string) => {
    const res = await cancelPost(new Request("http://localhost/api/cancel-order", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ orderId }),
    }));
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const order = (id: string) => db.collection("orders").doc(id).set({
    userId: CUSTOMER, userEmail: `${CUSTOMER}@example.com`, vendorIds: [SELLER], status: "Pending", items: [], paymentMethod: "COD",
    finalTotal: 0, createdAt: new Date(),
  });
  await order("order_c1");
  const sellerUnv = await cancel("order_c1", tokenFor(SELLER, false));
  const c1 = (await db.collection("orders").doc("order_c1").get()).data();
  record("R5 cancel-order: an UNVERIFIED seller on their own order → 403 EMAIL_NOT_VERIFIED and the order is untouched",
    sellerUnv.status === 403 && sellerUnv.body.code === "EMAIL_NOT_VERIFIED" && c1?.status === "Pending", `${sellerUnv.status} ${String(sellerUnv.body.code)} order=${c1?.status}`);

  const strangerUnv = await cancel("order_c1", tokenFor(STRANGER, false));
  record("R6 cancel-order: a non-party gets the existing response, with no EMAIL_NOT_VERIFIED code",
    strangerUnv.body.code === undefined && typeof strangerUnv.body.error === "string", `${strangerUnv.status} ${JSON.stringify(strangerUnv.body)}`);

  await order("order_c2");
  const custUnv = await cancel("order_c2", tokenFor(CUSTOMER, false));
  const c2 = (await db.collection("orders").doc("order_c2").get()).data();
  record("R7 cancel-order: the CUSTOMER branch is not guarded — an unverified customer is not refused for email verification",
    custUnv.body.code === undefined && custUnv.status !== 403, `${custUnv.status} ${JSON.stringify(custUnv.body).slice(0, 120)} order=${c2?.status}`);

  await order("order_c3");
  const sellerVer = await cancel("order_c3", tokenFor(SELLER, true));
  record("R8 cancel-order: a VERIFIED seller is not refused by the guard (existing vendor behaviour)",
    sellerVer.body.code === undefined && sellerVer.status !== 403, `${sellerVer.status} ${JSON.stringify(sellerVer.body).slice(0, 120)}`);

  await order("order_c4");
  const adminVer = await cancel("order_c4", tokenFor("owner_guard_uid", true, OWNER));
  record("R9 cancel-order: the ADMIN branch is not guarded (verified owner admin proceeds as before)",
    adminVer.body.code === undefined && adminVer.status !== 403, `${adminVer.status} ${JSON.stringify(adminVer.body).slice(0, 120)}`);

  // ---- item-request/transition: seller branch only ----
  const { POST: transPost } = await mod("app/api/item-request/transition/route.ts");
  const transition = async (requestId: string, token: string, toStatus = "SELLER_PREPARING") => {
    const res = await transPost(new Request("http://localhost/api/item-request/transition", {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ requestId, toStatus }),
    }));
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  await db.collection("itemRequests").doc("ir_guard_1").set({
    type: "replace", status: "APPROVED", vendorId: SELLER, userId: CUSTOMER, orderId: "order_c1", productId: "p1", createdAt: new Date(),
  });
  const irBefore = JSON.stringify((await db.collection("itemRequests").doc("ir_guard_1").get()).data());
  const irSellerUnv = await transition("ir_guard_1", tokenFor(SELLER, false));
  const irAfter = JSON.stringify((await db.collection("itemRequests").doc("ir_guard_1").get()).data());
  record("R10 item-request/transition: an UNVERIFIED seller → 403 EMAIL_NOT_VERIFIED, request untouched",
    irSellerUnv.status === 403 && irSellerUnv.body.code === "EMAIL_NOT_VERIFIED" && irAfter === irBefore, `${irSellerUnv.status} ${String(irSellerUnv.body.code)}`);
  const irStranger = await transition("ir_guard_1", tokenFor(STRANGER, false));
  record("R11 item-request/transition: a non-party still gets the existing 403 \"Not authorized.\" (no EMAIL_NOT_VERIFIED code)",
    irStranger.status === 403 && irStranger.body.error === "Not authorized." && irStranger.body.code === undefined, JSON.stringify(irStranger.body));
  const irSellerVer = await transition("ir_guard_1", tokenFor(SELLER, true));
  record("R12 item-request/transition: a VERIFIED seller is not refused by the guard (existing behaviour)",
    irSellerVer.body.code === undefined, `${irSellerVer.status} ${JSON.stringify(irSellerVer.body).slice(0, 120)}`);
  const irAdmin = await transition("ir_guard_1", tokenFor("owner_guard_uid", true, OWNER), "SELLER_PREPARING");
  record("R13 item-request/transition: the ADMIN branch is not guarded",
    irAdmin.body.code === undefined, `${irAdmin.status} ${JSON.stringify(irAdmin.body).slice(0, 120)}`);

  // ---- admin: a real, successful transition on an independent request ----
  await db.collection("itemRequests").doc("ir_guard_admin").set({
    type: "return", status: "REQUESTED", vendorId: SELLER, userId: CUSTOMER, orderId: "order_c4", productId: "p_admin", createdAt: new Date(),
  });
  const irAdminOk = await transition("ir_guard_admin", tokenFor("owner_guard_uid", true, OWNER), "UNDER_REVIEW");
  const irAdminDoc = (await db.collection("itemRequests").doc("ir_guard_admin").get()).data();
  record("R13b item-request/transition: a verified ADMIN completes a legal transition (return REQUESTED → UNDER_REVIEW): 200, stored state advanced",
    irAdminOk.status === 200 && irAdminOk.body.success === true && irAdminOk.body.code === undefined && irAdminDoc?.status === "UNDER_REVIEW",
    `${irAdminOk.status} ${JSON.stringify(irAdminOk.body).slice(0, 120)} stored=${irAdminDoc?.status}`);

  // ---- shared routes: rate-limit behaviour for a refused, unverified seller ----
  // In both shared routes the seller branch is only known after the order /
  // request is read, so the per-user rate limit runs first (by design): a
  // refused, unverified seller uses ONE unit of their OWN budget per call and
  // nothing else is written.
  const rlCount = async (id: string) => ((await db.collection("rateLimits").doc(id).get()).data()?.count as number | undefined) ?? 0;
  const businessSnapshot = async () => {
    const out: [string, unknown][] = [];
    for (const c of (await db.listCollections()).filter((x) => x.id !== "rateLimits").sort((a, b) => a.id.localeCompare(b.id))) {
      const s = await c.get();
      out.push([c.id, s.docs.map((d) => [d.id, d.data()]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))]);
    }
    return JSON.stringify(out);
  };
  await order("order_rl");
  {
    const before = await rlCount(`cancel-order_${SELLER}`);
    const data = await businessSnapshot();
    const r = await cancel("order_rl", tokenFor(SELLER, false));
    const after = await rlCount(`cancel-order_${SELLER}`);
    const others = (await db.collection("rateLimits").get()).docs.map((d) => d.id).filter((id) => id.endsWith(SELLER) && id !== `cancel-order_${SELLER}` && id !== `item-request-transition_${SELLER}`);
    record("R16 cancel-order rate limit, unverified seller: refused 403 EMAIL_NOT_VERIFIED; exactly ONE unit of the seller's own cancel-order budget used (rateLimits/cancel-order_<uid> +1); no business data written",
      r.status === 403 && r.body.code === "EMAIL_NOT_VERIFIED" && after === before + 1 && (await businessSnapshot()) === data,
      `count ${before}→${after}; other seller limits=${others.join(",") || "none"}`);
  }
  await db.collection("itemRequests").doc("ir_guard_rl").set({
    type: "replace", status: "APPROVED", vendorId: SELLER, userId: CUSTOMER, orderId: "order_c1", productId: "p_rl", createdAt: new Date(),
  });
  {
    const before = await rlCount(`item-request-transition_${SELLER}`);
    const data = await businessSnapshot();
    const r = await transition("ir_guard_rl", tokenFor(SELLER, false));
    const after = await rlCount(`item-request-transition_${SELLER}`);
    record("R17 item-request/transition rate limit, unverified seller: refused 403 EMAIL_NOT_VERIFIED; exactly ONE unit of the seller's own budget used (rateLimits/item-request-transition_<uid> +1); no business data written",
      r.status === 403 && r.body.code === "EMAIL_NOT_VERIFIED" && after === before + 1 && (await businessSnapshot()) === data,
      `count ${before}→${after}`);
  }

  // ---- verified seller: normal operations succeed across route families ----
  const byLabel = new Map(ver.map(([l, r]) => [l, r]));
  const reads = ["GET /api/seller/analytics", "GET /api/seller/business", "GET /api/seller/kyc", "GET /api/seller/low-stock", "GET /api/seller/orders",
    "GET /api/seller/payable", "GET /api/seller/reports", "GET /api/seller/stock-notifications", "GET /api/seller/storefront"];
  const readFails = reads.filter((l) => byLabel.get(l)?.status !== 200);
  record("R18 verified seller: every dashboard read succeeds (200) — analytics, business, KYC, low stock, orders, payable, reports, stock notifications, storefront",
    readFails.length === 0, readFails.map((l) => `${l}=${byLabel.get(l)?.status}`).join(", "));

  const sellerCall = async (route: string, body: unknown) => {
    const m = await mod(`app/api/${route}/route.ts`);
    const res = await m.POST(new Request(`http://localhost/api/${route}`, {
      method: "POST", headers: { authorization: `Bearer ${tokenFor(SELLER, true)}`, "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  const LIVE = { approvalStatus: "approved", approved: true, active: true, sellingPrice: 799, mrp: 999, gstRate: 12 };
  await db.collection("products").doc("p_guard_low").set({ ...LIVE, vendorId: SELLER, title: "Guard Lamp", stock: 3, minStock: 5 });
  await db.collection("products").doc("p_guard_arch").set({ ...LIVE, vendorId: SELLER, title: "Guard Mug", stock: 9 });

  const sf = await sellerCall("seller/storefront", { aboutStore: "Handmade lamps and mugs." });
  const vendorAfterSf = (await db.collection("vendors").doc("vendor_guard_doc").get()).data();
  record("R19 verified seller: store settings update succeeds (POST storefront 200) and is stored",
    sf.status === 200 && sf.body.success === true && vendorAfterSf?.aboutStore === "Handmade lamps and mugs.", `${sf.status} ${JSON.stringify(sf.body).slice(0, 100)}`);

  const ls = await sellerCall("seller/low-stock", { productId: "p_guard_low", threshold: 7 });
  const lowAfter = (await db.collection("products").doc("p_guard_low").get()).data();
  record("R20 verified seller: inventory alert level update succeeds (POST low-stock 200) and is stored",
    ls.status === 200 && lowAfter?.minStock === 7, `${ls.status} ${JSON.stringify(ls.body).slice(0, 100)} minStock=${lowAfter?.minStock}`);

  const ps = await sellerCall("seller/product-status", { productId: "p_guard_arch", action: "archive" });
  const archAfter = (await db.collection("products").doc("p_guard_arch").get()).data();
  record("R21 verified seller: product archive succeeds (POST product-status 200) and is stored",
    ps.status === 200 && archAfter?.archived === true && archAfter?.active === false, `${ps.status} ${JSON.stringify(ps.body).slice(0, 100)}`);

  const tx = await sellerCall("seller/tax-profile", { gstStatus: "UNREGISTERED", legalName: "Guard Test Store", pan: "ABCDE1234F", businessState: "Gujarat" });
  const vendorAfterTax = (await db.collection("vendors").doc("vendor_guard_doc").get()).data();
  record("R22 verified seller: tax profile update succeeds (POST tax-profile 200) and is stored for admin verification (PENDING)",
    tx.status === 200 && tx.body.success === true && vendorAfterTax?.taxVerificationStatus === "PENDING", `${tx.status} ${JSON.stringify(tx.body).slice(0, 120)}`);

  const ky = await sellerCall("seller/kyc", { values: {}, documents: {} });
  record("R23 verified seller: POST kyc gets past the email guard to the route's own input validation (its own 400, no EMAIL_NOT_VERIFIED); a full resubmission needs uploaded documents and is covered by the kyc-flow suite",
    ky.body.code === undefined && ky.status !== 401 && ky.status !== 403, `${ky.status} ${JSON.stringify(ky.body).slice(0, 120)}`);

  // ---- registration stays open to an unverified, newly registered seller ----
  const { POST: registeredPost } = await mod("app/api/vendor-registered/route.ts");
  const NEWBIE = "seller_guard_new_1";
  await db.collection("vendors").add({ uid: NEWBIE, email: `${NEWBIE}@example.com`, businessName: "New Store", status: "Pending", kycStatus: "Pending" });
  const reg = await registeredPost(new Request("http://localhost/api/vendor-registered", {
    method: "POST", headers: { authorization: `Bearer ${tokenFor(NEWBIE, false)}` },
  }));
  const regBody = (await reg.json().catch(() => ({}))) as Record<string, unknown>;
  record("R14 /api/vendor-registered is exempt: a newly registered, UNVERIFIED seller is not refused",
    reg.ok && regBody.code === undefined, `${reg.status} ${JSON.stringify(regBody).slice(0, 120)}`);

  record("R15 no request left this machine (only the local Firestore emulator; Identity Toolkit faked in-process)",
    refusedExternal.length === 0, refusedExternal.join(","));
} catch (error) {
  record("harness crashed", false, error instanceof Error ? `${error.name}: ${error.message}` : String(error));
}

console.log(`\n${pass}/${pass + fail} seller-email-guard route checks passed`);
process.exit(fail === 0 ? 0 : 1);
