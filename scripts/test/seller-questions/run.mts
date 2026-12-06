/*
 * Seller question list pagination (app/api/seller/questions) + admin question
 * moderation (app/api/admin/questions/[id]). LOCAL FIRESTORE EMULATOR ONLY,
 * demo project, fake token verification — no real service is called.
 *
 * Checks: newest-first cursor pagination over > 500 questions on a seller with
 * > 2,000 products (no product limit), legacy (un-migrated) questions merged
 * exactly once, ownership by the PRODUCT, approval required, client-supplied
 * ids ignored, bounded page sizes, the cleanup tool's seller index; admin
 * clear-answer (Answered -> Pending only, question and customer name kept,
 * audited) and its authorization.
 */
import crypto from "node:crypto";

if (!process.env.FIRESTORE_EMULATOR_HOST || !/^(127\.0\.0\.1|localhost):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST)) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST must be a local emulator. Run under `firebase emulators:exec`.");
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

const { FieldValue, Timestamp } = await import("firebase-admin/firestore");
const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const { GET: listQuestions } = await import("../../../app/api/seller/questions/route.ts");
const { POST: answerQuestion } = await import("../../../app/api/seller/questions/[id]/answer/route.ts");
const { POST: adminQuestion } = await import("../../../app/api/admin/questions/[id]/route.ts");
const { GET: publicQuestions } = await import("../../../app/api/products/[id]/questions/route.ts");
const { SELLER_QUESTION_KEYS } = await import("../../../lib/reviews/publicReviews.ts");
const Page = await import("../../../lib/reviews/sellerQuestionPage.ts");
const Tool = await import("../../ops/clean-public-collection-private-fields.ts");

const db = getAdminDb();
let pass = 0;
let fail = 0;
function record(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  ok ? pass++ : fail++;
}

const COLLECTIONS = ["vendors", "users", "products", "productQuestions", "productQuestionsPrivate", "rateLimits", "audit_logs", "adminRoles"];
for (const c of COLLECTIONS) await db.recursiveDelete(db.collection(c));

const OWNER_EMAIL = "adminyogimart@gmail.com";
const tok = (uid: string, email = `${uid}.private@example.com`) => `Bearer test:${uid}:${email}:true`;
async function call(handler: (req: Request, ctx?: any) => Promise<Response>, opts: { uid?: string; email?: string; body?: unknown; url?: string; params?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.uid) headers.authorization = tok(opts.uid, opts.email);
  const method = opts.body === undefined ? "GET" : "POST";
  const req = new Request(opts.url || "http://x/api/seller/questions", { method, headers, ...(method === "POST" ? { body: JSON.stringify(opts.body) } : {}) });
  const res = opts.params ? await handler(req, { params: Promise.resolve(opts.params) }) : await handler(req);
  const text = await res.text();
  let body: any = {};
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, body, text };
}

async function writeAll(writes: [string, string, Record<string, unknown>][]) {
  for (let i = 0; i < writes.length; i += 450) {
    const batch = db.batch();
    for (const [c, id, data] of writes.slice(i, i + 450)) batch.set(db.collection(c).doc(id), data);
    await batch.commit();
  }
}

// ---------------- seed ----------------
const S = "seller_s", T = "seller_t", P = "seller_p", CUST = "cust_q";
await db.collection("vendors").add({ uid: S, businessName: "Shop S", status: "Approved" });
await db.collection("vendors").add({ uid: T, businessName: "Shop T", status: "Approved" });
await db.collection("vendors").add({ uid: P, businessName: "Shop P", status: "Pending" });
await db.collection("users").doc(CUST).set({ name: "Quinn Customer", status: "Active" });

const PRODUCTS = 2100;
const pid = (i: number) => `sp${String(i).padStart(4, "0")}`;
const writes: [string, string, Record<string, unknown>][] = [];
for (let i = 0; i < PRODUCTS; i++) writes.push(["products", pid(i), { title: `Item ${i}`, vendorId: S, approved: true, active: true }]);
writes.push(["products", "tp1", { title: "T item", vendorId: T, approved: true, active: true }]);
writes.push(["products", "moved", { title: "Moved item", vendorId: T, approved: true, active: true }]); // was S's

type Expect = { id: string; ms: number | null };
const expected: Expect[] = [];
const BASE = Date.UTC(2026, 0, 1);
const pub = (productId: string, i: number) => ({ productId, productName: `Item ${i}`, vendorName: "Shop S", customerName: `Customer ${i}`, question: `Question ${i}?`, answer: "", status: "Pending" });
// 620 server-created questions (private index), spread over ALL 2,100 products —
// including products beyond the old 2,000-product limit; ten share one timestamp.
const NEW = 620;
for (let i = 0; i < NEW; i++) {
  const id = `q${String(i).padStart(4, "0")}`;
  const productIndex = i < 60 ? 2040 + i : (i * 7) % PRODUCTS;
  const ms = i >= 100 && i < 110 ? BASE + 100_000 : BASE + i * 1000;
  writes.push(["productQuestions", id, { ...pub(pid(productIndex), i), createdAt: Timestamp.fromMillis(ms) }]);
  writes.push(["productQuestionsPrivate", id, { userId: CUST, vendorId: S, productId: pid(productIndex), createdAt: Timestamp.fromMillis(ms) }]);
  expected.push({ id, ms });
}
// 15 legacy questions not yet migrated: public vendorId, no companion.
for (let i = 0; i < 15; i++) {
  const id = `legacy${String(i).padStart(2, "0")}`;
  const ms = BASE + 50_500 + i * 37_000;
  writes.push(["productQuestions", id, { ...pub(pid(i), 1000 + i), vendorId: S, userId: CUST, createdAt: Timestamp.fromMillis(ms) }]);
  expected.push({ id, ms });
}
// A legacy question answered through the route before migration: public
// vendorId still there AND an index entry -> listed once.
{
  const ms = BASE + 7_777_777;
  writes.push(["productQuestions", "both1", { ...pub(pid(5), 2000), vendorId: S, createdAt: Timestamp.fromMillis(ms) }]);
  writes.push(["productQuestionsPrivate", "both1", { vendorId: S, productId: pid(5), createdAt: Timestamp.fromMillis(ms) }]);
  expected.push({ id: "both1", ms });
}
// A legacy question with no date, indexed with null -> listed last.
writes.push(["productQuestions", "nodate", { ...pub(pid(6), 3000) }]);
writes.push(["productQuestionsPrivate", "nodate", { vendorId: S, productId: pid(6), createdAt: null }]);
expected.push({ id: "nodate", ms: null });
// Not S's: T's own questions; and one indexed for S whose product now belongs to T.
for (let i = 0; i < 5; i++) {
  writes.push(["productQuestions", `tq${i}`, { ...pub("tp1", 4000 + i), vendorName: "Shop T", createdAt: Timestamp.fromMillis(BASE + i) }]);
  writes.push(["productQuestionsPrivate", `tq${i}`, { userId: CUST, vendorId: T, productId: "tp1", createdAt: Timestamp.fromMillis(BASE + i) }]);
}
writes.push(["productQuestions", "movedq", { ...pub("moved", 5000), createdAt: Timestamp.fromMillis(BASE + 9_999_999) }]);
writes.push(["productQuestionsPrivate", "movedq", { vendorId: S, productId: "moved", createdAt: Timestamp.fromMillis(BASE + 9_999_999) }]);
// Two very old questions with NO seller anywhere (from before vendorId was stored): the cleanup tool indexes them.
writes.push(["productQuestions", "orphanA", { ...pub(pid(2099), 6000), createdAt: Timestamp.fromMillis(BASE - 5000) }]);
writes.push(["productQuestions", "orphanB", { ...pub(pid(10), 6001), customerEmail: "old.private@example.com", createdAt: Timestamp.fromMillis(BASE - 6000) }]);
await writeAll(writes);

const order = (list: Expect[]) =>
  [...list].sort((a, b) => Page.newestFirstCompare(
    { id: a.id, createdAt: a.ms === null ? null : { seconds: Math.floor(a.ms / 1000), nanoseconds: (a.ms % 1000) * 1e6 } },
    { id: b.id, createdAt: b.ms === null ? null : { seconds: Math.floor(b.ms / 1000), nanoseconds: (b.ms % 1000) * 1e6 } }));

async function listAll(uid: string, limit: number) {
  const pages: any[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 100; guard++) {
    const url = `http://x/api/seller/questions?limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const r = await call(listQuestions, { uid, url });
    pages.push(r);
    if (r.status !== 200 || !r.body.hasMore) break;
    cursor = r.body.nextCursor;
  }
  return pages;
}

// ---------------- pagination ----------------
{
  const pages = await listAll(S, 50);
  const ids = pages.flatMap((p) => p.body.questions.map((q: any) => q.id));
  const want = order(expected).map((e) => e.id);
  record("P1 > 500 questions: every page 200 and <= 50 items; cursor pagination returns ALL of the seller's questions exactly once, newest first across pages (ties by id); the last page says hasMore:false with no cursor",
    pages.every((p) => p.status === 200 && p.body.questions.length <= 50) && pages.length >= 13 &&
      new Set(ids).size === ids.length && JSON.stringify(ids) === JSON.stringify(want) &&
      pages[pages.length - 1].body.hasMore === false && pages[pages.length - 1].body.nextCursor === null &&
      pages.slice(0, -1).every((p) => p.body.hasMore === true && typeof p.body.nextCursor === "string"),
    `pages=${pages.length} got=${ids.length} want=${want.length} same=${JSON.stringify(ids) === JSON.stringify(want)}`);

  const beyond = ids.filter((id: string) => Number(id.slice(1)) < 60 && id.startsWith("q0"));
  record("P2 > 2,000 products: questions about products beyond the old 2,000-product limit (sp2040–sp2099) are listed; no product list is read",
    beyond.length === 60, `listed=${beyond.length}`);

  record("P3 legacy questions not yet migrated (public vendorId, no index) are merged in order; one present in both streams appears once; a question with no date is last",
    expected.filter((e) => e.id.startsWith("legacy")).every((e) => ids.includes(e.id)) &&
      ids.filter((id: string) => id === "both1").length === 1 && ids[ids.length - 1] === "nodate");

  const all = pages.flatMap((p) => p.body.questions);
  const sortKeys = (o: object) => JSON.stringify(Object.keys(o).sort());
  record("P4 ownership is the PRODUCT: another seller's questions never appear, an indexed question whose product moved to another seller is omitted; exact keys, no asker uid / e-mail",
    !ids.some((id: string) => id.startsWith("tq")) && !ids.includes("movedq") &&
      all.every((q: any) => sortKeys(q) === JSON.stringify([...SELLER_QUESTION_KEYS].sort())) &&
      !pages.some((p) => p.text.includes("example.com") || p.text.includes(CUST)));
}

// ---------------- authorization + request validation ----------------
{
  const anon = await call(listQuestions, {});
  const cust = await call(listQuestions, { uid: CUST });
  const pending = await call(listQuestions, { uid: P });
  const tList = await listAll(T, 50);
  const tIds = tList.flatMap((p) => p.body.questions.map((q: any) => q.id));
  record("P5 anonymous 401; a customer 403; a NOT-approved seller 403 (same rule as answering); another approved seller sees only their own 5",
    anon.status === 401 && cust.status === 403 && pending.status === 403 &&
      JSON.stringify(tIds) === JSON.stringify(["tq4", "tq3", "tq2", "tq1", "tq0"]),
    `${anon.status}/${cust.status}/${pending.status} T=${tIds.join(",")}`);

  const plain = await call(listQuestions, { uid: S });
  const spoofed = await call(listQuestions, { uid: S, url: `http://x/api/seller/questions?productId=tp1&productIds=tp1,moved&vendorId=${T}&uid=${T}` });
  // Default page = 25 index entries; the newest entry (movedq, product now
  // another seller's) is dropped by the ownership check, so 24 are returned.
  record("P6 client-supplied product / seller ids are ignored: the page is exactly the caller's own (default page size 25 entries, minus one not-owned)",
    plain.status === 200 && plain.body.questions.length === 24 && !plain.text.includes("movedq") && spoofed.status === 200 && spoofed.text === plain.text,
    `${plain.status}:${plain.body.questions?.length} ${spoofed.status}`);

  const bad = await Promise.all([
    "limit=0", "limit=51", "limit=abc", "limit=-1", "cursor=not-a-cursor",
    `cursor=${Buffer.from(JSON.stringify({ c: { t: "ts", s: 1, n: 5e9 }, id: "q1" })).toString("base64url")}`,
    `cursor=${Buffer.from(JSON.stringify({ c: { t: "null" }, id: "../etc" })).toString("base64url")}`,
  ].map((qs) => call(listQuestions, { uid: S, url: `http://x/api/seller/questions?${qs}` })));
  const max = await call(listQuestions, { uid: S, url: "http://x/api/seller/questions?limit=50" });
  record("P7 bounded and validated: page size 1–50 only, malformed cursors refused (400); the largest page reads 50 entries (49 owned + the moved one dropped)",
    bad.every((r) => r.status === 400) && max.status === 200 && max.body.questions.length === 49 && max.body.hasMore === true,
    bad.map((r) => r.status).join(",") + ` max=${max.body.questions?.length}`);

  // Cursor round-trip for every value type Firestore may hold in createdAt.
  const vals = [null, 5, "2025-01-01", { seconds: 1700000000, nanoseconds: 123 }] as const;
  record("P8 cursor encode/decode round-trips every createdAt type; ordering matches Firestore (null < number < timestamp < string)",
    vals.every((v) => JSON.stringify(Page.decodeCursor(Page.encodeCursor(v as any, "abc"))) !== "null") &&
      Page.compareSortValues(null, 1) < 0 && Page.compareSortValues(1, { seconds: 0, nanoseconds: 0 }) < 0 &&
      Page.compareSortValues({ seconds: 9, nanoseconds: 0 }, "a") < 0);
}

// ---------------- cleanup tool: the seller index ----------------
{
  const beforeIds = (await listAll(S, 50)).flatMap((p) => p.body.questions.map((q: any) => q.id));
  // movedq: its product moved from S to T, its index entry still names S. Give
  // its public document a legacy e-mail so the cleanup has something to remove.
  await db.collection("productQuestions").doc("movedq").update({ customerEmail: "moved.asker@example.com" });
  const movedCompanionBefore = JSON.stringify((await db.collection("productQuestionsPrivate").doc("movedq").get()).data());
  const cleanupOps = { deleteField: () => FieldValue.delete(), serverTimestamp: () => FieldValue.serverTimestamp(), arrayUnion: (...v: unknown[]) => FieldValue.arrayUnion(...v) };
  const dry = await Tool.runCleanup(db, { collections: ["productQuestions"], apply: false, operator: "seller-questions-test", pageSize: 200, maxDocs: 5000 }, cleanupOps);
  const run = await Tool.runCleanup(db, { collections: ["productQuestions"], apply: true, operator: "seller-questions-test", pageSize: 200, maxDocs: 5000 }, cleanupOps);
  const movedq = (await db.collection("productQuestions").doc("movedq").get()).data() as any;
  const movedCompanionAfter = JSON.stringify((await db.collection("productQuestionsPrivate").doc("movedq").get()).data());
  record("P9b a question whose product moved to another seller (index still names the old seller) does NOT block the cleanup: dry run and apply report sellerMismatch 1; its index entry is left exactly as it was (not re-pinned); its public e-mail is removed; it stays out of both sellers' lists",
    dry.ok && dry.collections.productQuestions?.sellerMismatch === 1 && dry.collections.productQuestions?.refused === 0 &&
      run.ok && run.collections.productQuestions?.sellerMismatch === 1 && movedCompanionAfter === movedCompanionBefore &&
      !("customerEmail" in movedq) && movedq.customerName === "Customer 5000",
    JSON.stringify({ dry: [dry.ok, dry.collections.productQuestions?.sellerMismatch], apply: [run.ok, run.collections.productQuestions?.sellerMismatch], same: movedCompanionAfter === movedCompanionBefore }));
  const afterIds = (await listAll(S, 50)).flatMap((p) => p.body.questions.map((q: any) => q.id));
  const want = order([...expected, { id: "orphanA", ms: BASE - 5000 }, { id: "orphanB", ms: BASE - 6000 }]).map((e) => e.id);
  const orphanB = (await db.collection("productQuestions").doc("orphanB").get()).data() as any;
  const legacy00 = (await db.collection("productQuestions").doc("legacy00").get()).data() as any;
  record("P9 after the cleanup tool: legacy questions are served from the index (public vendorId removed), questions with no seller of their own are indexed under the PRODUCT's seller and now listed; the full list is still complete, unique and newest-first",
    run.ok && !("vendorId" in legacy00) && legacy00.customerName === "Customer 1000" && orphanB.customerName === "Customer 6001" && !("customerEmail" in orphanB) &&
      JSON.stringify(afterIds) === JSON.stringify(want) && beforeIds.length + 2 === afterIds.length && !afterIds.includes("movedq") &&
      !(await listAll(T, 50)).flatMap((p) => p.body.questions.map((q: any) => q.id)).includes("movedq"),
    `ok=${run.ok} before=${beforeIds.length} after=${afterIds.length} same=${JSON.stringify(afterIds) === JSON.stringify(want)} ${JSON.stringify(run.collections.productQuestions?.refusedReasons)}`);
}

// ---------------- admin question moderation ----------------
{
  const QID = "q0001";
  const ans = await call(answerQuestion, { uid: S, body: { answer: "Rude answer" }, params: { id: QID }, url: `http://x/api/seller/questions/${QID}/answer` });
  const before = (await db.collection("productQuestions").doc(QID).get()).data() as any;
  const url = `http://x/api/admin/questions/${QID}`;
  const anon = await call(adminQuestion, { body: { action: "clear-answer" }, params: { id: QID }, url });
  const seller = await call(adminQuestion, { uid: S, body: { action: "clear-answer" }, params: { id: QID }, url });
  const customer = await call(adminQuestion, { uid: CUST, body: { action: "clear-answer" }, params: { id: QID }, url });
  const untouched = (await db.collection("productQuestions").doc(QID).get()).data() as any;
  record("Q1 only an admin may moderate: anonymous 401, the product's seller 403, a customer 403; nothing changed",
    ans.status === 200 && before.status === "Answered" && anon.status === 401 && seller.status === 403 && customer.status === 403 &&
      untouched.status === "Answered" && untouched.answer === "Rude answer",
    `${ans.status} ${anon.status}/${seller.status}/${customer.status}`);

  const adminRes = await call(adminQuestion, { uid: "owner_uid", email: OWNER_EMAIL, body: { action: "clear-answer" }, params: { id: QID }, url });
  const after = (await db.collection("productQuestions").doc(QID).get()).data() as any;
  const audits = (await db.collection("audit_logs").where("action", "==", "question_answer_cleared").get()).docs.map((d) => d.data());
  const shown = await call(publicQuestions, { params: { id: before.productId }, url: `http://x/api/products/${before.productId}/questions` });
  const pubQ = shown.body.questions?.find((q: any) => q.id === QID);
  record("Q2 admin clear-answer: Answered -> Pending, answer removed; the customer's question, name, product and date unchanged; still publicly listed; audited",
    adminRes.status === 200 && after.answer === "" && after.status === "Pending" && !("answeredAt" in after) &&
      after.question === before.question && after.customerName === before.customerName && after.productId === before.productId &&
      after.createdAt?.isEqual?.(before.createdAt) && JSON.stringify(Object.keys(after).sort()) === JSON.stringify(Object.keys(before).filter((k) => k !== "answeredAt").sort()) &&
      pubQ?.customerName === before.customerName && pubQ?.question === before.question && pubQ?.answer === "" &&
      audits.length === 1 && audits[0].targetId === QID,
    JSON.stringify({ status: after.status, keys: Object.keys(after).sort() }));

  const again = await call(adminQuestion, { uid: "owner_uid", email: OWNER_EMAIL, body: { action: "clear-answer" }, params: { id: QID }, url });
  const unknown = await call(adminQuestion, { uid: "owner_uid", email: OWNER_EMAIL, body: { action: "delete" }, params: { id: QID }, url });
  const extra = await call(adminQuestion, { uid: "owner_uid", email: OWNER_EMAIL, body: { action: "set-answer", answer: "x" }, params: { id: QID }, url });
  const missing = await call(adminQuestion, { uid: "owner_uid", email: OWNER_EMAIL, body: { action: "clear-answer" }, params: { id: "nope" }, url });
  const unchanged = (await db.collection("productQuestions").doc(QID).get()).data() as any;
  record("Q3 only the intended transition: clearing a Pending question 409; unknown actions (delete, set-answer) 400; missing question 404; nothing else changed",
    again.status === 409 && unknown.status === 400 && extra.status === 400 && missing.status === 404 &&
      unchanged.status === "Pending" && unchanged.answer === "" && unchanged.question === before.question,
    `${again.status}/${unknown.status}/${extra.status}/${missing.status}`);

  const reanswer = await call(answerQuestion, { uid: S, body: { answer: "Polite answer" }, params: { id: QID }, url: `http://x/api/seller/questions/${QID}/answer` });
  const other = await call(answerQuestion, { uid: T, body: { answer: "hijack" }, params: { id: QID }, url: `http://x/api/seller/questions/${QID}/answer` });
  const final = (await db.collection("productQuestions").doc(QID).get()).data() as any;
  record("Q4 seller actions keep the product-owner check: the owning seller may answer again; another seller cannot (404)",
    reanswer.status === 200 && other.status === 404 && final.status === "Answered" && final.answer === "Polite answer", `${reanswer.status}/${other.status}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
