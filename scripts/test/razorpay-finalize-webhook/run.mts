/*
 * LOCAL-ONLY emulator regression harness — the two server routes that turn a
 * Razorpay payment into an order:
 *
 *   POST /api/finalize-online-order  (browser callback after the modal)
 *   POST /api/razorpay/webhook       (payment.captured + refund.* events)
 *
 * Both are called as real route handlers. Payment intents are created through
 * the real /api/create-order route.
 * ---------------------------------------------------------------------------
 * Safety:
 *   - Firestore EMULATOR only (FIRESTORE_EMULATOR_HOST injected by
 *     `firebase emulators:exec`, demo-* project); refuses to run otherwise.
 *   - `razorpay` is aliased to the in-repo fake
 *     (../mobile-variant/tsconfig.harness.json): no Razorpay API is reachable.
 *     Payments / orders the "dashboard" would return are held in maps here.
 *   - Every key and secret below is a LOCAL TEST value invented for this file;
 *     checkout and webhook signatures are HMAC-SHA256 computed locally with
 *     them, exactly as Razorpay documents (order_id|payment_id with the key
 *     secret; the raw webhook body with the webhook secret).
 *   - Auth is faked by intercepting the Identity Toolkit lookup; a throwaway
 *     RSA service-account key is generated; RESEND_API_KEY is removed and
 *     every email goes to an in-memory transport.
 *   - Any other outgoing fetch() is refused and fails the suite (I5).
 *
 * Diagnostics (no retries anywhere):
 *   - Every log line of a run carries a unique RUN id; each scenario logs its
 *     start/end time and duration.
 *   - A failed check during which the server logged the Firestore EMULATOR's
 *     own transaction error ("Transaction is invalid or closed" / "Transaction
 *     lock timeout") is labelled EMULATOR-CONTENTION — still a FAILURE, still a
 *     non-zero exit. Every other failure stays an ordinary failure.
 *   - At the end the emulator's firestore-debug.log (written to the working
 *     directory by `firebase emulators:exec`) is COPIED, never moved, to
 *     <os temp>/yomico-razorpay-test-logs/<RUN id>-firestore-debug.log.
 *
 * Run:
 *   node scripts/test/run-all.mjs razorpay-finalize-webhook
 * or directly:
 *   npx firebase emulators:exec --only firestore --project demo-yomico-test \
 *     "npx tsx --tsconfig scripts/test/mobile-variant/tsconfig.harness.json scripts/test/razorpay-finalize-webhook/run.mts"
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DocumentData, Transaction } from "firebase-admin/firestore";

// ---- startup safety guard: runs BEFORE firebase-admin is imported, before
// Firestore is initialised and before clearAll(); exits 2 on any doubt. ----
const PROJECT_ID = "demo-yomico-test";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);
type HostCheck = { ok: true; host: string; port: number } | { ok: false; reason: string };
/**
 * Accepts exactly `<host>:<port>` or `[<ipv6>]:<port>` where host is
 * localhost / 127.0.0.1 / ::1 and port is 1–65535. No scheme, path,
 * credentials, query, whitespace or unbracketed IPv6. Anything else is refused.
 */
function checkEmulatorHost(value: string | undefined): HostCheck {
  if (value === undefined || value === "") return { ok: false, reason: "FIRESTORE_EMULATOR_HOST is not set" };
  if (/\s/.test(value)) return { ok: false, reason: "FIRESTORE_EMULATOR_HOST contains whitespace" };
  if (/[/@?#\\%]/.test(value)) return { ok: false, reason: "FIRESTORE_EMULATOR_HOST must be host:port only (no scheme, path, credentials or query)" };
  const match = /^\[([^\][]+)\]:(\d{1,5})$/.exec(value) ?? /^([^:\][]+):(\d{1,5})$/.exec(value);
  if (!match) return { ok: false, reason: "FIRESTORE_EMULATOR_HOST is not in host:port form" };
  const host = match[1].toLowerCase();
  const port = Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, reason: "FIRESTORE_EMULATOR_HOST port is out of range" };
  if (!LOOPBACK_HOSTS.has(host)) return { ok: false, reason: `FIRESTORE_EMULATOR_HOST host "${host}" is not a loopback address (localhost, 127.0.0.1, ::1)` };
  return { ok: true, host, port };
}
/** Every project-id source that could steer the Admin SDK must be absent or exactly PROJECT_ID. */
function checkProjectEnv(env: Record<string, string | undefined>): { ok: true } | { ok: false; reason: string } {
  for (const name of ["GCLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT", "NEXT_PUBLIC_FIREBASE_PROJECT_ID"]) {
    const v = env[name];
    if (v !== undefined && v !== "" && v !== PROJECT_ID) return { ok: false, reason: `${name} is "${v}", expected ${PROJECT_ID}` };
  }
  if (env.FIREBASE_CONFIG) {
    let projectId: unknown;
    try { projectId = (JSON.parse(env.FIREBASE_CONFIG) as { projectId?: unknown }).projectId; } catch {
      return { ok: false, reason: "FIREBASE_CONFIG is set but is not JSON" };
    }
    if (projectId !== undefined && projectId !== PROJECT_ID) return { ok: false, reason: `FIREBASE_CONFIG.projectId is "${String(projectId)}", expected ${PROJECT_ID}` };
  }
  return { ok: true };
}
{
  const hostCheck = checkEmulatorHost(process.env.FIRESTORE_EMULATOR_HOST);
  if (!hostCheck.ok) {
    console.error(`REFUSING TO RUN: ${hostCheck.reason}. Run under \`firebase emulators:exec --project ${PROJECT_ID}\`.`);
    process.exit(2);
  }
  const projectCheck = checkProjectEnv(process.env);
  if (!projectCheck.ok) {
    console.error(`REFUSING TO RUN: ${projectCheck.reason}. This harness only runs against the ${PROJECT_ID} emulator project.`);
    process.exit(2);
  }
}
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

// LOCAL TEST VALUES ONLY — not real Razorpay credentials.
const KEY_SECRET = "test_secret_local_finalize_webhook";
const WEBHOOK_SECRET = "whsec_local_finalize_webhook";
process.env.RAZORPAY_KEY_ID = "rzp_test_LOCALHARNESS";
process.env.RAZORPAY_KEY_SECRET = KEY_SECRET;
process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
delete process.env.RESEND_API_KEY;
delete process.env.ALLOW_LIVE_RAZORPAY_IN_DEV;

// ---- network: fake Identity Toolkit; refuse everything else that is not local ----
const externalCalls: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    let idToken = "";
    try { idToken = JSON.parse(String(init?.body ?? "{}")).idToken ?? ""; } catch { /* invalid */ }
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) {
      return new Response(JSON.stringify({ error: "invalid" }), { status: 400 });
    }
    return new Response(
      JSON.stringify({ users: [{ localId: parts[1], email: parts[2] || null, emailVerified: parts[3] === "true" }] }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }
  let host = "";
  try { host = new URL(url).hostname; } catch { /* not a URL */ }
  if (host === "localhost" || host === "127.0.0.1" || host === "::1") return realFetch(input, init);
  externalCalls.push(url);
  throw new Error(`harness refused an external request: ${url}`);
}) as typeof fetch;

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { POST: createOrderRoute } = await import("../../../app/api/create-order/route.ts");
const { POST: finalizeRoute } = await import("../../../app/api/finalize-online-order/route.ts");
const { POST: webhookRoute } = await import("../../../app/api/razorpay/webhook/route.ts");
const { onlineOrderIdFor } = await import("../../../lib/onlineOrder.ts");
const { setOrderEmailTransportForTests } = await import("../../../lib/orderStatusEmail.ts");
const { Timestamp } = await import("firebase-admin/firestore");
const { control } = await import("../mobile-variant/control.mjs");
const { ensureApprovedSellers } = await import("../seller-blocked-orders/sellers.mts");

const db = getAdminDb();

// ---- run id, per-scenario timing, emulator-error classification ----
const RUN_ID = `rfw-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}`;
const EMULATOR_TX_ERROR = /Transaction is invalid or closed|Transaction lock timeout/;
// Server-side errors (routes log them with console.error) seen during the
// current scenario. console.error is wrapped, never silenced: every message
// still reaches stderr unchanged.
let scenarioErrors: string[] = [];
const realConsoleError = console.error.bind(console);
console.error = (...args: unknown[]) => {
  scenarioErrors.push(args.map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a))).join(" "));
  realConsoleError(...args);
};
let currentScenario = "";
let scenarioStartedAt = Date.now();
const timings: { scenario: string; ms: number }[] = [];
function endScenario() {
  if (!currentScenario) return;
  const now = Date.now();
  const ms = now - scenarioStartedAt;
  timings.push({ scenario: currentScenario, ms });
  console.log(`[${RUN_ID}] END   ${currentScenario} ${new Date(now).toISOString()} (${ms} ms)`);
  currentScenario = "";
}
function scenario(label: string) {
  endScenario();
  currentScenario = label;
  scenarioStartedAt = Date.now();
  scenarioErrors = [];
  console.log(`[${RUN_ID}] START ${label} ${new Date(scenarioStartedAt).toISOString()}`);
}

type Res = { name: string; pass: boolean; detail: string; emulatorContention: boolean };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  const emulatorContention = !pass && scenarioErrors.some((e) => EMULATOR_TX_ERROR.test(e));
  const label = emulatorContention ? "FAIL [EMULATOR-CONTENTION]" : pass ? "PASS" : "FAIL";
  const fullDetail = emulatorContention
    ? `${detail}${detail ? " " : ""}(the Firestore emulator reported a transaction error during this scenario — see the server log above; this is still a failure)`
    : detail;
  results.push({ name, pass, detail: fullDetail, emulatorContention });
  console.log(`${label}  ${name}${fullDetail ? "  — " + fullDetail : ""}`);
}

/** Copies (never moves) the emulator debug log to a run-specific file outside the repository. */
function preserveEmulatorLog() {
  const source = path.resolve("firestore-debug.log");
  try {
    if (!fs.existsSync(source)) {
      console.log(`[${RUN_ID}] firestore-debug.log not found in ${process.cwd()} — nothing preserved`);
      return;
    }
    const dir = path.join(os.tmpdir(), "yomico-razorpay-test-logs");
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${RUN_ID}-firestore-debug.log`);
    fs.copyFileSync(source, target);
    console.log(`[${RUN_ID}] emulator debug log preserved: ${target}`);
  } catch (error) {
    console.log(`[${RUN_ID}] could not preserve firestore-debug.log: ${(error as Error).message}`);
  }
}
const observations: string[] = [];
function observe(text: string) {
  observations.push(text);
  console.log(`NOTE  ${text}`);
}

const COLLECTIONS = ["products", "orders", "cart", "paymentIntents", "coupons", "couponRedemptions", "counters",
  "rateLimits", "settings", "notifications", "users", "rewardTransactions", "pointsHolds", "deliveryJobs",
  "unmatchedPayments", "orderEmails", "audit_logs", "vendors", "vendors_public", "sellerOrders"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

// ---- fake Razorpay "dashboard" state (served by the aliased SDK fake) ----
type RzpOrder = { id: string; amount: number; currency: string; notes: Record<string, string>; status: string };
type RzpPayment = { id: string; order_id: string; amount: number; currency: string; status: string };
const rzpOrders = new Map<string, RzpOrder>();
const rzpPayments = new Map<string, RzpPayment>();
let rzpSeq = 0;
control.reset();
control.ordersCreate = async (options: { amount: number; currency: string; notes: Record<string, string> }) => {
  const order: RzpOrder = { id: `order_RZT${++rzpSeq}`, amount: options.amount, currency: options.currency, notes: { ...options.notes }, status: "created" };
  rzpOrders.set(order.id, order);
  return order;
};
control.ordersFetch = async (id: string) => {
  const order = rzpOrders.get(id);
  if (!order) throw { statusCode: 400, error: { code: "BAD_REQUEST_ERROR", description: "order not found" } };
  return order;
};
control.paymentsFetch = async (id: string) => {
  const payment = rzpPayments.get(id);
  if (!payment) throw { statusCode: 400, error: { code: "BAD_REQUEST_ERROR", description: "payment not found" } };
  return payment;
};
const apiCalls = () => control.calls.paymentsFetch + control.calls.ordersFetch;
function capture(paymentId: string, orderId: string, amount: number, status = "captured") {
  rzpPayments.set(paymentId, { id: paymentId, order_id: orderId, amount, currency: "INR", status });
}

// ---- signatures (local test secrets) ----
const checkoutSignature = (orderId: string, paymentId: string, secret = KEY_SECRET) =>
  crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
const webhookSignature = (raw: string, secret = WEBHOOK_SECRET) =>
  crypto.createHmac("sha256", secret).update(raw).digest("hex");

// ---- emails: in-memory transport; records whether the order existed at send time ----
type Sent = { key: string; to: string; orderExisted: boolean };
const sent: Sent[] = [];
setOrderEmailTransportForTests(async (message, key) => {
  const orderId = key.split("/")[1] ?? "";
  const orderExisted = orderId ? (await db.collection("orders").doc(orderId).get()).exists : false;
  sent.push({ key, to: message.to, orderExisted });
  return { ok: true, id: `email_${sent.length}` };
});
const sentFor = (orderId: string, word: string) => sent.filter((s) => s.key === `order-email/${orderId}/${word}`);

// ---- helpers ----
const token = (uid: string) => `test:${uid}:${uid}@example.com:true`;
async function callJson(res: Response) {
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch { /* non-JSON */ }
  return { status: res.status, body };
}
function finalize(uid: string | null, body: unknown, rawBody?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (uid) headers.authorization = `Bearer ${token(uid)}`;
  return finalizeRoute(new Request("http://localhost/api/finalize-online-order", {
    method: "POST", headers, body: rawBody ?? JSON.stringify(body),
  })).then(callJson);
}
const finalizeBody = (orderId: string, paymentId: string, signature = checkoutSignature(orderId, paymentId)) =>
  ({ razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: signature });
function webhook(payload: unknown, opts: { raw?: string; signature?: string | null } = {}) {
  const raw = opts.raw ?? JSON.stringify(payload);
  const headers: Record<string, string> = { "content-type": "application/json" };
  const signature = opts.signature === undefined ? webhookSignature(raw) : opts.signature;
  if (signature !== null) headers["x-razorpay-signature"] = signature;
  return webhookRoute(new Request("http://localhost/api/razorpay/webhook", { method: "POST", headers, body: raw })).then(callJson);
}
const capturedEvent = (paymentId: string, orderId: string, amount: number) => ({
  event: "payment.captured",
  payload: { payment: { entity: { id: paymentId, order_id: orderId, amount, currency: "INR", status: "captured" } } },
});

const VENDOR = "vendor_rzp_1";
const PRODUCT = "prod_rzp_1";
const SCARCE = "prod_rzp_scarce";
const START_STOCK = 100;
const SCARCE_STOCK = 5;
const START_POINTS = 500;

async function seed() {
  await db.collection("settings").doc("global").set({
    commissionEnabled: false, commissionRate: 0, freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 49,
  });
  await db.collection("coupons").add({ code: "SAVE10", discount: 10, active: true });
  await db.collection("products").doc(PRODUCT).set({
    name: "Razorpay Kettle", title: "Razorpay Kettle", sellingPrice: 1000, mrp: 1500, stock: START_STOCK, sales: 0,
    active: true, vendorId: VENDOR, vendorName: "Razorpay Traders",
  });
  await db.collection("products").doc(SCARCE).set({
    name: "Scarce Lamp", title: "Scarce Lamp", sellingPrice: 600, mrp: 900, stock: SCARCE_STOCK, sales: 0,
    active: true, vendorId: VENDOR, vendorName: "Razorpay Traders",
  });
  await ensureApprovedSellers(db);
}

type Intent = { orderId: string; amount: number; intent: DocumentData };
async function createIntent(uid: string, opts: { coupon?: boolean; points?: boolean; product?: string; qty?: number } = {}): Promise<Intent> {
  const res = await createOrderRoute(new Request("http://localhost/api/create-order", {
    method: "POST",
    headers: { authorization: `Bearer ${token(uid)}`, "content-type": "application/json" },
    body: JSON.stringify({
      customerName: "Test Buyer", phone: "9898989898", address: "1 Test Road",
      items: [{ id: opts.product ?? PRODUCT, qty: opts.qty ?? 1 }],
      ...(opts.coupon ? { couponCode: "SAVE10" } : {}),
      ...(opts.points ? { redeemPoints: true } : {}),
    }),
  }));
  const j = (await res.json()) as { id?: string; amount?: number; error?: string };
  if (!res.ok || !j.id) throw new Error(`create-order failed for ${uid}: ${res.status} ${JSON.stringify(j)}`);
  const intent = (await db.collection("paymentIntents").doc(j.id).get()).data();
  if (!intent) throw new Error(`payment intent not stored for ${j.id}`);
  return { orderId: j.id, amount: Number(j.amount), intent };
}

const product = async (id = PRODUCT) => (await db.collection("products").doc(id).get()).data() as { stock: number; sales: number };
const orderDoc = async (id: string): Promise<DocumentData | undefined> => (await db.collection("orders").doc(id).get()).data();
const intentDoc = async (id: string): Promise<DocumentData | undefined> => (await db.collection("paymentIntents").doc(id).get()).data();
const unmatched = async (paymentId: string): Promise<DocumentData | undefined> => (await db.collection("unmatchedPayments").doc(paymentId).get()).data();
const orderCount = async () => (await db.collection("orders").get()).size;
/** Audit actions recorded for one order, in no particular order. */
const auditActions = async (orderId: string): Promise<string[]> =>
  (await db.collection("audit_logs").where("targetId", "==", orderId).get()).docs.map((d) => String(d.data().action));
/** Admin "duplicate payment" alerts written by lib/onlineOrder#notifyDuplicateIntentPayment. */
const duplicateAlerts = async () =>
  (await db.collection("notifications").get()).docs.filter((d) => String(d.data().title).includes("Duplicate payment")).length;

async function main() {
  // ---- G. the startup guard itself (pure functions; no Firestore access) ----
  scenario("G");
  {
    const accepted = ["127.0.0.1:8080", "localhost:8080", "LOCALHOST:9099", "[::1]:8080", "127.0.0.1:1", "localhost:65535"];
    const rejected: (string | undefined)[] = [
      undefined, "", "   ", " 127.0.0.1:8080", "127.0.0.1:8080 ", "127.0.0.1", "localhost", "127.0.0.1:", ":8080",
      "127.0.0.1:0", "127.0.0.1:65536", "127.0.0.1:99999", "127.0.0.1:80a", "::1:8080", "[::1]", "[::1]8080",
      "http://127.0.0.1:8080", "127.0.0.1:8080/path", "user@127.0.0.1:8080", "127.0.0.1:8080?x=1", "127.0.0.1:8080#f",
      "firestore.googleapis.com:443", "10.0.0.5:8080", "192.168.1.10:8080", "0.0.0.0:8080", "127.0.0.2:8080",
      "localhost.evil.com:8080", "127.0.0.1.nip.io:8080", "[2001:db8::1]:8080", "[::ffff:127.0.0.1]:8080", "[::]:8080",
    ];
    const wronglyRejected = accepted.filter((v) => !checkEmulatorHost(v).ok);
    const wronglyAccepted = rejected.filter((v) => checkEmulatorHost(v).ok);
    record(`G1 emulator-host guard accepts only loopback host:port (${accepted.length} accepted, ${rejected.length} remote/malformed rejected)`,
      wronglyRejected.length === 0 && wronglyAccepted.length === 0,
      `wrongly rejected=${JSON.stringify(wronglyRejected)} wrongly accepted=${JSON.stringify(wronglyAccepted)}`);

    const projectOk = [{}, { GCLOUD_PROJECT: PROJECT_ID }, { GCLOUD_PROJECT: PROJECT_ID, GOOGLE_CLOUD_PROJECT: PROJECT_ID },
      { FIREBASE_CONFIG: JSON.stringify({ projectId: PROJECT_ID }) }];
    const projectBad = [{ GCLOUD_PROJECT: "yogi-mart-prod" }, { GCLOUD_PROJECT: "demo-other" }, { GOOGLE_CLOUD_PROJECT: "yogi-mart-prod" },
      { NEXT_PUBLIC_FIREBASE_PROJECT_ID: "yogi-mart-prod" }, { FIREBASE_CONFIG: JSON.stringify({ projectId: "yogi-mart-prod" }) },
      { FIREBASE_CONFIG: "{not json" }];
    record(`G2 project guard: only ${PROJECT_ID} (or unset) is accepted from GCLOUD_PROJECT / GOOGLE_CLOUD_PROJECT / NEXT_PUBLIC_FIREBASE_PROJECT_ID / FIREBASE_CONFIG`,
      projectOk.every((e) => checkProjectEnv(e).ok) && projectBad.every((e) => !checkProjectEnv(e).ok),
      `ok=${projectOk.filter((e) => checkProjectEnv(e).ok).length}/${projectOk.length} refused=${projectBad.filter((e) => !checkProjectEnv(e).ok).length}/${projectBad.length}`);
    record(`G3 this run passed the guard: FIRESTORE_EMULATOR_HOST is loopback and the project is ${PROJECT_ID}`,
      checkEmulatorHost(process.env.FIRESTORE_EMULATOR_HOST).ok && process.env.GCLOUD_PROJECT === PROJECT_ID,
      `host=${process.env.FIRESTORE_EMULATOR_HOST} project=${process.env.GCLOUD_PROJECT}`);
  }

  scenario("setup");
  await clearAll();
  await seed();

  // ======================= F. POST /api/finalize-online-order =======================

  // ---- F1. authentication and request validation ----
  scenario("F1");
  {
    const before = { orders: await orderCount(), api: apiCalls() };
    const noAuth = await finalize(null, finalizeBody("order_x", "pay_x"));
    const badToken = await finalizeRoute(new Request("http://localhost/api/finalize-online-order", {
      method: "POST", headers: { authorization: "Bearer not-a-valid-token", "content-type": "application/json" },
      body: JSON.stringify(finalizeBody("order_x", "pay_x")),
    })).then(callJson);
    const badJson = await finalize("buyer_f1", null, "{not json");
    const missing = await finalize("buyer_f1", { razorpay_order_id: "order_x", razorpay_payment_id: "pay_x" });
    const wrongTypes = await finalize("buyer_f1", { razorpay_order_id: 1, razorpay_payment_id: ["pay_x"], razorpay_signature: {} });
    record("F1 auth/validation: no token 401; invalid token 401; non-JSON body 400; missing signature 400; non-string ids 400 — no Razorpay call, no order",
      noAuth.status === 401 && badToken.status === 401 && badJson.status === 400 && missing.status === 400 && wrongTypes.status === 400 &&
        (await orderCount()) === before.orders && apiCalls() === before.api,
      `${noAuth.status}/${badToken.status}/${badJson.status}/${missing.status}/${wrongTypes.status}`);
  }

  // ---- F2. invalid signature ----
  scenario("F2");
  const U1 = "buyer_f_main";
  const i1 = await createIntent(U1);
  capture("pay_F1", i1.orderId, i1.amount);
  {
    const p0 = await product();
    const api0 = apiCalls();
    const forged = await finalize(U1, finalizeBody(i1.orderId, "pay_F1", checkoutSignature(i1.orderId, "pay_F1", "some_other_secret")));
    const tampered = await finalize(U1, finalizeBody(i1.orderId, "pay_F1", checkoutSignature(i1.orderId, "pay_F1_other")));
    const p1 = await product();
    record("F2 invalid signature (wrong secret / signature for another payment) -> 400 \"Invalid Signature\", ZERO Razorpay API calls, no order, stock and intent untouched",
      forged.status === 400 && forged.body.error === "Invalid Signature" && tampered.status === 400 &&
        apiCalls() === api0 && !(await orderDoc(onlineOrderIdFor("pay_F1"))) && p1.stock === p0.stock &&
        !(await intentDoc(i1.orderId))?.finalizedPaymentId,
      `${forged.status} ${forged.body.error} api calls ${api0}->${apiCalls()}`);
  }

  // ---- F3. valid captured payment ----
  scenario("F3");
  {
    const p0 = await product();
    // Verification must consult Razorpay for BOTH the payment and the order
    // (status/order_id/amount come from the payment, verifiedUid/expectedAmount
    // from the order notes). How many SDK calls that takes is not a contract,
    // so each is required at least once rather than an exact total.
    const paymentsFetch0 = control.calls.paymentsFetch;
    const ordersFetch0 = control.calls.ordersFetch;
    const r = await finalize(U1, finalizeBody(i1.orderId, "pay_F1"));
    const p1 = await product();
    const o = await orderDoc(onlineOrderIdFor("pay_F1"));
    const intent = await intentDoc(i1.orderId);
    const placed = sentFor(onlineOrderIdFor("pay_F1"), "placed");
    record("F3 valid captured payment -> 200 { orderId, alreadyPlaced:false }; order written from the stored intent (Paid, ONLINE, browser, amount = captured); stock -1 / sales +1; intent.finalizedPaymentId set; verification consulted Razorpay for the payment AND the order",
      r.status === 200 && r.body.success === true && r.body.alreadyPlaced === false && r.body.orderId === onlineOrderIdFor("pay_F1") &&
        o?.userId === U1 && o?.paymentStatus === "Paid" && o?.paymentMethod === "ONLINE" && o?.finalizedBy === "browser" &&
        o?.razorpayOrderId === i1.orderId && Number(o?.finalTotal) === i1.amount / 100 &&
        p1.stock === p0.stock - 1 && p1.sales === p0.sales + 1 && intent?.finalizedPaymentId === "pay_F1" &&
        control.calls.paymentsFetch > paymentsFetch0 && control.calls.ordersFetch > ordersFetch0,
      `${r.status} ${JSON.stringify(r.body).slice(0, 90)} stock ${p0.stock}->${p1.stock} payments.fetch +${control.calls.paymentsFetch - paymentsFetch0} orders.fetch +${control.calls.ordersFetch - ordersFetch0}`);
    record("F3b exactly ONE confirmation email, sent only AFTER the order document existed, to the intent's email",
      placed.length === 1 && placed[0].orderExisted === true && placed[0].to === `${U1}@example.com`,
      `placed=${placed.length} existedAtSend=${placed[0]?.orderExisted}`);
  }

  // ---- F4. payment not captured ----
  scenario("F4");
  {
    const U = "buyer_f_authorized";
    const i = await createIntent(U);
    capture("pay_F4", i.orderId, i.amount, "authorized");
    const p0 = await product();
    const r = await finalize(U, finalizeBody(i.orderId, "pay_F4"));
    record("F4 payment only 'authorized' (not captured) -> 400, no order, no stock change, no email, intent not finalized",
      r.status === 400 && r.body.error === "Payment was not captured" && !(await orderDoc(onlineOrderIdFor("pay_F4"))) &&
        (await product()).stock === p0.stock && sentFor(onlineOrderIdFor("pay_F4"), "placed").length === 0 &&
        !(await intentDoc(i.orderId))?.finalizedPaymentId,
      `${r.status} ${r.body.error}`);
  }

  // ---- F5. wrong order / wrong user / wrong amount ----
  scenario("F5");
  {
    const U = "buyer_f_wrong";
    const iA = await createIntent(U);
    const iB = await createIntent(U);
    const p0 = await product();
    const sent0 = sent.length;

    capture("pay_F5a", iB.orderId, iB.amount); // payment belongs to order B …
    const wrongOrder = await finalize(U, finalizeBody(iA.orderId, "pay_F5a")); // … but is presented (validly signed) for order A
    record("F5a payment that belongs to ANOTHER Razorpay order (validly signed for this one) -> 400 \"Payment does not belong to this order\"",
      wrongOrder.status === 400 && wrongOrder.body.error === "Payment does not belong to this order", `${wrongOrder.status} ${wrongOrder.body.error}`);

    capture("pay_F5b", iA.orderId, iA.amount);
    const wrongUser = await finalize("buyer_f_intruder", finalizeBody(iA.orderId, "pay_F5b"));
    record("F5b another signed-in user presents a valid, captured payment of this buyer -> 400 \"does not belong to your account\"",
      wrongUser.status === 400 && /does not belong to your account/.test(String(wrongUser.body.error)), `${wrongUser.status} ${wrongUser.body.error}`);

    capture("pay_F5c", iA.orderId, iA.amount + 100);
    const wrongAmount = await finalize(U, finalizeBody(iA.orderId, "pay_F5c"));
    record("F5c captured amount differs from the order's expectedAmount -> 400 \"Payment amount does not match the order\"",
      wrongAmount.status === 400 && wrongAmount.body.error === "Payment amount does not match the order", `${wrongAmount.status} ${wrongAmount.body.error}`);

    record("F5d none of the refused payments wrote an order, moved stock, finalized an intent or sent an email",
      !(await orderDoc("pay_F5a")) && !(await orderDoc("pay_F5b")) && !(await orderDoc("pay_F5c")) &&
        (await product()).stock === p0.stock && !(await intentDoc(iA.orderId))?.finalizedPaymentId &&
        !(await intentDoc(iB.orderId))?.finalizedPaymentId && sent.length === sent0);
  }

  // ---- F6. missing intent / intent of another account ----
  scenario("F6");
  {
    const U = "buyer_f_nointent";
    // A Razorpay order with no stored payment intent (e.g. the intent write was lost).
    const ghost: RzpOrder = { id: "order_GHOST1", amount: 110000, currency: "INR", notes: { verifiedUid: U, expectedAmount: "110000" }, status: "paid" };
    rzpOrders.set(ghost.id, ghost);
    capture("pay_F6a", ghost.id, 110000);
    const r = await finalize(U, finalizeBody(ghost.id, "pay_F6a"));
    const um = await unmatched("pay_F6a");
    record("F6a captured payment with NO payment intent -> 409 (\"your payment is safe\"), recorded in unmatchedPayments (browser source), no order",
      r.status === 409 && /payment is safe/.test(String(r.body.error)) && um?.reason === "no matching paymentIntent" &&
        um?.source === "browser" && !(await orderDoc("pay_F6a")),
      `${r.status} reason=${um?.reason}`);

    // An intent owned by another account, where the Razorpay order carries no
    // verifiedUid note (orders created before that note existed), so the
    // Razorpay-side ownership check cannot catch it — the intent check must.
    const owner = "buyer_f_owner";
    const i = await createIntent(owner);
    delete rzpOrders.get(i.orderId)!.notes.verifiedUid;
    capture("pay_F6b", i.orderId, i.amount);
    const p0 = await product();
    const r2 = await finalize("buyer_f_other", finalizeBody(i.orderId, "pay_F6b"));
    const um2 = await unmatched("pay_F6b");
    record("F6b intent belongs to a DIFFERENT account -> 404, recorded in unmatchedPayments against the intent owner, no order / stock change",
      r2.status === 404 && um2?.reason === "payment intent belongs to a different account" && um2?.uid === owner &&
        !(await orderDoc("pay_F6b")) && (await product()).stock === p0.stock,
      `${r2.status} reason=${um2?.reason}`);
  }

  // ---- F7. duplicate finalization of the same payment ----
  scenario("F7");
  {
    const p0 = await product();
    const api0 = apiCalls();
    const again = await finalize(U1, finalizeBody(i1.orderId, "pay_F1"));
    const third = await finalize(U1, finalizeBody(i1.orderId, "pay_F1"));
    const p1 = await product();
    record("F7 the same payment finalized again (double callback / refresh) -> 200 alreadyPlaced:true, same orderId, NO Razorpay call, no stock change, still ONE email",
      again.status === 200 && again.body.alreadyPlaced === true && again.body.orderId === onlineOrderIdFor("pay_F1") &&
        third.status === 200 && third.body.alreadyPlaced === true && apiCalls() === api0 && p1.stock === p0.stock && p1.sales === p0.sales &&
        sentFor(onlineOrderIdFor("pay_F1"), "placed").length === 1,
      `${again.status}/${third.status} api ${api0}->${apiCalls()} stock ${p0.stock}->${p1.stock}`);
    const nosy = await finalize("buyer_f_nosy", finalizeBody(i1.orderId, "pay_F1"));
    record("F7b another user replaying an already-placed payment -> 404 \"Order not found.\" (no order details leak)",
      nosy.status === 404 && nosy.body.orderId === undefined && nosy.body.error === "Order not found.", `${nosy.status}`);
  }

  // ---- F8. a second payment against an already-finalized intent ----
  scenario("F8");
  {
    const p0 = await product();
    const sent0 = sent.length;
    const alerts0 = await duplicateAlerts();
    const original0 = await orderDoc(onlineOrderIdFor("pay_F1"));
    capture("pay_F1_second", i1.orderId, i1.amount);
    const r = await finalize(U1, finalizeBody(i1.orderId, "pay_F1_second"));
    const dup = await orderDoc(onlineOrderIdFor("pay_F1_second"));
    const original1 = await orderDoc(onlineOrderIdFor("pay_F1"));
    const intent = await intentDoc(i1.orderId);
    const p1 = await product();
    record("F8a second captured payment on the SAME intent is recorded as an INERT duplicate: Cancelled, Paid, refund Required for the full captured amount, needsReview, duplicateIntentPayment = first payment, no items/vendors",
      r.status === 200 && dup?.duplicateIntentPayment === "pay_F1" && dup?.status === "Cancelled" && dup?.paymentStatus === "Paid" &&
        dup?.needsReview === true && dup?.refundStatus === "Required" && Number(dup?.refundAmountDue) === i1.amount / 100 &&
        Array.isArray(dup?.items) && dup.items.length === 0 && Array.isArray(dup?.vendorIds) && dup.vendorIds.length === 0,
      `${r.status} dup=${JSON.stringify({ status: dup?.status, refundStatus: dup?.refundStatus, due: dup?.refundAmountDue, of: dup?.duplicateIntentPayment })}`);
    record("F8b the intent stays finalized by the FIRST payment and the original order is untouched",
      intent?.finalizedPaymentId === "pay_F1" && JSON.stringify(original1) === JSON.stringify(original0),
      `finalizedPaymentId=${intent?.finalizedPaymentId}`);
    record("F8c no second sale: stock and sales unchanged",
      p1.stock === p0.stock && p1.sales === p0.sales, `stock ${p0.stock}->${p1.stock} sales ${p0.sales}->${p1.sales}`);
    record("F8d no confirmation email for the duplicate and no second one for the original; exactly ONE admin 'Duplicate payment' alert",
      sentFor(onlineOrderIdFor("pay_F1_second"), "placed").length === 0 && sentFor(onlineOrderIdFor("pay_F1"), "placed").length === 1 &&
        sent.length === sent0 && (await duplicateAlerts()) === alerts0 + 1,
      `emails +${sent.length - sent0}, duplicate alerts ${alerts0}->${await duplicateAlerts()}`);
    record("F8e CURRENT API CONTRACT: response is { alreadyPlaced: true, orderId: <the inert duplicate record id> } (not the original order id)",
      r.body.success === true && r.body.alreadyPlaced === true && r.body.orderId === onlineOrderIdFor("pay_F1_second"),
      JSON.stringify(r.body));
    observe("F8: for a second payment on a finalized intent the route answers { alreadyPlaced: true, orderId: <the inert duplicate record> } (asserted in F8e), so the checkout page (app/checkout/page.tsx, finalize handler) redirects the buyer to /orders/<duplicate>?placed=already — a Cancelled, item-less record — rather than to their real order (pay_F1). Money is safe (refund Required, needsReview, admin alert); this is a UX/clarity issue, not a money bug. The checkout page itself is not exercised by this suite.");
  }

  // ---- F9. coupon + reward points consumed exactly once ----
  scenario("F9");
  {
    const U = "buyer_f_rewards";
    await db.collection("users").doc(U).set({ rewardPoints: START_POINTS, rewardsEligibleAt: Timestamp.now(), rewardsEligibleOrderId: "o_prev" });
    const i = await createIntent(U, { coupon: true, points: true });
    const rewardValue = Number(i.intent.pricing?.rewardValue);
    const hold0 = (await db.collection("pointsHolds").doc(U).get()).data();
    capture("pay_F9", i.orderId, i.amount);
    const r = await finalize(U, finalizeBody(i.orderId, "pay_F9"));
    const after = async () => ({
      points: Number((await db.collection("users").doc(U).get()).data()?.rewardPoints),
      redemptions: (await db.collection("couponRedemptions").where("userId", "==", U).get()).size,
      ledger: (await db.collection("rewardTransactions").where("userId", "==", U).get()).size,
      hold: (await db.collection("pointsHolds").doc(U).get()).exists,
    });
    const a1 = await after();
    const again = await finalize(U, finalizeBody(i.orderId, "pay_F9"));
    const a2 = await after();
    record("F9 coupon + reward points: intent priced with both (points HELD at create-order); finalize consumes the hold, deducts the points ONCE, claims the coupon ONCE; a repeat finalize changes nothing",
      i.intent.couponCode === "SAVE10" && rewardValue > 0 && hold0?.razorpayOrderId === i.orderId &&
        r.status === 200 && r.body.alreadyPlaced === false && a1.points === START_POINTS - rewardValue && a1.redemptions === 1 &&
        a1.ledger === 1 && a1.hold === false && again.body.alreadyPlaced === true && JSON.stringify(a2) === JSON.stringify(a1),
      `rewardValue=${rewardValue} points ${START_POINTS}->${a1.points}->${a2.points} redemptions=${a1.redemptions}/${a2.redemptions} ledger=${a1.ledger} hold=${a1.hold}`);

    // F8 on an intent that DOES carry a coupon and reward points: a second
    // captured payment must not claim the coupon or spend the points again.
    const p0 = await product();
    const sent0 = sent.length;
    capture("pay_F9_second", i.orderId, i.amount);
    const dupR = await finalize(U, finalizeBody(i.orderId, "pay_F9_second"));
    const a3 = await after();
    const dup = await orderDoc(onlineOrderIdFor("pay_F9_second"));
    const p1 = await product();
    record("F8f second payment on a coupon + points intent -> inert duplicate; points, coupon redemptions, reward ledger and hold exactly as after the first payment; stock unchanged; no email; finalizedPaymentId still the first",
      dupR.status === 200 && dupR.body.alreadyPlaced === true && dupR.body.orderId === onlineOrderIdFor("pay_F9_second") &&
        dup?.duplicateIntentPayment === "pay_F9" && JSON.stringify(a3) === JSON.stringify(a1) &&
        p1.stock === p0.stock && p1.sales === p0.sales && sent.length === sent0 &&
        (await intentDoc(i.orderId))?.finalizedPaymentId === "pay_F9",
      `points ${a1.points}->${a3.points} redemptions ${a1.redemptions}->${a3.redemptions} ledger ${a1.ledger}->${a3.ledger} stock ${p0.stock}->${p1.stock}`);
  }

  // ---- F10. stock shortfall at finalisation (paid order is kept, flagged for review) ----
  scenario("F10");
  {
    const U = "buyer_f_shortfall";
    const i = await createIntent(U, { product: SCARCE, qty: 2 });
    // Someone else bought most of the stock between pricing and capture.
    await db.collection("products").doc(SCARCE).update({ stock: 1 });
    capture("pay_F10", i.orderId, i.amount);
    const r = await finalize(U, finalizeBody(i.orderId, "pay_F10"));
    const o = await orderDoc(onlineOrderIdFor("pay_F10"));
    const p = await product(SCARCE);
    const sf = (o?.stockShortfall ?? [])[0];
    record("F10 stock ran out between pricing and capture -> order still created (money was captured) with needsReview + stockShortfall {wanted 2, available 1}; only the 1 available unit taken; stock never negative",
      r.status === 200 && r.body.alreadyPlaced === false && o?.needsReview === true && sf?.wanted === 2 && sf?.available === 1 &&
        o?.stockDeductedQty?.[SCARCE] === 1 && p.stock === 0 && p.sales === 1,
      `${r.status} shortfall=${JSON.stringify(sf)} stock=${p.stock} sales=${p.sales}`);
  }

  // ---- F11. transaction failure: nothing half-written, no email; a retry recovers ----
  scenario("F11");
  {
    const U = "buyer_f_txfail";
    const i = await createIntent(U);
    capture("pay_F11", i.orderId, i.amount);
    const p0 = await product();
    const sent0 = sent.length;
    // Harness-level fault injection (no application change). Every transaction
    // started while the wrapper is installed is observed (the document paths
    // it reads); exactly ONE is failed: the first one that is THIS payment's
    // order-finalization transaction — it reads both orders/pay_F11 and this
    // intent's paymentIntents document, and no orderEmails ledger document.
    // It runs its body in full and then throws before commit, so every write
    // it staged is discarded. The wrapper stays installed through F11b so the
    // later email-ledger transaction (which ALSO reads orders/pay_F11) is
    // observed passing through untouched.
    const orderPath = `orders/${onlineOrderIdFor("pay_F11")}`;
    const intentPath = `paymentIntents/${i.orderId}`;
    const isOrderFinalization = (paths: string[]) =>
      paths.includes(orderPath) && paths.includes(intentPath) && !paths.some((p) => p.startsWith("orderEmails/"));
    const isEmailLedger = (paths: string[]) => paths.some((p) => p.startsWith(`orderEmails/${onlineOrderIdFor("pay_F11")}_`));
    const observed: { paths: string[]; injected: boolean }[] = [];
    let injectionsLeft = 1;
    let injected = 0;
    const realRunTransaction = db.runTransaction;
    db.runTransaction = <T,>(fn: (tx: Transaction) => Promise<T>, options?: Parameters<typeof realRunTransaction>[1]) =>
      realRunTransaction.call(db, async (tx: Transaction) => {
        const entry = { paths: [] as string[], injected: false };
        observed.push(entry);
        const realGet = tx.get.bind(tx);
        tx.get = ((ref: { path?: string }) => {
          entry.paths.push(String(ref?.path ?? ""));
          return realGet(ref as Parameters<typeof realGet>[0]);
        }) as unknown as typeof tx.get;
        const out = await fn(tx);
        if (injectionsLeft > 0 && isOrderFinalization(entry.paths)) {
          injectionsLeft--;
          injected++;
          entry.injected = true;
          throw new Error("INJECTED_TRANSACTION_FAILURE");
        }
        return out;
      }, options) as Promise<T>;
    let r: Awaited<ReturnType<typeof finalize>>;
    let retry: Awaited<ReturnType<typeof finalize>>;
    let afterFailure: { stock: number; sales: number; order: boolean; finalized: unknown; emails: number; coupons: number; points: number };
    try {
      r = await finalize(U, finalizeBody(i.orderId, "pay_F11"));
      const p1 = await product();
      afterFailure = {
        stock: p1.stock, sales: p1.sales,
        order: !!(await orderDoc(onlineOrderIdFor("pay_F11"))),
        finalized: (await intentDoc(i.orderId))?.finalizedPaymentId,
        emails: sent.length - sent0,
        coupons: (await db.collection("couponRedemptions").where("userId", "==", U).get()).size,
        points: (await db.collection("rewardTransactions").where("userId", "==", U).get()).size,
      };
      retry = await finalize(U, finalizeBody(i.orderId, "pay_F11"));
    } finally {
      db.runTransaction = realRunTransaction;
    }
    record("F11 the order-finalization transaction fails -> 500 \"We're confirming your payment… do not pay again\"; NO order, stock/sales, intent, coupon or points change; NO email",
      r.status === 500 && /do not pay again/.test(String(r.body.error)) && !afterFailure.order &&
        afterFailure.stock === p0.stock && afterFailure.sales === p0.sales && !afterFailure.finalized &&
        afterFailure.emails === 0 && afterFailure.coupons === 0 && afterFailure.points === 0,
      `${r.status} ${r.body.error} ${JSON.stringify(afterFailure)}`);
    const finalizationTxs = observed.filter((t) => isOrderFinalization(t.paths));
    const ledgerTxs = observed.filter((t) => isEmailLedger(t.paths));
    record("F11a injection precision: EXACTLY ONE transaction failed (injected === 1), and it was the order-finalization transaction; the same transaction ran again for F11b without injection",
      injected === 1 && observed.filter((t) => t.injected).length === 1 && observed.find((t) => t.injected) === finalizationTxs[0] &&
        finalizationTxs.length === 2 && finalizationTxs[1].injected === false,
      `injected=${injected} observed=${observed.length} finalization=${finalizationTxs.length}`);
    record("F11c the email-ledger transaction was observed and NOT intercepted — even though it also reads orders/pay_F11 (which the old 'any orders/ read' rule would have failed)",
      ledgerTxs.length >= 1 && ledgerTxs.every((t) => !t.injected) && ledgerTxs.every((t) => t.paths.includes(orderPath)),
      `ledger txs=${ledgerTxs.length} paths=${JSON.stringify(ledgerTxs[0]?.paths)}`);
    record("F11b after the failure the same callback succeeds normally (one order, stock -1, intent finalized, one email)",
      retry.status === 200 && retry.body.alreadyPlaced === false && (await product()).stock === p0.stock - 1 &&
        (await intentDoc(i.orderId))?.finalizedPaymentId === "pay_F11" && sentFor(onlineOrderIdFor("pay_F11"), "placed").length === 1,
      `${retry.status}`);
  }

  // ========================= W. POST /api/razorpay/webhook =========================

  // ---- W1. missing webhook secret ----
  scenario("W1");
  {
    const n0 = await orderCount();
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
    let r: Awaited<ReturnType<typeof webhook>>;
    try {
      r = await webhook(capturedEvent("pay_W1", "order_none", 100));
    } finally {
      process.env.RAZORPAY_WEBHOOK_SECRET = WEBHOOK_SECRET;
    }
    record("W1 RAZORPAY_WEBHOOK_SECRET not configured -> 503 \"Webhook not configured.\", nothing written",
      r.status === 503 && r.body.error === "Webhook not configured." && (await orderCount()) === n0 && !(await unmatched("pay_W1")),
      `${r.status} ${r.body.error}`);
  }

  // ---- W2. signature and payload validation ----
  scenario("W2");
  {
    const n0 = await orderCount();
    const api0 = apiCalls();
    const payload = capturedEvent("pay_W2", "order_none", 100);
    const noHeader = await webhook(payload, { signature: null });
    const wrongSecret = await webhook(payload, { signature: webhookSignature(JSON.stringify(payload), "whsec_wrong") });
    const raw = JSON.stringify(payload);
    const reserialised = await webhook(payload, { raw: JSON.stringify(payload, null, 2), signature: webhookSignature(raw) });
    const badJson = await webhook(null, { raw: "{not json" });
    const malformed = await webhook({ event: "payment.captured", payload: { payment: { entity: { id: "pay_W2m", amount: 100 } } } });
    record("W2 no signature 400; wrong secret 400; body changed after signing 400; validly signed non-JSON 400 \"Invalid payload.\"; captured event without order_id 400 \"Malformed payment entity.\" — nothing written, no Razorpay call",
      noHeader.status === 400 && wrongSecret.status === 400 && reserialised.status === 400 && badJson.status === 400 &&
        badJson.body.error === "Invalid payload." && malformed.status === 400 && malformed.body.error === "Malformed payment entity." &&
        (await orderCount()) === n0 && apiCalls() === api0 && !(await unmatched("pay_W2")),
      `${noHeader.status}/${wrongSecret.status}/${reserialised.status}/${badJson.status}/${malformed.status}`);
  }

  // ---- W3. other events are acknowledged and ignored ----
  scenario("W3");
  {
    const n0 = await orderCount();
    const r = await webhook({ event: "payment.authorized", payload: { payment: { entity: { id: "pay_W3", order_id: "order_x", amount: 100 } } } });
    record("W3 a non-handled event (payment.authorized) -> 200 { received, ignored: 'payment.authorized' }, nothing written",
      r.status === 200 && r.body.ignored === "payment.authorized" && (await orderCount()) === n0, `${r.status} ${JSON.stringify(r.body)}`);
  }

  // ---- W4. payment.captured creates the order (browser never came back) ----
  scenario("W4");
  const UW = "buyer_w_main";
  const iW = await createIntent(UW);
  {
    const p0 = await product();
    const api0 = apiCalls();
    const r = await webhook(capturedEvent("pay_W4", iW.orderId, iW.amount));
    const o = await orderDoc(onlineOrderIdFor("pay_W4"));
    const p1 = await product();
    const placed = sentFor(onlineOrderIdFor("pay_W4"), "placed");
    record("W4 payment.captured with a matching intent -> 200 { orderId, alreadyPlaced:false }; order finalizedBy 'webhook'; stock -1; intent finalized; ZERO Razorpay API calls (signed payload is trusted)",
      r.status === 200 && r.body.received === true && r.body.alreadyPlaced === false && r.body.orderId === onlineOrderIdFor("pay_W4") &&
        o?.finalizedBy === "webhook" && o?.userId === UW && o?.paymentStatus === "Paid" && p1.stock === p0.stock - 1 &&
        (await intentDoc(iW.orderId))?.finalizedPaymentId === "pay_W4" && apiCalls() === api0,
      `${r.status} ${JSON.stringify(r.body)}`);
    record("W4b webhook-created order gets exactly ONE confirmation email, after the order exists",
      placed.length === 1 && placed[0].orderExisted === true, `placed=${placed.length}`);
  }

  // ---- W5. idempotency: repeated delivery, and browser + webhook in either order ----
  scenario("W5");
  {
    const p0 = await product();
    const repeat = await webhook(capturedEvent("pay_W4", iW.orderId, iW.amount));
    capture("pay_W4", iW.orderId, iW.amount);
    const browserAfter = await finalize(UW, finalizeBody(iW.orderId, "pay_W4"));
    const p1 = await product();
    record("W5a the same payment.captured delivered again, then the browser callback arrives late -> both 200 alreadyPlaced:true; one order, no stock change, still one email",
      repeat.status === 200 && repeat.body.alreadyPlaced === true && browserAfter.status === 200 && browserAfter.body.alreadyPlaced === true &&
        browserAfter.body.orderId === onlineOrderIdFor("pay_W4") && p1.stock === p0.stock && p1.sales === p0.sales &&
        sentFor(onlineOrderIdFor("pay_W4"), "placed").length === 1,
      `${repeat.status}/${browserAfter.status}`);

    const U = "buyer_w_browser_first";
    const i = await createIntent(U);
    capture("pay_W5", i.orderId, i.amount);
    const q0 = await product();
    const first = await finalize(U, finalizeBody(i.orderId, "pay_W5"));
    const hook = await webhook(capturedEvent("pay_W5", i.orderId, i.amount));
    const q1 = await product();
    record("W5b browser callback FIRST, webhook second -> one order (finalizedBy browser), webhook answers alreadyPlaced:true, stock -1 once, one email",
      first.status === 200 && first.body.alreadyPlaced === false && hook.status === 200 && hook.body.alreadyPlaced === true &&
        (await orderDoc(onlineOrderIdFor("pay_W5")))?.finalizedBy === "browser" && q1.stock === q0.stock - 1 &&
        sentFor(onlineOrderIdFor("pay_W5"), "placed").length === 1,
      `${first.status}/${hook.status} stock ${q0.stock}->${q1.stock}`);
  }

  // ---- W6. unmatched / mismatched captured payments are recorded, never ordered ----
  scenario("W6");
  {
    const n0 = await orderCount();
    const none = await webhook(capturedEvent("pay_W6a", "order_NOINTENT", 50000));
    const um = await unmatched("pay_W6a");
    record("W6a payment.captured with no intent -> 200 { unmatched:true } (no retry storm), recorded (webhook source), no order",
      none.status === 200 && none.body.unmatched === true && um?.reason === "no matching paymentIntent" && um?.source === "webhook" &&
        (await orderCount()) === n0,
      `${none.status} ${JSON.stringify(none.body)}`);

    const U = "buyer_w_mismatch";
    const i = await createIntent(U);
    const p0 = await product();
    const mismatch = await webhook(capturedEvent("pay_W6b", i.orderId, i.amount - 100));
    const um2 = await unmatched("pay_W6b");
    record("W6b captured amount differs from the priced intent -> 200 { mismatch:true }, recorded with expected amount + owner, NO order, stock and intent untouched",
      mismatch.status === 200 && mismatch.body.mismatch === true && um2?.reason === "captured amount does not match the priced intent" &&
        um2?.expectedAmountPaise === i.amount && um2?.uid === U && !(await orderDoc("pay_W6b")) && (await product()).stock === p0.stock &&
        !(await intentDoc(i.orderId))?.finalizedPaymentId,
      `${mismatch.status} ${JSON.stringify(mismatch.body)}`);
  }

  // ---- W7. refund events ----
  scenario("W7");
  {
    const seedRefundPending = (orderId: string, refundId: string) =>
      db.collection("orders").doc(orderId).set({
        userId: "buyer_w_refund", userEmail: "buyer_w_refund@example.com", customerName: "Refund Buyer",
        razorpayPaymentId: orderId, razorpayOrderId: `order_${orderId}`, paymentMethod: "ONLINE", paymentStatus: "Paid",
        status: "Cancelled", finalTotal: 700, total: 700, items: [], vendorIds: [],
        refundStatus: "Processing", refundAmountDue: 700, razorpayRefundId: refundId, refundProviderStatus: "pending",
      });
    const refundEvent = (event: string, id: string, paymentId: string, status: string) => ({
      event, payload: { refund: { entity: { id, amount: 70000, status, payment_id: paymentId, notes: { yomicoOrderId: paymentId } } } },
    });
    await seedRefundPending("pay_RF1", "rfnd_RF1");
    await seedRefundPending("pay_RF2", "rfnd_RF2");
    await seedRefundPending("pay_RF3", "rfnd_RF3");
    const refundApi0 = control.calls.paymentsRefund;

    const foreign = await webhook(refundEvent("refund.processed", "rfnd_FOREIGN", "pay_RF1", "processed"));
    const afterForeign = await orderDoc("pay_RF1");
    const processed = await webhook(refundEvent("refund.processed", "rfnd_RF1", "pay_RF1", "processed"));
    const o1 = await orderDoc("pay_RF1");
    record("W7a refund.processed for a YOMICO refund the order is waiting on -> 200, order Refunded (amount 700, transaction id set), one 'refunded' email; a foreign refund id changes nothing",
      foreign.status === 200 && afterForeign?.refundStatus === "Processing" &&
        processed.status === 200 && processed.body.refund === "refunded" && o1?.refundStatus === "Refunded" && o1?.refundedAmount === 700 &&
        o1?.refundTransactionId === "rfnd_RF1" && sentFor("pay_RF1", "refunded").length === 1,
      `foreign=${foreign.status}/${JSON.stringify(foreign.body)} processed=${processed.status}/${JSON.stringify(processed.body)}`);

    const audit1a = await auditActions("pay_RF1");
    const repeat = await webhook(refundEvent("refund.processed", "rfnd_RF1", "pay_RF1", "processed"));
    const o1b = await orderDoc("pay_RF1");
    const audit1b = await auditActions("pay_RF1");
    record("W7b the same refund.processed delivered again -> 200 'already'; status Refunded and amount 700 unchanged; refund id unchanged; no second 'refunded' email; no refund API call; no new audit entry",
      repeat.status === 200 && repeat.body.refund === "already" && o1b?.refundStatus === "Refunded" && o1b?.refundedAmount === 700 &&
        o1b?.refundTransactionId === "rfnd_RF1" && o1b?.razorpayRefundId === "rfnd_RF1" &&
        sentFor("pay_RF1", "refunded").length === 1 && control.calls.paymentsRefund === refundApi0 && audit1b.length === audit1a.length,
      `${repeat.status} ${JSON.stringify(repeat.body)} audit ${audit1a.length}->${audit1b.length}`);
    // KNOWN ISSUE, asserted so the suite cannot silently stop noticing it:
    // when the application is fixed (an ordinary retry of the SAME Razorpay
    // API refund should not raise a review flag, while a manual refund or a
    // different refund id still should), this check FAILS and must be
    // updated deliberately to expect needsReview to stay unset.
    record("W7b-KNOWN-ISSUE current behaviour: an ordinary retry of the same processed refund sets needsReview:true on the already-Refunded order (lib/refunds/orderRefund.ts applyRefundResultTx, refundStatus === 'Refunded' branch) — needsReview was not set before the retry",
      o1?.needsReview !== true && o1b?.needsReview === true,
      `needsReview before=${o1?.needsReview} after=${o1b?.needsReview}`);
    observe("W7b: a repeated, identical refund.processed delivery (Razorpay retries webhooks on any non-2xx/timeout) sets needsReview:true on an already-Refunded order (asserted as W7b-KNOWN-ISSUE). Harmless for money, but each retry raises a false admin review flag. A future fix should treat a retry of the same Razorpay API refund (refundTransactionId === refund.id, refundMethod 'razorpay_api') as a no-op, and keep the flag for a manual refund or a different refund id.");

    // ---- W7c. refund.failed, then the same refund.failed again ----
    const audit2a = await auditActions("pay_RF2");
    const failed = await webhook(refundEvent("refund.failed", "rfnd_RF2", "pay_RF2", "failed"));
    const o2 = await orderDoc("pay_RF2");
    const audit2b = await auditActions("pay_RF2");
    const failedAgain = await webhook(refundEvent("refund.failed", "rfnd_RF2", "pay_RF2", "failed"));
    const o2b = await orderDoc("pay_RF2");
    const audit2c = await auditActions("pay_RF2");
    const failedAudits = (a: string[]) => a.filter((x) => x === "order_refund_failed").length;
    record("W7c refund.failed -> 200, order refundStatus Failed with REFUND_FAILED error (retryable by admin), nothing refunded, no 'refunded' email, exactly ONE 'order_refund_failed' audit entry",
      failed.status === 200 && failed.body.refund === "failed" && o2?.refundStatus === "Failed" && o2?.refundLastError?.code === "REFUND_FAILED" &&
        !o2?.refundedAmount && sentFor("pay_RF2", "refunded").length === 0 &&
        audit2b.length === audit2a.length + 1 && failedAudits(audit2b) === failedAudits(audit2a) + 1,
      `${failed.status} ${JSON.stringify(failed.body)} audit ${JSON.stringify(audit2a)}->${JSON.stringify(audit2b)}`);
    record("W7c2 the same refund.failed delivered again -> 200, still Failed, nothing refunded, no email",
      failedAgain.status === 200 && o2b?.refundStatus === "Failed" && !o2b?.refundedAmount && sentFor("pay_RF2", "refunded").length === 0,
      `${failedAgain.status} ${JSON.stringify(failedAgain.body)}`);
    // Not idempotent today: asserted as current behaviour so a change is noticed.
    record("W7c-KNOWN-ISSUE current behaviour: the repeated refund.failed is re-applied — it writes a SECOND 'order_refund_failed' audit entry (no event/refund de-duplication)",
      audit2c.length === audit2b.length + 1 && failedAudits(audit2c) === failedAudits(audit2b) + 1,
      `audit entries ${audit2a.length} -> ${audit2b.length} (first) -> ${audit2c.length} (repeat); failed entries ${failedAudits(audit2a)}->${failedAudits(audit2b)}->${failedAudits(audit2c)}`);
    if (audit2c.length > audit2b.length) {
      observe(`W7c: a repeated refund.failed delivery is re-applied — audit_logs for the order went ${audit2b.length} -> ${audit2c.length} ('order_refund_failed' twice) and the Failed fields are re-stamped. No money effect; duplicate audit noise on every Razorpay retry.`);
    }

    // ---- W7d. refund.processed, then refund.failed for the SAME refund id ----
    const audit3a = await auditActions("pay_RF3");
    const ok3 = await webhook(refundEvent("refund.processed", "rfnd_RF3", "pay_RF3", "processed"));
    const o3 = await orderDoc("pay_RF3");
    const audit3b = await auditActions("pay_RF3");
    const late = await webhook(refundEvent("refund.failed", "rfnd_RF3", "pay_RF3", "failed"));
    const o3b = await orderDoc("pay_RF3");
    const audit3c = await auditActions("pay_RF3");
    record("W7d setup: refund.processed -> Refunded 700, one 'refunded' email, one 'order_refund_completed' audit entry",
      ok3.status === 200 && ok3.body.refund === "refunded" && o3?.refundStatus === "Refunded" && o3?.refundedAmount === 700 &&
        sentFor("pay_RF3", "refunded").length === 1 && audit3b.length === audit3a.length + 1 && audit3b.includes("order_refund_completed"),
      `${ok3.status} ${JSON.stringify(ok3.body)} audit ${JSON.stringify(audit3b)}`);
    record("W7d refund.failed arriving AFTER the same refund was processed -> 200 'already'; order stays Refunded with amount 700 (not reverted to Failed); no second email; no new audit entry",
      late.status === 200 && late.body.refund === "already" && o3b?.refundStatus === "Refunded" && o3b?.refundedAmount === 700 &&
        !o3b?.refundLastError && sentFor("pay_RF3", "refunded").length === 1 && audit3c.length === audit3b.length,
      `${late.status} ${JSON.stringify(late.body)} status=${o3b?.refundStatus} amount=${o3b?.refundedAmount} audit ${audit3b.length}->${audit3c.length}`);
    record("W7d-CURRENT-BEHAVIOUR the contradictory late refund.failed raises needsReview:true and overwrites refundProviderStatus to 'failed' on the Refunded order (silently: no audit entry, no admin notification)",
      o3?.needsReview !== true && o3b?.needsReview === true && o3?.refundProviderStatus === "processed" && o3b?.refundProviderStatus === "failed",
      `needsReview ${o3?.needsReview}->${o3b?.needsReview}, refundProviderStatus ${o3?.refundProviderStatus}->${o3b?.refundProviderStatus}`);
    observe(`W7d: refund.failed after refund.processed for the same refund id leaves the order Refunded (₹${o3b?.refundedAmount}) but sets needsReview:true and refundProviderStatus:'${o3b?.refundProviderStatus}' — the order now carries refundStatus 'Refunded' next to provider status 'failed', with no audit entry explaining the change. Flagging it is reasonable (Razorpay contradicted itself), but the record is internally inconsistent and the reason is not stored.`);
  }

  // ================================ I. invariants ================================
  scenario("I");
  {
    const p = await product();
    const s = await product(SCARCE);
    record("I1 inventory conserved: stock + sales unchanged for every product (scarce lamp: after the deliberate external stock change to 1)",
      p.stock + p.sales === START_STOCK && s.stock + s.sales === 1 && p.stock >= 0 && s.stock >= 0,
      `kettle ${p.stock}+${p.sales}, lamp ${s.stock}+${s.sales}`);

    const orders: Array<DocumentData & { id: string }> =
      (await db.collection("orders").get()).docs.map((d) => ({ ...d.data(), id: d.id }));
    const paymentOrders = orders.filter((o) => typeof o.razorpayPaymentId === "string" && !String(o.id).startsWith("pay_RF"));
    const byPayment = new Map<string, number>();
    for (const o of paymentOrders) byPayment.set(o.razorpayPaymentId, (byPayment.get(o.razorpayPaymentId) ?? 0) + 1);
    record("I2 one order record per payment, keyed by the payment id (onlineOrderIdFor), never two",
      paymentOrders.every((o) => o.id === onlineOrderIdFor(o.razorpayPaymentId)) && [...byPayment.values()].every((n) => n === 1),
      `${paymentOrders.length} payment orders`);

    const placed = sent.filter((x) => x.key.endsWith("/placed"));
    const perOrder = new Map<string, number>();
    for (const x of placed) perOrder.set(x.key, (perOrder.get(x.key) ?? 0) + 1);
    const normal = paymentOrders.filter((o) => !o.duplicateIntentPayment);
    record("I3 confirmation emails: exactly one per normal order, none for inert duplicates, every one sent after its order existed",
      [...perOrder.values()].every((n) => n === 1) && placed.every((x) => x.orderExisted) &&
        normal.every((o) => perOrder.get(`order-email/${o.id}/placed`) === 1) &&
        paymentOrders.filter((o) => o.duplicateIntentPayment).every((o) => !perOrder.has(`order-email/${o.id}/placed`)),
      `${placed.length} placed emails for ${normal.length} normal orders`);

    const intents = (await db.collection("paymentIntents").get()).docs.map((d) => d.data());
    const finalized = intents.filter((x) => x.finalizedPaymentId);
    let finalizedOk = true;
    for (const x of finalized) if (!(await orderDoc(onlineOrderIdFor(x.finalizedPaymentId)))) finalizedOk = false;
    record("I4 every finalized intent points at an existing order; ordersCreate calls == intents created; no refund API call",
      finalizedOk && control.calls.ordersCreate === intents.length && control.calls.paymentsRefund === 0,
      `${finalized.length}/${intents.length} intents finalized, ordersCreate=${control.calls.ordersCreate}`);

    record("I5 no request left this machine (Identity Toolkit faked in-process; Razorpay faked; emails in memory; Firestore emulator only)",
      externalCalls.length === 0, externalCalls.join(", "));
  }

  endScenario();
  setOrderEmailTransportForTests(null);

  const failed = results.filter((r) => !r.pass);
  console.log(`\n=================== SUMMARY  [${RUN_ID}] ===================`);
  console.log(`SCENARIO TIMINGS: ${timings.map((t) => `${t.scenario}=${t.ms}ms`).join(" ")}`);
  if (observations.length) {
    console.log("OBSERVATIONS (documented; the behaviours they describe are also asserted above):");
    for (const o of observations) console.log(`  - ${o}`);
  }
  console.log(`${results.length - failed.length}/${results.length} passed`);
  if (failed.length) {
    const contention = failed.filter((f) => f.emulatorContention).length;
    console.log(`FAILURES (${failed.length}; ${contention} with EMULATOR-CONTENTION, ${failed.length - contention} ordinary):`);
    for (const f of failed) console.log(`  - ${f.emulatorContention ? "[EMULATOR-CONTENTION] " : ""}${f.name} :: ${f.detail}`);
    process.exitCode = 1;
  } else {
    console.log("ALL RAZORPAY FINALIZE/WEBHOOK SCENARIOS PASSED");
  }
}

main()
  .catch((e) => {
    const message = e instanceof Error ? e.message : String(e);
    const kind = EMULATOR_TX_ERROR.test(message) || scenarioErrors.some((x) => EMULATOR_TX_ERROR.test(x)) ? " [EMULATOR-CONTENTION]" : "";
    console.error(`[${RUN_ID}] HARNESS ERROR${kind} in scenario ${currentScenario || "(none)"}:`, e);
    endScenario();
    process.exitCode = 3;
  })
  .finally(preserveEmulatorLog);
