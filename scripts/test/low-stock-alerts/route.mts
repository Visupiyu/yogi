/*
 * LOCAL-ONLY emulator regression harness — low-stock digest cron
 * (app/api/cron/low-stock-alerts).
 *
 * Proves: the endpoint is refused without CRON_SECRET configured, and with a
 * missing / wrong / malformed secret; an authorised run sends ONE in-app
 * notification per Approved seller with newly low / out-of-stock items, only
 * about that seller's own products and variants (archived excluded, other
 * sellers never mentioned, non-approved sellers skipped); re-running sends
 * nothing; Low -> Out alerts again; recovery resets so a later drop alerts
 * again; overlapping runs never double-notify; no product, stock or variant is
 * ever written; and the run's log line carries counts only.
 *
 * Run:
 *   npx firebase emulators:exec --only firestore --project demo-yomico-test \
 *     "npx tsx --tsconfig scripts/test/mobile-variant/tsconfig.harness.json scripts/test/low-stock-alerts/route.mts"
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
delete process.env.CRON_SECRET; // starts unconfigured, like production today

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { GET: cronGet, POST: cronPost } = await import("../../../app/api/cron/low-stock-alerts/route.ts");

const db = getAdminDb();
type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.info(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const COLLECTIONS = ["products", "vendors", "notifications", "lowStockAlertState"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const TEST_SECRET = `test-cron-${crypto.randomBytes(8).toString("hex")}`;
const A = "seller_lsd_a", B = "seller_lsd_b", P = "seller_lsd_pending";
async function run(auth: string | null, method: "GET" | "POST" = "GET") {
  const req = new Request("http://x/api/cron/low-stock-alerts", { method, headers: auth === null ? {} : { authorization: auth } });
  const res = await (method === "GET" ? cronGet : cronPost)(req);
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}
const ok = () => run(`Bearer ${TEST_SECRET}`);
async function notesFor(uid: string) {
  return (await db.collection("notifications").where("userId", "==", uid).get()).docs.map((d) => d.data() as any);
}
async function setStock(id: string, data: Record<string, unknown>) { await db.collection("products").doc(id).update(data); }
const tee = (m: number, l: number) => ({
  stock: m + l,
  variants: [
    { id: "m", attributes: { Color: "Black", Size: "M" }, stock: m, price: 0 },
    { id: "l", attributes: { Color: "Black", Size: "L" }, stock: l, price: 0 },
  ],
});
const LIVE = { approvalStatus: "approved", approved: true, active: true, minStock: 5, sellingPrice: 799, mrp: 999 };

try {
  await clearAll();
  const vendor = (uid: string, status = "Approved") => db.collection("vendors").add({ uid, email: `${uid}@example.com`, businessName: `Shop ${uid}`, status, kycStatus: status });
  await vendor(A); await vendor(B); await vendor(P, "Pending");
  const set = (id: string, data: Record<string, unknown>) => db.collection("products").doc(id).set({ ...LIVE, ...data });
  await set("a_lamp", { vendorId: A, title: "Lamp", stock: 3 });
  await set("a_mug", { vendorId: A, title: "Mug", stock: 50 });
  await set("a_tee", { vendorId: A, title: "Tee", ...tee(0, 40) });
  await set("a_old", { vendorId: A, title: "Old Archived", stock: 0, archived: true, active: false });
  await set("b_bowl", { vendorId: B, title: "Bowl", stock: 1 });
  await set("p_vase", { vendorId: P, title: "Vase", stock: 0 });
  const stockOf = async () => JSON.stringify((await db.collection("products").get()).docs.map((d) => [d.id, d.get("stock"), (d.get("variants") || []).map((v: any) => v.stock)]).sort());
  const productsBefore = JSON.stringify((await db.collection("products").get()).docs.map((d) => [d.id, d.data()]).sort());

  // ============ 1. Protection ============
  const unconfigured = await ok();
  process.env.CRON_SECRET = TEST_SECRET;
  const refused = [await run(null), await run("Bearer wrong-secret"), await run(TEST_SECRET), await run(`Basic ${TEST_SECRET}`), await run(`Bearer ${TEST_SECRET}x`)];
  record("1 refused without CRON_SECRET configured (fails closed), and with a missing / wrong / un-prefixed / Basic / extended secret — and nothing was sent",
    unconfigured.status === 401 && refused.every((r) => r.status === 401) && (await db.collection("notifications").get()).empty &&
    (await db.collection("lowStockAlertState").get()).empty, [unconfigured, ...refused].map((r) => r.status).join(","));

  // ============ 2. First digest ============
  const logs: string[] = [];
  const realLog = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
  let first: Awaited<ReturnType<typeof ok>>;
  try { first = await ok(); } finally { console.log = realLog; }
  const aNotes = await notesFor(A), bNotes = await notesFor(B);
  record("2 an authorised run: one notification for A and one for B; none for the Pending seller",
    first.status === 200 && aNotes.length === 1 && bNotes.length === 1 && (await notesFor(P)).length === 0 &&
    first.body.sellers === 2 && first.body.notified === 2 && first.body.newAlerts === 3, JSON.stringify(first.body));
  const a = aNotes[0];
  record("3 A's digest: Tee (Black / M) out of stock and Lamp low — not the Mug, the Tee's L, or the archived product; seller feed shape",
    a.title === "⚠️ 1 item out of stock, 1 item running low" &&
    a.message === "Tee (Black / M) is out of stock; Lamp has 3 left. Restock from Inventory → Low Stock Alerts." &&
    a.role === "seller" && a.type === "inventory" && a.read === false && a.createdAt && !/Mug|Archived|\(Black \/ L\)/.test(a.message), `${a.title} | ${a.message}`);
  record("4 seller isolation: B's digest names only B's product; A's names none of B's",
    bNotes[0].message.startsWith("Bowl has 1 left") && !/Bowl/.test(a.message) && !/Lamp|Tee/.test(bNotes[0].message));
  record("5 the run's log line carries counts only — no product names, stock or seller ids",
    logs.length === 1 && /"notified":2/.test(logs[0]) && !/Lamp|Tee|Bowl|seller_lsd/.test(logs[0]), logs.join(" | "));

  // ============ 6. No repeats ============
  await ok();
  await run(`Bearer ${TEST_SECRET}`, "POST");
  record("6 running again (GET, and the manual POST) sends nothing new", (await notesFor(A)).length === 1 && (await notesFor(B)).length === 1);

  // ============ 7. Low -> Out ============
  await setStock("a_lamp", { stock: 0 });
  const r7 = await ok();
  const a7 = (await notesFor(A)).sort((x, y) => x.createdAt.toMillis() - y.createdAt.toMillis());
  record("7 Lamp Low -> Out: a new digest about the Lamp only", r7.body.notified === 1 && a7.length === 2 && a7[1].message === "Lamp is out of stock. Restock from Inventory → Low Stock Alerts.", a7[1]?.message);

  // ============ 8. Recovery resets ============
  await setStock("a_lamp", { stock: 40 });
  const r8 = await ok();
  const state8 = (await db.collection("lowStockAlertState").doc(A).get()).data() as any;
  record("8 restocked above its level: no notification, and the Lamp leaves the alert state", r8.body.notified === 0 && (await notesFor(A)).length === 2 && !("a_lamp" in (state8?.items || {})) && state8?.items?.["a_tee:m"] === "out");
  await setStock("a_lamp", { stock: 4 });
  await ok();
  const a9 = await notesFor(A);
  record("9 …a later drop to low alerts again", a9.length === 3 && a9.some((n) => n.message === "Lamp has 4 left. Restock from Inventory → Low Stock Alerts."));

  // ============ 10. Overlapping runs ============
  await setStock("a_mug", { stock: 2 });
  await Promise.all([ok(), ok(), ok()]);
  const mugNotes = (await notesFor(A)).filter((n) => /Mug/.test(n.message));
  record("10 three overlapping runs after the Mug drops: exactly ONE notification about it", mugNotes.length === 1, `${mugNotes.length}`);

  // ============ 11. Read-only for products ============
  const productsNow = JSON.stringify((await db.collection("products").get()).docs.map((d) => [d.id, d.data()]).sort());
  const expectedChanges = ["a_lamp", "a_mug"]; // stock changed by THIS test only
  const before = new Map(JSON.parse(productsBefore)), now = new Map(JSON.parse(productsNow));
  record("11 the digest never wrote a product: everything except the test's own stock edits is byte-identical",
    [...before.keys()].every((id) => expectedChanges.includes(id as string) || JSON.stringify(before.get(id)) === JSON.stringify(now.get(id))) &&
    (await stockOf()).includes('"a_tee",40,[0,40]'));

  delete process.env.CRON_SECRET;
  const after = await ok();
  record("12 removing CRON_SECRET locks the endpoint again", after.status === 401);
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }
const failed = results.filter((r) => !r.pass);
console.info(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
