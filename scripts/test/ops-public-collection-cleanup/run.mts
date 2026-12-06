/*
 * scripts/ops/clean-public-collection-private-fields.ts — LOCAL EMULATOR TEST ONLY.
 * Refuses to run without a local FIRESTORE_EMULATOR_HOST; demo project only.
 */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host || !/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST must be a local emulator. Run under `firebase emulators:exec`.");
  process.exit(2);
}
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../../..");
const TOOL = path.join(REPO, "scripts/ops/clean-public-collection-private-fields.ts");

const { initializeApp } = await import("firebase-admin/app");
const { getFirestore, FieldValue } = await import("firebase-admin/firestore");
const T = await import("../../ops/clean-public-collection-private-fields.ts");
const { reviewKey } = await import("../../../lib/reviews/reviewKey.ts");
const db = getFirestore(initializeApp({ projectId: "demo-yomico-test" }, "ops-public-collection-cleanup"));
const ops = { deleteField: () => FieldValue.delete(), serverTimestamp: () => FieldValue.serverTimestamp(), arrayUnion: (...v: unknown[]) => FieldValue.arrayUnion(...v) };
const { legacyIdentityId } = await import("../../../lib/reviews/reviewKey.ts");

let pass = 0;
let fail = 0;
function record(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  ok ? pass++ : fail++;
}

const ALL = ["productQuestions", "reviews", "settings", "vendors_public", "products", "productQuestionsPrivate", "productPrivate",
  "productModerationPrivate", "reviewsPrivate", "adminSettings", "vendorPublicSuppressions", "audit_logs", "orders", "users", "vendors"];
async function clearAll() { for (const c of ALL) await db.recursiveDelete(db.collection(c)); }
async function snapshot(collections = ALL) {
  const out: Record<string, Record<string, unknown>> = {};
  for (const c of collections) {
    const s = await db.collection(c).get();
    out[c] = Object.fromEntries(s.docs.map((d) => [d.id, d.data()]));
  }
  return JSON.stringify(out);
}
const get = async (c: string, id: string) => (await db.collection(c).doc(id).get()).data() as any;
const opts = (over: Partial<Parameters<typeof T.runCleanup>[1]> = {}) =>
  ({ collections: [...T.ALLOWED_COLLECTIONS], apply: false, operator: "test-operator", pageSize: 2, maxDocs: 1000, ...over });

const SECRET_EMAIL = "private.person@example.com";
async function seed() {
  await clearAll();
  // productQuestions: one legacy (web) with email, one mobile-style with ids, one already clean
  await db.collection("productQuestions").doc("q_legacy").set({ productId: "p1", productName: "Bottle", customerName: "Ann Customer", question: "Is it steel?", answer: "Yes", status: "Answered", customerEmail: SECRET_EMAIL, userId: "cust_ann", vendorId: "seller_1" });
  await db.collection("productQuestions").doc("q_mobile").set({ productId: "p1", productName: "Bottle", vendorName: "Shop One", customerName: "Ben", question: "Size?", answer: "", status: "Pending", userId: "cust_ben", vendorId: "seller_1" });
  await db.collection("productQuestions").doc("q_clean").set({ productId: "p1", productName: "Bottle", customerName: "Cat", question: "Colour?", answer: "", status: "Pending" });
  // reviews (mobile): email removed; userId / orderId / vendorId kept (installed app)
  await db.collection("reviews").doc("r1").set({ productId: "p1", productName: "Bottle", vendorId: "seller_1", vendorName: "Shop One", orderId: "o1", userId: "cust_ann", customerName: "Ann Customer", customerEmail: SECRET_EMAIL, rating: 4, review: "Great bottle", photos: [], createdAt: new Date("2026-01-01") });
  await db.collection("reviews").doc("r2").set({ productId: "p1", rating: 5, review: "Nice", customerName: "Ben", userEmail: "ben.private@example.com", userId: "cust_ben", orderId: "o2" });
  // settings
  await db.collection("settings").doc("global").set({ freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 60, upiEnabled: true, upiVpa: "shop@upi", upiPayeeName: "YOMICO", commissionEnabled: false, commissionRate: 0.05, updatedBy: "admin.private@example.com" });
  // vendors_public: legacy personal fields + one profile suppressed by an older
  // build (status Blocked, metadata still public -> moved to vendorPublicSuppressions)
  await db.collection("vendors_public").doc("seller_1").set({ uid: "seller_1", businessName: "Shop One", status: "Approved", city: "Pune", state: "MH", rating: 4.5, storeLogo: "", storeBanner: "", fullName: "Owner Name", email: SECRET_EMAIL, businessPhone: "9000000000", businessType: "Retail", totalOrders: 5, totalRevenue: 1000, totalSales: 7 });
  await db.collection("vendors_public").doc("seller_2").set({ uid: "seller_2", businessName: "Shop Two", status: "Blocked", statusBeforeSuppression: "Approved", suppressedReason: "x", suppressedBy: "op" });
  // products
  await db.collection("products").doc("p1").set({ title: "Bottle", vendorId: "seller_1", vendorName: "Shop One", sellingPrice: 599, stock: 3, sales: 9, sku: "SKU1", productNumber: "PCT1", costPrice: 300, moderatedBy: "admin_uid", approved: true, active: true });
  await db.collection("products").doc("p2").set({ title: "Pen", vendorId: "seller_2", sellingPrice: 50, stock: 1 });
  // unrelated collections must never change
  await db.collection("orders").doc("o1").set({ userId: "cust_ann", customerEmail: SECRET_EMAIL, items: [] });
  await db.collection("users").doc("cust_ann").set({ email: SECRET_EMAIL, name: "Ann Customer" });
}

// ---------------- CLI / gate ----------------
{
  const bad = [
    T.parseCli(["--operator", "ops-test"]),
    T.parseCli(["--project", "demo-yomico-test", "--operator", "ops-test", "--collections", "users"]),
    T.parseCli(["--project", "demo-yomico-test", "--operator", "ops-test", "--collections", "reviews,reviews"]),
    T.parseCli(["--project", "demo-yomico-test", "--operator", "ops-test", "--page-size", "500"]),
    T.parseCli(["--project", "demo-yomico-test", "--operator", "ops-test", "--max-docs", "0"]),
    T.parseCli(["--project", "demo-yomico-test", "--operator", "ops-test", "--delete-documents"]),
    T.parseCli(["--project", "demo-yomico-test"]),
  ];
  const good = T.parseCli(["--project", "demo-yomico-test", "--operator", "ops-test"]);
  record("C1 CLI: project + operator required; only the 5 allow-listed collections; bounded page size / max docs; unknown flags refused; DRY RUN by default",
    bad.every((x) => !x.ok) && good.ok && good.apply === false && good.collections.length === 5 &&
      JSON.stringify([...T.ALLOWED_COLLECTIONS].sort()) === JSON.stringify(["productQuestions", "products", "reviews", "settings", "vendors_public"]),
    bad.map((x) => (x.ok ? "ok" : x.error)).join(","));

  const envs = [
    T.checkEnvironment("demo-yomico-test", {} as NodeJS.ProcessEnv),
    T.checkEnvironment("yogi-mart", { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" } as NodeJS.ProcessEnv),
    T.checkEnvironment("demo-yomico-test", { FIRESTORE_EMULATOR_HOST: "firestore.googleapis.com:443" } as NodeJS.ProcessEnv),
    T.checkEnvironment("demo-yomico-test", { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080", GCLOUD_PROJECT: "yogi-mart" } as NodeJS.ProcessEnv),
  ];
  record("C2 production refused: PRODUCTION_ENABLED=false; no emulator -> production-disabled; real project id, remote host or project mismatch refused",
    T.PRODUCTION_ENABLED === false && envs.map((e) => (e.ok ? "ok" : e.error)).join(",") === "production-disabled,unexpected-project,emulator-host-not-local,project-mismatch" &&
      T.checkEnvironment("demo-yomico-test", { FIRESTORE_EMULATOR_HOST: host } as NodeJS.ProcessEnv).ok,
    envs.map((e) => (e.ok ? "ok" : e.error)).join(","));

  await seed();
  const before = await snapshot();
  const childEnv = { ...process.env };
  delete childEnv.FIRESTORE_EMULATOR_HOST;
  const r = spawnSync(process.execPath, ["--import", "tsx", TOOL, "--project", "yogi-mart", "--operator", "ops-test", "--apply"], { env: childEnv, encoding: "utf8", cwd: REPO });
  const r2 = spawnSync(process.execPath, ["--import", "tsx", TOOL, "--project", "demo-yomico-test", "--operator", "ops-test", "--apply"], { env: childEnv, encoding: "utf8", cwd: REPO });
  record("C3 the real CLI with --apply against the production project id, or without an emulator, exits 2 and changes nothing",
    r.status === 2 && /REFUSED: unexpected-project/.test(r.stderr) && r2.status === 2 && /REFUSED: production-disabled/.test(r2.stderr) && (await snapshot()) === before,
    `exit=${r.status}/${r2.status}`);
}

// ---------------- dry run ----------------
{
  await seed();
  const before = await snapshot();
  const res = await T.runCleanup(db, opts(), ops);
  const c = res.collections;
  record("D1 dry run writes NOTHING (every collection, companions and audit_logs byte-identical)", (await snapshot()) === before);
  record("D2 dry run reports counts and field names only",
    res.ok && res.mode === "dry-run" && c.productQuestions?.wouldChange === 3 && c.productQuestions?.clean === 0 &&
      c.productQuestions?.fieldCounts["(seller-index-only)"] === 1 &&
      c.reviews?.wouldChange === 2 && c.settings?.wouldChange === 1 && c.vendors_public?.wouldChange === 2 && c.vendors_public?.clean === 0 &&
      c.vendors_public?.fieldCounts.suppressedBy === 1 && c.vendors_public?.fieldCounts.email === 1 &&
      c.products?.wouldChange === 1 && c.products?.clean === 1 && c.reviews?.fieldCounts.customerEmail === 1 && c.reviews?.fieldCounts.userEmail === 1,
    JSON.stringify(Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v?.wouldChange]))));
  const text = JSON.stringify(res);
  record("D3 report holds no document ids, uids, names, e-mails or values",
    !/example\.com|cust_|seller_|q_legacy|q_mobile|Ann|Owner Name|9000000000|shop@upi|PCT1|admin_uid/.test(text));
}

// ---------------- dry run: incomplete or refused scans never report success ----------------
{
  await seed();
  for (let i = 0; i < 5; i++) await db.collection("reviews").doc(`rx${i}`).set({ productId: "p1", rating: 3, customerEmail: SECRET_EMAIL });
  const before = await snapshot();
  const res = await T.runCleanup(db, opts({ collections: ["reviews"], maxDocs: 3 }), ops);
  record("D4 a dry run that stops at --max-docs is NOT a success (refused-preflight / max-docs-reached); nothing written",
    !res.ok && res.mode === "dry-run" && res.status === "refused-preflight" && res.stopCode === "max-docs-reached" &&
      res.collections.reviews?.truncated === true && res.collections.reviews?.scanned === 3 && (await snapshot()) === before,
    JSON.stringify({ ok: res.ok, status: res.status, stopCode: res.stopCode }));

  // Exactly --max-docs documents: the scan is complete, in both modes.
  await seed(); // reviews: r1, r2
  for (let i = 0; i < 3; i++) await db.collection("reviews").doc(`rx${i}`).set({ productId: "p1", rating: 3, customerEmail: SECRET_EMAIL });
  const dryExact = await T.runCleanup(db, opts({ collections: ["reviews"], maxDocs: 5 }), ops);
  const applyExact = await T.runCleanup(db, opts({ collections: ["reviews"], maxDocs: 5, apply: true }), ops);
  record("D5 exactly --max-docs documents: not truncated; dry run ok/complete and apply ok/complete (5 changed)",
    dryExact.ok && dryExact.status === "complete" && dryExact.collections.reviews?.truncated === false && dryExact.collections.reviews?.scanned === 5 &&
      applyExact.ok && applyExact.status === "complete" && applyExact.collections.reviews?.truncated === false && applyExact.collections.reviews?.changed === 5,
    JSON.stringify({ dry: [dryExact.ok, dryExact.status, dryExact.stopCode], apply: [applyExact.ok, applyExact.status, applyExact.stopCode] }));

  await seed();
  await db.collection("reviews").doc("noProduct").set({ rating: 3, customerEmail: SECRET_EMAIL });
  const before3 = await snapshot();
  const refused = await T.runCleanup(db, opts({ collections: ["reviews"] }), ops);
  record("D6 a dry run with a refused document reports refused-preflight / preflight-refusal (never 'complete' with no stopCode); nothing written",
    !refused.ok && refused.mode === "dry-run" && refused.status === "refused-preflight" && refused.stopCode === "preflight-refusal" &&
      refused.collections.reviews?.refusedReasons["missing-product"] === 1 && (await snapshot()) === before3,
    JSON.stringify({ ok: refused.ok, status: refused.status, stopCode: refused.stopCode }));
}

// ---------------- apply ----------------
{
  await seed();
  const unrelatedBefore = await snapshot(["orders", "users"]);
  const res = await T.runCleanup(db, opts({ apply: true }), ops);
  const qL = await get("productQuestions", "q_legacy");
  const qM = await get("productQuestions", "q_mobile");
  const qLp = await get("productQuestionsPrivate", "q_legacy");
  record("A1 productQuestions: customerEmail / userId / vendorId removed; asker name, question, answer, product and status preserved; ids moved to the admin-only companion",
    res.ok && res.status === "complete" && !("customerEmail" in qL) && !("userId" in qL) && !("vendorId" in qL) && !("userId" in qM) && !("vendorId" in qM) &&
      qL.customerName === "Ann Customer" && qL.question === "Is it steel?" && qL.answer === "Yes" && qL.status === "Answered" && qL.productId === "p1" &&
      qM.vendorName === "Shop One" && qLp?.userId === "cust_ann" && qLp?.vendorId === "seller_1" && qLp?.productId === "p1" &&
      (await get("productQuestionsPrivate", "q_mobile"))?.userId === "cust_ben",
    JSON.stringify(Object.keys(qL).sort()));

  const qC = await get("productQuestions", "q_clean");
  const qCp = await get("productQuestionsPrivate", "q_clean");
  record("A1b seller index: every question is indexed in productQuestionsPrivate (vendorId + createdAt); one with no seller of its own gets the PRODUCT's seller; its public document is untouched",
    qLp?.vendorId === "seller_1" && "createdAt" in qLp && qCp?.vendorId === "seller_1" && qCp?.productId === "p1" && qCp?.createdAt === null &&
      JSON.stringify(Object.keys(qC).sort()) === JSON.stringify(["answer", "customerName", "productId", "productName", "question", "status"]) && qC.customerName === "Cat",
    JSON.stringify(qCp));

  const r1 = await get("reviews", "r1");
  const r2 = await get("reviews", "r2");
  const PRIV = ["customerEmail", "userEmail", "userId", "orderId", "vendorId"];
  record("A2 reviews: ALL private fields removed (e-mails, userId, orderId, vendorId); name, rating, review text, photos, vendorName kept",
    PRIV.every((k) => !(k in r1) && !(k in r2)) && r1.customerName === "Ann Customer" && r1.rating === 4 && r1.review === "Great bottle" &&
      Array.isArray(r1.photos) && r1.vendorName === "Shop One" && r2.customerName === "Ben" && r2.review === "Nice");

  // Each review's identifiers go to its OWN record; the duplicate guard
  // app/api/mobile/reviews checks lists the review ids.
  const i1 = await get("reviewsPrivate", legacyIdentityId("r1"));
  const i2 = await get("reviewsPrivate", legacyIdentityId("r2"));
  const g1 = await get("reviewsPrivate", reviewKey("cust_ann", "o1", "p1"));
  const g2 = await get("reviewsPrivate", reviewKey("cust_ben", "o2", "p1"));
  const appList = await db.collection("reviews").where("productId", "==", "p1").get();
  record("A3 review identifiers moved to admin-only reviewsPrivate (per-review identity record + duplicate guard listing the review; values unchanged, no e-mail); the app's product review list still works",
    i1?.userId === "cust_ann" && i1?.orderId === "o1" && i1?.vendorId === "seller_1" && i1?.reviewId === "r1" &&
      i2?.userId === "cust_ben" && i2?.vendorId === null && i2?.reviewId === "r2" &&
      g1?.userId === "cust_ann" && g1?.orderId === "o1" && g1?.productId === "p1" && JSON.stringify(g1?.legacyReviewIds) === "[\"r1\"]" &&
      JSON.stringify(g2?.legacyReviewIds) === "[\"r2\"]" && !JSON.stringify([i1, i2, g1, g2]).includes("example.com") &&
      appList.size === 2 && appList.docs.every((d) => typeof d.get("rating") === "number"));

  const s = await get("settings", "global");
  const a = await get("adminSettings", "global");
  record("A4 settings: shipping / UPI values unchanged; commission moved to adminSettings with values unchanged; updatedBy removed",
    s.freeShippingThreshold === 499 && s.standardShippingCharge === 49 && s.deliveryCost === 60 && s.upiEnabled === true && s.upiVpa === "shop@upi" &&
      s.upiPayeeName === "YOMICO" && !("commissionRate" in s) && !("commissionEnabled" in s) && !("updatedBy" in s) &&
      a?.commissionRate === 0.05 && a?.commissionEnabled === false && !JSON.stringify(a).includes("example.com"),
    JSON.stringify(Object.keys(s).sort()));

  const v1 = await get("vendors_public", "seller_1");
  const v2 = await get("vendors_public", "seller_2");
  const s2 = await get("vendorPublicSuppressions", "seller_2");
  record("A5 vendors_public: exactly the H1 allow-list remains on a legacy profile; a suppressed profile keeps status Blocked and its metadata MOVES (values unchanged) to vendorPublicSuppressions; no document deleted",
    JSON.stringify(Object.keys(v1).sort()) === JSON.stringify(["businessName", "city", "rating", "state", "status", "storeBanner", "storeLogo", "uid"]) &&
      v1.businessName === "Shop One" &&
      JSON.stringify(Object.keys(v2).sort()) === JSON.stringify(["businessName", "status", "uid"]) && v2.status === "Blocked" && v2.businessName === "Shop Two" &&
      s2?.statusBeforeSuppression === "Approved" && s2?.suppressedReason === "x" && s2?.suppressedBy === "op" &&
      (await db.collection("vendors_public").get()).size === 2 && !(await db.collection("vendorPublicSuppressions").doc("seller_1").get()).exists,
    JSON.stringify({ v1: Object.keys(v1).sort(), v2: Object.keys(v2).sort(), s2 }));

  const p1 = await get("products", "p1");
  record("A6 products: costPrice -> productPrivate (with seller), moderatedBy -> productModerationPrivate; vendorId, stock, sales, sku, productNumber untouched",
    !("costPrice" in p1) && !("moderatedBy" in p1) && p1.vendorId === "seller_1" && p1.stock === 3 && p1.sales === 9 && p1.sku === "SKU1" &&
      p1.productNumber === "PCT1" && p1.sellingPrice === 599 && (await get("productPrivate", "p1"))?.costPrice === 300 &&
      (await get("productPrivate", "p1"))?.vendorId === "seller_1" && (await get("productModerationPrivate", "p1"))?.moderatedBy === "admin_uid");

  record("A7 unrelated collections (orders, users) unchanged", (await snapshot(["orders", "users"])) === unrelatedBefore);

  const audits = (await db.collection("audit_logs").get()).docs.map((d) => d.data());
  record("A8 one audit entry per apply run: counts and field names only (no ids, names, e-mails or values)",
    audits.length === 1 && audits[0].action === T.AUDIT_ACTION && audits[0].operator === "test-operator" &&
      !/example\.com|cust_|seller_1|q_legacy|Ann|shop@upi|admin_uid/.test(JSON.stringify(audits[0])),
    JSON.stringify(audits[0]?.totals));

  const afterFirst = await snapshot(ALL.filter((c) => c !== "audit_logs"));
  const again = await T.runCleanup(db, opts({ apply: true }), ops);
  record("A9 idempotent: a second apply changes nothing",
    again.ok && Object.values(again.collections).every((c) => c!.changed === 0 && c!.wouldChange === 0) &&
      (await snapshot(ALL.filter((c) => c !== "audit_logs"))) === afterFirst);
}

// ---------------- refusals: preflight stops before ANY write ----------------
{
  await seed();
  await db.collection("vendors_public").doc("seller_3").set({ uid: "seller_3", businessName: "X", status: "Approved", bankAccount: "123" });
  const before = await snapshot();
  const res = await T.runCleanup(db, opts({ apply: true }), ops);
  record("F1 an unexpected field anywhere -> preflight refusal; NOTHING written in any collection (no audit either)",
    !res.ok && res.status === "refused-preflight" && res.collections.vendors_public?.refusedReasons["unexpected-field"] === 1 && (await snapshot()) === before);

  await seed();
  await db.collection("settings").doc("legacy").set({ commissionRate: 0.1 });
  await db.collection("products").doc("p3").set({ title: "Orphan", costPrice: 10 });
  await db.collection("adminSettings").doc("global").set({ commissionRate: 0.2 });
  const before2 = await snapshot();
  const res2 = await T.runCleanup(db, opts({ apply: true }), ops);
  record("F2 unexpected settings document, ambiguous product ownership and a conflicting companion value each refuse; nothing written",
    !res2.ok && res2.collections.settings?.refusedReasons["unexpected-settings-document"] === 1 &&
      res2.collections.settings?.refusedReasons["companion-conflict"] === 1 &&
      res2.collections.products?.refusedReasons["ambiguous-owner"] === 1 && (await snapshot()) === before2,
    JSON.stringify({ s: res2.collections.settings?.refusedReasons, p: res2.collections.products?.refusedReasons }));

  await seed();
  for (let i = 0; i < 5; i++) await db.collection("reviews").doc(`rx${i}`).set({ productId: "p1", rating: 3, customerEmail: SECRET_EMAIL });
  const capped = await T.runCleanup(db, opts({ apply: true, collections: ["reviews"], maxDocs: 3 }), ops);
  record("F3 bounded: more documents than --max-docs -> refused before writing",
    !capped.ok && capped.stopCode === "max-docs-reached" && (await get("reviews", "r1")).customerEmail === SECRET_EMAIL);

  // F4 is now the reconciliation block below (duplicates are preserved, not refused).

  // UPI VPA: removed from a disabled public settings document; payee name,
  // shipping values and commission move all preserved.
  await seed();
  await db.collection("settings").doc("global").update({ upiEnabled: false });
  const upiOff = await T.runCleanup(db, opts({ apply: true, collections: ["settings"] }), ops);
  const sOff = await get("settings", "global");
  record("U6 UPI disabled with a legacy VPA: the VPA is removed; payee name and shipping values unchanged; commission still moved",
    upiOff.ok && !("upiVpa" in sOff) && sOff.upiEnabled === false && sOff.upiPayeeName === "YOMICO" && sOff.freeShippingThreshold === 499 &&
      sOff.standardShippingCharge === 49 && sOff.deliveryCost === 60 && (await get("adminSettings", "global"))?.commissionRate === 0.05 &&
      upiOff.collections.settings?.fieldCounts.upiVpa === 1,
    JSON.stringify(Object.keys(sOff).sort()));

  await seed();
  await db.collection("settings").doc("global").update({ upiVpa: "not a vpa" });
  const beforeBad = await snapshot();
  const upiBad = await T.runCleanup(db, opts({ apply: true, collections: ["settings"] }), ops);
  record("U7 UPI enabled with a malformed VPA: refused for a human to fix; nothing written",
    !upiBad.ok && upiBad.collections.settings?.refusedReasons["malformed-value"] === 1 && (await snapshot()) === beforeBad);
}

// ---------------- productQuestionsPrivate: an existing companion must match the question ----------------
{
  const ASKED = new Date("2026-03-01");
  const QBASE = { productId: "p1", productName: "Bottle", customerName: "Ann", question: "Steel?", answer: "", status: "Pending", createdAt: ASKED };
  async function seedQ(companion: Record<string, unknown>, question: Record<string, unknown> = {}) {
    await clearAll();
    await db.collection("products").doc("p1").set({ title: "Bottle", vendorId: "seller_1" });
    await db.collection("products").doc("p2").set({ title: "Pen", vendorId: "seller_2" });
    await db.collection("productQuestions").doc("q1").set({ ...QBASE, ...question });
    await db.collection("productQuestionsPrivate").doc("q1").set(companion);
  }
  // Dry run AND apply both refuse with `reason`; nothing anywhere changes.
  async function refusedBoth(reason: string) {
    const before = await snapshot();
    const dry = await T.runCleanup(db, opts({ collections: ["productQuestions"] }), ops);
    const app = await T.runCleanup(db, opts({ collections: ["productQuestions"], apply: true }), ops);
    const ok = [dry, app].every((r) => !r.ok && r.status === "refused-preflight" && r.stopCode === "preflight-refusal" &&
      r.collections.productQuestions?.refusedReasons[reason] === 1) && (await snapshot()) === before;
    return { ok, detail: JSON.stringify({ dry: dry.collections.productQuestions?.refusedReasons, apply: app.collections.productQuestions?.refusedReasons }) };
  }

  await seedQ({ vendorId: "seller_1", productId: "p2", createdAt: ASKED });
  let r = await refusedBoth("companion-conflict");
  record("G1 an already-indexed companion with a DIFFERENT productId is refused (companion-conflict), dry run and apply; nothing written", r.ok, r.detail);

  // Seller mismatch is NON-BLOCKING: reported (sellerMismatch) in dry run and
  // apply; the companion stays exactly as it is; public private fields go.
  async function mismatchRun() {
    const compBefore = JSON.stringify(await get("productQuestionsPrivate", "q1"));
    const pubBefore = await get("productQuestions", "q1");
    const othersBefore = await snapshot(ALL.filter((c) => !["productQuestions", "productQuestionsPrivate", "audit_logs"].includes(c)));
    const dry = await T.runCleanup(db, opts({ collections: ["productQuestions"] }), ops);
    const app = await T.runCleanup(db, opts({ collections: ["productQuestions"], apply: true }), ops);
    const pubAfter = await get("productQuestions", "q1");
    const audit = (await db.collection("audit_logs").get()).docs.map((d) => d.data());
    return {
      dry, app, pubBefore, pubAfter, audit,
      compUnchanged: JSON.stringify(await get("productQuestionsPrivate", "q1")) === compBefore,
      othersUnchanged: (await snapshot(ALL.filter((c) => !["productQuestions", "productQuestionsPrivate", "audit_logs"].includes(c)))) === othersBefore,
      publicKept: Object.keys(pubBefore).filter((k) => !["customerEmail", "userId", "vendorId"].includes(k)).every((k) => JSON.stringify(pubBefore[k]) === JSON.stringify(pubAfter[k])),
      detail: JSON.stringify({ dry: dry.collections.productQuestions, apply: app.collections.productQuestions, totals: audit[0]?.totals?.productQuestions }),
    };
  }

  await seedQ({ vendorId: "seller_2", productId: "p1", createdAt: ASKED, userId: "cust_ann" }, { customerEmail: SECRET_EMAIL, userId: "cust_ann", vendorId: "seller_2" });
  let m = await mismatchRun();
  record("G2 an indexed companion naming a seller other than the product's CURRENT seller is NON-BLOCKING: dry run ok with sellerMismatch 1 (wouldChange 1); apply ok with sellerMismatch 1 (changed 1) and audit totals sellerMismatch 1; companion byte-identical (not re-pinned, no movedAt); public customerEmail / userId / vendorId removed, every other public field unchanged",
    m.dry.ok && m.dry.status === "complete" && m.dry.collections.productQuestions?.sellerMismatch === 1 && m.dry.collections.productQuestions?.wouldChange === 1 &&
      m.dry.collections.productQuestions?.refused === 0 && m.dry.collections.productQuestions?.fieldCounts["(seller-index-only)"] === undefined &&
      m.app.ok && m.app.status === "complete" && m.app.collections.productQuestions?.sellerMismatch === 1 && m.app.collections.productQuestions?.changed === 1 &&
      m.audit.length === 1 && m.audit[0].totals?.productQuestions?.sellerMismatch === 1 &&
      m.compUnchanged && m.othersUnchanged && m.publicKept &&
      !("customerEmail" in m.pubAfter) && !("userId" in m.pubAfter) && !("vendorId" in m.pubAfter),
    m.detail);

  await seedQ({ vendorId: "seller_1", productId: "p1", createdAt: new Date("2020-01-01") });
  r = await refusedBoth("companion-conflict");
  record("G3 an already-indexed companion with a DIFFERENT createdAt is refused (companion-conflict); nothing written", r.ok, r.detail);

  await seedQ({ vendorId: "seller_1", productId: "p2", createdAt: ASKED }, { customerEmail: SECRET_EMAIL });
  r = await refusedBoth("companion-conflict");
  record("G4 a mismatched companion refuses the WHOLE document: the public customerEmail is not removed either",
    r.ok && (await get("productQuestions", "q1")).customerEmail === SECRET_EMAIL, r.detail);

  await seedQ({ vendorId: "seller_2", productId: "p1", userId: "cust_ann" }, { customerEmail: SECRET_EMAIL });
  m = await mismatchRun();
  const g5 = await get("productQuestionsPrivate", "q1");
  record("G5 a NOT-yet-indexed companion (no createdAt) naming another seller: non-blocking and reported (dry run and apply sellerMismatch 1); NOT indexed — no createdAt / movedAt / productId change, companion byte-identical; the public customerEmail is still removed",
    m.dry.ok && m.dry.collections.productQuestions?.sellerMismatch === 1 && m.app.ok && m.app.collections.productQuestions?.sellerMismatch === 1 &&
      m.app.collections.productQuestions?.changed === 1 && m.compUnchanged && !("createdAt" in g5) && !("movedAt" in g5) && g5.vendorId === "seller_2" &&
      !("customerEmail" in m.pubAfter) && m.publicKept && m.othersUnchanged,
    m.detail);

  await seedQ({ vendorId: "seller_2", productId: "p1", createdAt: ASKED }, { userId: "cust_ann", vendorId: "seller_2" });
  r = await refusedBoth("seller-mismatch-unpreserved");
  record("G8 seller mismatch where the public question holds a userId the (untouchable) companion lacks: refused (seller-mismatch-unpreserved) — never removed without being preserved; nothing written",
    r.ok && (await get("productQuestions", "q1")).userId === "cust_ann", r.detail);

  await seedQ({ vendorId: "seller_2", productId: "p1", createdAt: ASKED, userId: "cust_ann" }, { customerEmail: SECRET_EMAIL });
  const compG9 = JSON.stringify(await get("productQuestionsPrivate", "q1"));
  const g9 = await T.runCleanup(db, opts({ collections: ["productQuestions"], apply: true }), ops, {
    // The product moves back to the companion's seller between preflight and write.
    afterPreflight: async () => { await db.collection("products").doc("p1").update({ vendorId: "seller_2" }); },
  });
  record("G9 the seller check is repeated INSIDE the apply transaction: a verdict that changed since preflight stops the run (changed-during-run); the question and companion are untouched",
    !g9.ok && g9.status === "stopped" && g9.stopCode === "changed-during-run" && (await get("productQuestions", "q1")).customerEmail === SECRET_EMAIL &&
      JSON.stringify(await get("productQuestionsPrivate", "q1")) === compG9,
    `${g9.status}/${g9.stopCode}`);

  await seedQ({ vendorId: "seller_2", productId: "p1", createdAt: ASKED });
  m = await mismatchRun();
  record("G10 seller mismatch on an already-clean public question: dry run and apply ok, clean 1, sellerMismatch 1, nothing written",
    m.dry.ok && m.dry.collections.productQuestions?.clean === 1 && m.dry.collections.productQuestions?.sellerMismatch === 1 &&
      m.app.ok && m.app.collections.productQuestions?.changed === 0 && m.app.collections.productQuestions?.sellerMismatch === 1 &&
      m.compUnchanged && JSON.stringify(m.pubBefore) === JSON.stringify(m.pubAfter),
    m.detail);

  // An existing companion WITHOUT productId is refused (blocking) before every
  // other companion rule — including the seller-mismatch exception — and is
  // never filled in. Each shape: dry run AND apply, whole database unchanged.
  const G11_PUBLIC = { customerEmail: SECRET_EMAIL, userId: "cust_ann" };
  const g11Cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["a indexed", { vendorId: "seller_1", userId: "cust_ann", createdAt: ASKED }, G11_PUBLIC],
    ["b not-yet-indexed", { vendorId: "seller_1", userId: "cust_ann" }, G11_PUBLIC],
    ["c seller-mismatch", { vendorId: "seller_2", userId: "cust_ann", createdAt: ASKED }, G11_PUBLIC],
    ["d product-gone", { vendorId: "seller_9", createdAt: ASKED }, { ...G11_PUBLIC, productId: "p_gone" }],
    ["e userId-only", { userId: "cust_ann" }, G11_PUBLIC],
  ];
  const g11Fail: string[] = [];
  for (const [name, companion, question] of g11Cases) {
    await seedQ(companion, question);
    const compBefore = JSON.stringify(await get("productQuestionsPrivate", "q1"));
    const before = await snapshot();
    const dry = await T.runCleanup(db, opts({ collections: ["productQuestions"] }), ops);
    const app = await T.runCleanup(db, opts({ collections: ["productQuestions"], apply: true }), ops);
    const pub = await get("productQuestions", "q1");
    const comp = await get("productQuestionsPrivate", "q1");
    const ok = [dry, app].every((x) => !x.ok && x.status === "refused-preflight" && x.stopCode === "preflight-refusal" &&
        x.collections.productQuestions?.refused === 1 &&
        JSON.stringify(x.collections.productQuestions?.refusedReasons) === JSON.stringify({ "companion-missing-product": 1 }) &&
        x.collections.productQuestions?.sellerMismatch === 0) &&
      (await snapshot()) === before && JSON.stringify(comp) === compBefore &&
      !("productId" in comp) && !("movedAt" in comp) && !("movedBy" in comp) &&
      pub.customerEmail === SECRET_EMAIL && pub.userId === "cust_ann" &&
      (await db.collection("audit_logs").get()).empty;
    if (!ok) g11Fail.push(`${name}: ${JSON.stringify({ dry: [dry.status, dry.stopCode, dry.collections.productQuestions], apply: [app.status, app.stopCode, app.collections.productQuestions] })}`);
  }
  record("G11 an existing companion with NO productId is refused (companion-missing-product, refused-preflight / preflight-refusal, sellerMismatch 0) in dry run and apply for all five shapes — (a) indexed, (b) not yet indexed, (c) seller mismatch, (d) product no longer exists, (e) userId only; productId never filled in, public customerEmail / userId kept, companion byte-identical, no audit entry, whole database unchanged",
    g11Fail.length === 0, g11Fail.join(" | "));

  await seedQ({ vendorId: "seller_1", productId: "p1", createdAt: ASKED, userId: "cust_ann" }, G11_PUBLIC);
  const pubG12 = JSON.stringify(await get("productQuestions", "q1"));
  let compG12AfterRace = "";
  const g12 = await T.runCleanup(db, opts({ collections: ["productQuestions"], apply: true }), ops, {
    // The companion loses its productId between preflight and the write.
    afterPreflight: async () => {
      await db.collection("productQuestionsPrivate").doc("q1").update({ productId: FieldValue.delete() });
      compG12AfterRace = JSON.stringify(await get("productQuestionsPrivate", "q1"));
    },
  });
  const compG12 = await get("productQuestionsPrivate", "q1");
  record("G12 companion-missing-product is re-checked INSIDE the apply transaction: a productId removed after preflight stops the run (stopped / refused); the public question is untouched and the companion is not modified (productId not restored, no movedAt / movedBy)",
    !g12.ok && g12.status === "stopped" && g12.stopCode === "refused" &&
      JSON.stringify(await get("productQuestions", "q1")) === pubG12 &&
      compG12AfterRace !== "" && JSON.stringify(compG12) === compG12AfterRace &&
      compG12.vendorId === "seller_1" && compG12.userId === "cust_ann" && "createdAt" in compG12 &&
      !("productId" in compG12) && !("movedAt" in compG12) && !("movedBy" in compG12) &&
      (await db.collection("audit_logs").get()).docs.every((d) => !(d.data().totals?.productQuestions?.changed > 0)),
    `${g12.status}/${g12.stopCode} ${JSON.stringify(g12.collections.productQuestions)}`);

  await seedQ({ vendorId: "seller_1", productId: "p1", createdAt: ASKED, userId: "cust_ann" });
  const before6 = await snapshot();
  const dry6 = await T.runCleanup(db, opts({ collections: ["productQuestions"] }), ops);
  const app6 = await T.runCleanup(db, opts({ collections: ["productQuestions"], apply: true }), ops);
  const unchanged6 = (await snapshot(ALL.filter((c) => c !== "audit_logs"))) === JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(before6)).filter(([c]) => c !== "audit_logs")));
  record("G6 a consistent, fully indexed companion is clean: dry run and apply ok, nothing rewritten (no movedAt)",
    dry6.ok && app6.ok && dry6.collections.productQuestions?.clean === 1 && app6.collections.productQuestions?.changed === 0 &&
      unchanged6 && !("movedAt" in (await get("productQuestionsPrivate", "q1"))),
    JSON.stringify({ dry: dry6.collections.productQuestions, apply: app6.collections.productQuestions?.changed }));

  await seedQ({ vendorId: "seller_1", productId: "p1", userId: "cust_ann" });
  const q7Before = JSON.stringify(await get("productQuestions", "q1"));
  const app7 = await T.runCleanup(db, opts({ collections: ["productQuestions"], apply: true }), ops);
  const c7 = await get("productQuestionsPrivate", "q1");
  record("G7 a consistent companion missing only createdAt is indexed: createdAt added, existing vendorId / productId / userId unchanged, public question untouched",
    app7.ok && app7.collections.productQuestions?.changed === 1 && c7.vendorId === "seller_1" && c7.productId === "p1" && c7.userId === "cust_ann" &&
      c7.createdAt?.toMillis?.() === ASKED.getTime() && JSON.stringify(await get("productQuestions", "q1")) === q7Before,
    JSON.stringify({ ok: app7.ok, reasons: app7.collections.productQuestions?.refusedReasons, keys: Object.keys(c7 || {}).sort() }));
}

// ---------------- vendors_public suppression metadata -> vendorPublicSuppressions ----------------
{
  const AT = new Date("2026-02-01T10:00:00Z");
  const META = { statusBeforeSuppression: "Approved", suppressedReason: "orphan public profile — no seller record", suppressedAt: AT, suppressedBy: "operator:secret-op" };
  async function seedV(profile: Record<string, unknown>, record?: Record<string, unknown>) {
    await clearAll();
    await db.collection("vendors_public").doc("vS").set({ uid: "vS", businessName: "Hidden Shop", city: "Pune", rating: 0, ...profile });
    if (record) await db.collection("vendorPublicSuppressions").doc("vS").set(record);
  }
  const vOpts = (over = {}) => opts({ collections: ["vendors_public"], ...over });

  // V1 full metadata moves, values unchanged; only the four fields leave the profile.
  await seedV({ status: "Blocked", ...META });
  const pubBefore = await get("vendors_public", "vS");
  const dry1 = await T.runCleanup(db, vOpts(), ops);
  const run1 = await T.runCleanup(db, vOpts({ apply: true }), ops);
  const pub1 = await get("vendors_public", "vS");
  const rec1 = await get("vendorPublicSuppressions", "vS");
  record("V1 suppression metadata moves (values unchanged, timestamp included) to admin-only vendorPublicSuppressions; the public profile keeps status Blocked and every other field; no operator id or reason left public",
    dry1.ok && dry1.collections.vendors_public?.wouldChange === 1 && run1.ok && run1.collections.vendors_public?.changed === 1 &&
      JSON.stringify(Object.keys(pub1).sort()) === JSON.stringify(["businessName", "city", "rating", "status", "uid"]) && pub1.status === "Blocked" &&
      ["uid", "businessName", "city", "rating", "status"].every((k) => JSON.stringify(pub1[k]) === JSON.stringify(pubBefore[k])) &&
      rec1?.statusBeforeSuppression === "Approved" && rec1?.suppressedReason === META.suppressedReason && rec1?.suppressedBy === "operator:secret-op" &&
      rec1?.suppressedAt?.toMillis?.() === AT.getTime() && !/secret-op|orphan public profile/.test(JSON.stringify(pub1)),
    JSON.stringify({ pub: Object.keys(pub1).sort(), rec: Object.keys(rec1 || {}).sort() }));

  // V2 inconsistent metadata (not Blocked, or no prior status) is refused; nothing written.
  const v2Cases: [string, Record<string, unknown>][] = [
    ["Approved profile carrying suppression metadata", { status: "Approved", ...META }],
    ["Blocked profile without statusBeforeSuppression", { status: "Blocked", suppressedReason: "x", suppressedBy: "op" }],
  ];
  const v2Bad: string[] = [];
  for (const [name, profile] of v2Cases) {
    await seedV(profile);
    const before = await snapshot();
    const d = await T.runCleanup(db, vOpts(), ops);
    const a = await T.runCleanup(db, vOpts({ apply: true }), ops);
    const ok = [d, a].every((r) => !r.ok && r.status === "refused-preflight" && r.collections.vendors_public?.refusedReasons["inconsistent-suppression"] === 1) &&
      (await snapshot()) === before;
    if (!ok) v2Bad.push(`${name}: ${JSON.stringify([d.collections.vendors_public?.refusedReasons, a.collections.vendors_public?.refusedReasons])}`);
  }
  record("V2 inconsistent suppression metadata (profile not Blocked, or no prior status) is refused in dry run and apply (inconsistent-suppression); nothing written", v2Bad.length === 0, v2Bad.join(" | "));

  // V3 an existing private record with DIFFERENT values is never overwritten.
  await seedV({ status: "Blocked", ...META }, { statusBeforeSuppression: "Approved", suppressedReason: "another reason", suppressedBy: "operator:other" });
  const before3 = await snapshot();
  const d3 = await T.runCleanup(db, vOpts(), ops);
  const a3 = await T.runCleanup(db, vOpts({ apply: true }), ops);
  record("V3 an existing vendorPublicSuppressions record with different values -> companion-conflict in dry run and apply; record and profile untouched",
    [d3, a3].every((r) => !r.ok && r.collections.vendors_public?.refusedReasons["companion-conflict"] === 1) && (await snapshot()) === before3 &&
      (await get("vendorPublicSuppressions", "vS")).suppressedReason === "another reason",
    JSON.stringify([d3.collections.vendors_public?.refusedReasons, a3.collections.vendors_public?.refusedReasons]));

  // V4 idempotent: a re-run after V1-style migration, and a profile suppressed by the NEW tool, are clean.
  await seedV({ status: "Blocked", ...META });
  await T.runCleanup(db, vOpts({ apply: true }), ops);
  const afterFirst = await snapshot(ALL.filter((c) => c !== "audit_logs"));
  const again = await T.runCleanup(db, vOpts({ apply: true }), ops);
  const rerunUnchanged = (await snapshot(ALL.filter((c) => c !== "audit_logs"))) === afterFirst;
  await seedV({ status: "Blocked" }, { ...META });
  const newFormatBefore = await snapshot(ALL.filter((c) => c !== "audit_logs"));
  const newFormat = await T.runCleanup(db, vOpts({ apply: true }), ops);
  record("V4 idempotent: a re-run changes nothing, and a profile suppressed by the current tool (status only + private record) is already clean",
    again.ok && again.collections.vendors_public?.changed === 0 && again.collections.vendors_public?.clean === 1 &&
      (await snapshot(ALL.filter((c) => c !== "audit_logs"))) === newFormatBefore && newFormat.ok && newFormat.collections.vendors_public?.clean === 1 &&
      newFormat.collections.vendors_public?.changed === 0 && rerunUnchanged,
    JSON.stringify({ again: again.collections.vendors_public, newFormat: newFormat.collections.vendors_public?.clean }));
}

// ---------------- duplicate historical reviews: reconciled, every review preserved ----------------
{
  const PRIV = ["customerEmail", "userEmail", "userId", "orderId", "vendorId"];
  const publicPart = (d: Record<string, unknown>) =>
    JSON.stringify(Object.fromEntries(Object.entries(d).filter(([k]) => !PRIV.includes(k)).sort(([a], [b]) => a.localeCompare(b))));
  const withoutMovedAt = (s: string) => {
    const o = JSON.parse(s);
    for (const c of Object.values(o) as Record<string, Record<string, unknown>>[]) for (const d of Object.values(c)) delete d.movedAt;
    return JSON.stringify(o);
  };
  async function seedDuplicates() {
    await clearAll();
    await db.collection("products").doc("p1").set({ title: "Bottle", vendorId: "seller_1" });
    const base = { productId: "p1", productName: "Bottle", vendorId: "seller_1", vendorName: "Shop One", userId: "cust_ann", orderId: "o1", customerName: "Ann Customer" };
    // THREE historical reviews by one customer for one order + product (the old app's check was client-side).
    await db.collection("reviews").doc("dA1").set({ ...base, rating: 5, review: "Love it", photos: ["https://example.invalid/a.jpg"], customerEmail: SECRET_EMAIL, createdAt: new Date("2025-01-01") });
    await db.collection("reviews").doc("dA2").set({ ...base, rating: 4, review: "Still good", photos: [], createdAt: new Date("2025-01-02") });
    await db.collection("reviews").doc("dA3").set({ ...base, rating: 1, review: "Broke later", photos: [], userEmail: "ann.other@example.com", createdAt: new Date("2025-02-01") });
    // Same customer, DIFFERENT order; DIFFERENT customer, same order id + product; uid without an order.
    await db.collection("reviews").doc("dAo9").set({ ...base, orderId: "o9", rating: 3, review: "Second purchase", photos: [] });
    await db.collection("reviews").doc("dB").set({ ...base, userId: "cust_bob", customerName: "Bob", rating: 2, review: "Meh", photos: [] });
    await db.collection("reviews").doc("dU").set({ productId: "p1", userId: "cust_ann", customerName: "Ann Customer", rating: 4, review: "No order id" });
  }
  const REVIEW_IDS = ["dA1", "dA2", "dA3", "dAo9", "dB", "dU"];

  await seedDuplicates();
  const before = Object.fromEntries((await db.collection("reviews").get()).docs.map((d) => [d.id, publicPart(d.data())]));
  const dry = await T.runCleanup(db, opts({ collections: ["reviews"] }), ops);
  const run = await T.runCleanup(db, opts({ apply: true, collections: ["reviews"] }), ops);
  const after = (await db.collection("reviews").get()).docs;
  record("R1 three historical reviews by one customer for one order + product: dry run and apply both succeed (no refusal); ALL reviews kept — none deleted, merged or hidden",
    dry.ok && dry.collections.reviews?.refused === 0 && run.ok && run.status === "complete" && run.collections.reviews?.changed === 6 &&
      after.length === 6 && REVIEW_IDS.every((id) => after.some((d) => d.id === id)),
    JSON.stringify({ dry: dry.collections.reviews?.refusedReasons, changed: run.collections.reviews?.changed }));
  record("R2 every original review is unchanged apart from the private fields: name, text, rating, photos, product, seller name and date byte-identical; all still publicly listed for the product",
    after.every((d) => publicPart(d.data()) === before[d.id] && PRIV.every((k) => !(k in d.data()))) &&
      (await db.collection("reviews").where("productId", "==", "p1").get()).size === 6);

  const ident = Object.fromEntries(await Promise.all(REVIEW_IDS.map(async (id) => [id, await get("reviewsPrivate", legacyIdentityId(id))])));
  const gA = await get("reviewsPrivate", reviewKey("cust_ann", "o1", "p1"));
  const gA9 = await get("reviewsPrivate", reviewKey("cust_ann", "o9", "p1"));
  const gB = await get("reviewsPrivate", reviewKey("cust_bob", "o1", "p1"));
  const guards = (await db.collection("reviewsPrivate").get()).docs.filter((d) => !d.id.startsWith("legacy_"));
  record("R3 each review has its OWN private identity record (uid, order, seller unchanged); one guard per customer + order + product lists ALL its reviews in order; different order / customer get their own guards; no guard without an order id",
    REVIEW_IDS.every((id) => ident[id]?.reviewId === id && ident[id]?.productId === "p1") &&
      ident.dA2.userId === "cust_ann" && ident.dA2.orderId === "o1" && ident.dA2.vendorId === "seller_1" && ident.dB.userId === "cust_bob" &&
      ident.dU.orderId === null && JSON.stringify(gA?.legacyReviewIds) === JSON.stringify(["dA1", "dA2", "dA3"]) &&
      gA?.userId === "cust_ann" && gA?.orderId === "o1" && JSON.stringify(gA9?.legacyReviewIds) === "[\"dAo9\"]" &&
      JSON.stringify(gB?.legacyReviewIds) === "[\"dB\"]" && guards.length === 3 && !JSON.stringify(Object.values(ident)).includes("example.com"),
    JSON.stringify(gA?.legacyReviewIds));

  const settled = await snapshot(ALL.filter((c) => c !== "audit_logs"));
  const rerun = await T.runCleanup(db, opts({ apply: true, collections: ["reviews"] }), ops);
  record("R4 re-running is a no-op (deterministic and idempotent): nothing to change, every document identical",
    rerun.ok && rerun.collections.reviews?.wouldChange === 0 && rerun.collections.reviews?.changed === 0 &&
      (await snapshot(ALL.filter((c) => c !== "audit_logs"))) === settled);

  // A partial failure part-way through the duplicates, then a re-run, ends in the same state as one clean run.
  await seedDuplicates();
  let n = 0;
  const broken = await T.runCleanup(db, opts({ apply: true, collections: ["reviews"] }), ops, { afterRead: () => { if (++n === 2) throw new Error("boom"); } });
  const resumed = await T.runCleanup(db, opts({ apply: true, collections: ["reviews"] }), ops);
  record("R5 a run that fails part-way through the duplicates resumes safely: the re-run completes and the result equals a single clean run (same reviews, identities and guard list)",
    !broken.ok && resumed.ok && withoutMovedAt(await snapshot(["reviews", "reviewsPrivate"])) === withoutMovedAt(JSON.stringify({
      reviews: JSON.parse(settled).reviews, reviewsPrivate: JSON.parse(settled).reviewsPrivate,
    })));

  // A guard the review API already created (a newer review) + historical duplicates of the same key.
  await seedDuplicates();
  const apiCreated = new Date("2026-06-01");
  await db.collection("reviews").doc("apiR").set({ productId: "p1", productName: "Bottle", vendorName: "Shop One", customerName: "Ann Customer", rating: 5, review: "via API", photos: [], createdAt: apiCreated });
  await db.collection("reviewsPrivate").doc(reviewKey("cust_ann", "o1", "p1")).set({ reviewId: "apiR", userId: "cust_ann", orderId: "o1", productId: "p1", vendorId: "seller_1", createdAt: apiCreated });
  const apiBefore = publicPart((await get("reviews", "apiR")) as Record<string, unknown>);
  const withGuard = await T.runCleanup(db, opts({ apply: true, collections: ["reviews"] }), ops);
  const gApi = await get("reviewsPrivate", reviewKey("cust_ann", "o1", "p1"));
  record("R6 an existing API guard for the same key is kept intact (its reviewId, seller and date unchanged) and the historical reviews are ADDED to it; all reviews preserved",
    withGuard.ok && gApi.reviewId === "apiR" && gApi.vendorId === "seller_1" && gApi.createdAt?.toMillis?.() === apiCreated.getTime() &&
      JSON.stringify(gApi.legacyReviewIds) === JSON.stringify(["dA1", "dA2", "dA3"]) &&
      publicPart((await get("reviews", "apiR")) as Record<string, unknown>) === apiBefore && (await db.collection("reviews").get()).size === 7,
    JSON.stringify({ ok: withGuard.ok, ids: gApi.legacyReviewIds, reasons: withGuard.collections.reviews?.refusedReasons }));

  // A guard whose identity does not match its key (corrupted / foreign) cannot be reconciled safely: refuse, write nothing.
  await seedDuplicates();
  await db.collection("reviewsPrivate").doc(reviewKey("cust_ann", "o1", "p1")).set({ reviewId: "zz", userId: "someone_else", orderId: "o1", productId: "p1" });
  const beforeBad = await snapshot();
  const bad = await T.runCleanup(db, opts({ apply: true, collections: ["reviews"] }), ops);
  record("R7 a guard whose identity contradicts its key is refused at preflight (companion-conflict): NOTHING written, every review untouched",
    !bad.ok && bad.status === "refused-preflight" && (bad.collections.reviews?.refusedReasons["companion-conflict"] ?? 0) >= 1 && (await snapshot()) === beforeBad,
    JSON.stringify(bad.collections.reviews?.refusedReasons));
}

// ---------------- partial failure, races, re-run ----------------
{
  await seed();
  let n = 0;
  const res = await T.runCleanup(db, opts({ apply: true, collections: ["reviews", "productQuestions"] }), ops, {
    afterRead: () => { if (++n === 2) throw new Error("boom"); },
  });
  const r1 = await get("reviews", "r1");
  const r2 = await get("reviews", "r2");
  const qL = await get("productQuestions", "q_legacy");
  record("P1 a failed write stops the run (no further documents); earlier documents stay cleaned, the failed one is untouched",
    !res.ok && res.status === "stopped" && /^write-failed/.test(res.stopCode || "") && !("customerEmail" in r1) && r2.userEmail !== undefined && qL.customerEmail === SECRET_EMAIL,
    res.stopCode);
  const rerun = await T.runCleanup(db, opts({ apply: true, collections: ["reviews", "productQuestions"] }), ops);
  record("P2 re-running after a partial failure completes the remaining documents",
    rerun.ok && !("userEmail" in (await get("reviews", "r2"))) && !("customerEmail" in (await get("productQuestions", "q_legacy"))));

  await seed();
  const race = await T.runCleanup(db, opts({ apply: true, collections: ["productQuestions"] }), ops, {
    afterPreflight: async () => {
      await db.collection("productQuestions").doc("q_mobile").update({ customerEmail: SECRET_EMAIL });
    },
  });
  record("P3 a document that changed between preflight and write is re-read and re-validated: a different removal set stops the run",
    !race.ok && race.stopCode === "changed-during-run", race.stopCode);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
