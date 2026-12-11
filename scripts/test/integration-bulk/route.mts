/*
 * LOCAL-ONLY emulator regression harness — INTEGRATION (main + PR #20 + PR #21
 * + Combo Stage 5A/6A): Bulk Edit and Bulk Create against Combo tax privacy,
 * the private cost price and the seller email gate.
 *
 * Proves, through the real routes (app/api/seller/bulk-edit-products,
 * app/api/seller/bulk-create-products):
 *   - Bulk Edit uses the SAME shared edit rules as the product form
 *     (lib/products/sellerProductUpdate): a Combo's HSN / GST rate are never
 *     exported, never written to the public product, are written only to
 *     productTaxPrivate, are compared with the private declaration (re-sent
 *     values are "unchanged"), and a change on a live Combo goes back to
 *     review; legacy public copies are moved off the product in the same
 *     write, and an inconsistent legacy copy or another seller's private
 *     record refuses the row with nothing written; ₹499 holds for a Combo;
 *     "check" writes nothing, the private record included.
 *   - costPrice (PR #20, integration policy B): not a Bulk Edit column; a
 *     bulk edit never loses it — productPrivate is kept and a legacy public
 *     copy is moved into it.
 *   - Bulk Create can never make a Combo: listingType / setContents in a row
 *     are refused and nothing is created.
 *   - PR #21: both bulk routes refuse a seller whose email is not verified.
 *   - Seller authorization boundary: apply re-checks the seller (one Approved
 *     record + the canonical readSellerApproval check) and ownership INSIDE
 *     each write transaction; changes injected after the request-level check
 *     and before the transaction are refused there (deterministic hook on the
 *     shared Firestore instance's runTransaction).
 *
 * Run:  npm test -- integration-bulk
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

// Emulator documents and JSON response bodies are read loosely in this
// harness (one alias, one suppression, instead of untyped values throughout).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Loose, init?: Loose) => {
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
const { POST: editRoute } = await import("../../../app/api/seller/bulk-edit-products/route.ts");
const { POST: createRoute } = await import("../../../app/api/seller/bulk-create-products/route.ts");
const { draftFromRow, withImages } = await import("../../../lib/products/bulkUpload.ts");
const { selectFirebaseConfig } = await import("../../../lib/firebaseConfig.ts");
const { Timestamp } = await import("firebase-admin/firestore");

const db = getAdminDb();
const BUCKET = selectFirebaseConfig().storageBucket;

type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const COLLECTIONS = ["products", "vendors", "vendors_public", "counters", "rateLimits", "notifications", "productTaxPrivate", "productPrivate"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const A = "int_bulk_a", B = "int_bulk_b", U = "int_bulk_unverified";
const PUBLIC_TAX = ["hsn", "gstRate", "gstPercent", "comboTaxReview"];

async function call(fn: (r: Request) => Promise<Response>, url: string, uid: string | null, body: unknown, verified = true) {
  const res = await fn(new Request(url, {
    method: "POST",
    headers: { ...(uid ? { authorization: `Bearer test:${uid}:${uid}@example.com:${verified}` } : {}), "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json().catch(() => ({})) as Loose };
}
const edit = (uid: string, body: unknown, verified = true) => call(editRoute, "http://x/api/seller/bulk-edit-products", uid, body, verified);
const create = (uid: string, body: unknown, verified = true) => call(createRoute, "http://x/api/seller/bulk-create-products", uid, body, verified);

const getP = async (id: string) => (await db.collection("products").doc(id).get()).data() as Loose;
const getTax = async (id: string) => (await db.collection("productTaxPrivate").doc(id).get()).data() as Loose;
const getPriv = async (id: string) => (await db.collection("productPrivate").doc(id).get()).data() as Loose;
const statusOf = (res: Loose) => (res.body.results || []).map((r: Loose) => `${r.rowNumber}:${r.status}`).join(",");
const rowOf = (res: Loose, n: number) => (res.body.results || []).find((r: Loose) => r.rowNumber === n) || {};
const errOf = (res: Loose, n: number) => (rowOf(res, n).errors || []).join(" ");
const noPublicTax = (p: Loose) => PUBLIC_TAX.every((f) => !(f in p));

const base = (vendorId: string, n: number, extra: Record<string, unknown> = {}) => ({
  vendorId, vendorName: `Shop ${vendorId}`, productNumber: `PIN${String(n).padStart(6, "0")}`, sku: `ISKU-${n}`, title: `Product ${n}`,
  approvalStatus: "approved", approved: true, active: true, featured: false, mrp: 999, sellingPrice: 799, stock: 10,
  returnDays: 7, weight: 0.5, discount: 20, variants: [], sales: 0, createdAt: Timestamp.now(),
  categoryId: "FASHION", subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS", ...extra,
});
const ITEMS = [{ itemId: "i_00000000000000a1", name: "Kurti", qty: 1 }, { itemId: "i_00000000000000a2", name: "Pant", qty: 1 }];
const combo = (vendorId: string, n: number, extra: Record<string, unknown> = {}) =>
  base(vendorId, n, { listingType: "set", setContents: ITEMS, title: `Combo ${n}`, ...extra });
const taxDoc = (vendorId: string, hsn = "6204", gstRate = 5) => ({
  vendorId, combo: { hsn, gstRate },
  items: Object.fromEntries(ITEMS.map((i) => [i.itemId, { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: Timestamp.fromMillis(1_700_000_000_000) }])),
  updatedAt: Timestamp.fromMillis(1_700_000_000_000),
});

async function seed() {
  for (const uid of [A, B, U]) {
    await db.collection("vendors").doc(uid).set({ uid, email: `${uid}@example.com`, businessName: `Shop ${uid}`, status: "Approved", kycStatus: "Approved",
      // a complete tax profile (same fixture as scripts/test/bulk-upload/route.mts): listing is allowed
      taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" }, taxVerificationStatus: "VERIFIED" });
  }
  const set = (col: string, id: string, data: Record<string, unknown>) => db.collection(col).doc(id).set(data);
  await set("products", "c_live", combo(A, 1));                         await set("productTaxPrivate", "c_live", taxDoc(A));
  await set("products", "c_live_hsn", combo(A, 2));                     await set("productTaxPrivate", "c_live_hsn", taxDoc(A));
  await set("products", "c_pending", combo(A, 3, { approvalStatus: "pending", approved: false, active: false }));
  await set("productTaxPrivate", "c_pending", taxDoc(A));
  await set("products", "c_legacy", combo(A, 4, { hsn: "6204", gstRate: 5, gstPercent: 5 }));                // consistent legacy public copy
  await set("products", "c_conflict", combo(A, 5, { gstRate: 5, gstPercent: 12 }));                         // inconsistent legacy copy
  await set("products", "c_foreign_tax", combo(A, 6));                  await set("productTaxPrivate", "c_foreign_tax", taxDoc(B));
  await set("products", "c_floor", combo(A, 7));                        await set("productTaxPrivate", "c_floor", taxDoc(A));
  await set("products", "c_same", combo(A, 8));                         await set("productTaxPrivate", "c_same", taxDoc(A, "6204", 5));
  await set("products", "s_cost", base(A, 9, { hsn: "9405", gstRate: 12 }));      await set("productPrivate", "s_cost", { costPrice: 300, vendorId: A });
  await set("products", "s_legacy_cost", base(A, 10, { hsn: "9405", gstRate: 12, costPrice: 250 }));
}

try {
  await clearAll();
  await seed();

  // ============ PR #21 gate on both bulk routes ============
  const ge = await edit(U, { mode: "export" }, false);
  const gc = await create(U, { mode: "check", rows: [] }, false);
  record("1 PR #21: unverified seller email -> 403 on Bulk Edit and on Bulk Create", ge.status === 403 && gc.status === 403, `${ge.status},${gc.status}`);

  // ============ Export ============
  const exp = await edit(A, { mode: "export" });
  const byId = new Map<string, Loose>((exp.body.rows || []).map((r: Loose) => [r.productId, r]));
  const v = (id: string) => byId.get(id)?.version as string;
  const exportedComboValues = ["c_live", "c_pending", "c_same"].map((id) => byId.get(id)?.values || {});
  record("2 export: a Combo's private HSN / GST rate are never exported (blank cells), single products' are; no costPrice column",
    exp.status === 200 && exportedComboValues.every((x) => !("hsn" in x) && !("gstRate" in x)) &&
    byId.get("s_cost")?.values?.hsn === "9405" && (exp.body.rows || []).every((r: Loose) => !("costPrice" in (r.values || {}))),
    JSON.stringify(exportedComboValues[0]));

  const row = (rowNumber: number, productId: string, values: Record<string, unknown>) => ({ rowNumber, productId, version: v(productId), values });
  const rows = [
    row(2, "c_live", { stock: 20 }),                      // blank HSN / GST cells: keep
    row(3, "c_live_hsn", { hsn: "62041100" }),            // Combo HSN change on a live Combo
    row(4, "c_pending", { gstRate: 12 }),                  // Combo GST change, pending Combo
    row(5, "c_legacy", { stock: 15 }),                    // legacy public copy moved
    row(6, "c_conflict", { stock: 15 }),                  // inconsistent legacy -> refused
    row(7, "c_foreign_tax", { stock: 15 }),               // private record of another seller -> refused
    row(8, "c_floor", { sellingPrice: 498 }),             // ₹499
    row(9, "c_same", { hsn: "6204", gstRate: 5 }),        // re-sent own declaration -> unchanged
    row(10, "s_cost", { stock: 30 }),                     // private costPrice kept
    row(11, "s_legacy_cost", { stock: 30 }),              // legacy public costPrice moved, not lost
  ];
  const ids = rows.map((r) => r.productId);
  const snapshot = async () => JSON.stringify(await Promise.all(ids.map(async (id) => [await getP(id), await getTax(id) ?? null, await getPriv(id) ?? null])));

  // ============ Check: verdicts, nothing written ============
  const before = await snapshot();
  const chk = await edit(A, { mode: "check", rows });
  record("3 check: per-row verdicts; NOTHING written (products, productTaxPrivate, productPrivate)",
    chk.status === 200 && statusOf(chk) === "2:ready,3:ready,4:ready,5:ready,6:error,7:error,8:error,9:unchanged,10:ready,11:ready" &&
    (await snapshot()) === before, statusOf(chk));
  record("4 check: a live Combo's HSN change is flagged for review; a stock change is not",
    rowOf(chk, 3).reReview === true && rowOf(chk, 2).reReview === false, `${rowOf(chk, 3).reReview},${rowOf(chk, 2).reReview}`);

  // ============ Apply ============
  const app = await edit(A, { mode: "apply", rows });
  record("5 apply: same verdicts, valid rows updated",
    app.status === 200 && statusOf(app) === "2:updated,3:updated,4:updated,5:updated,6:error,7:error,8:error,9:unchanged,10:updated,11:updated", statusOf(app));

  const cLive = await getP("c_live"), tLive = await getTax("c_live");
  record("6 Combo stock edit: stock written; no public hsn / gstRate / gstPercent / comboTaxReview; private record untouched",
    cLive.stock === 20 && noPublicTax(cLive) && JSON.stringify(tLive) === JSON.stringify(taxDoc(A)) && cLive.approvalStatus === "approved",
    JSON.stringify({ stock: cLive.stock, tax: tLive?.combo }));

  const cHsn = await getP("c_live_hsn"), tHsn = await getTax("c_live_hsn");
  record("7 Combo HSN change: written ONLY to productTaxPrivate; never public; live Combo back to pending review (comboTax)",
    noPublicTax(cHsn) && tHsn?.combo?.hsn === "62041100" && tHsn?.combo?.gstRate === 5 && tHsn?.vendorId === A &&
    cHsn.approvalStatus === "pending" && cHsn.active === false && (cHsn.reReviewFields || []).includes("comboTax"),
    JSON.stringify({ combo: tHsn?.combo, st: cHsn.approvalStatus, rr: cHsn.reReviewFields }));

  const cPend = await getP("c_pending"), tPend = await getTax("c_pending");
  record("8 Combo GST change on a pending Combo: private gstRate 12, never public; item declarations kept with their status",
    noPublicTax(cPend) && tPend?.combo?.gstRate === 12 && tPend?.combo?.hsn === "6204" &&
    JSON.stringify(tPend?.items) === JSON.stringify(taxDoc(A).items), JSON.stringify(tPend?.combo));

  const cLeg = await getP("c_legacy"), tLeg = await getTax("c_legacy");
  record("9 legacy Combo: the consistent public copy is MOVED into productTaxPrivate in the same write (values unchanged) and removed from the product",
    cLeg.stock === 15 && noPublicTax(cLeg) && tLeg?.combo?.hsn === "6204" && tLeg?.combo?.gstRate === 5 && tLeg?.vendorId === A,
    JSON.stringify({ pub: PUBLIC_TAX.filter((f) => f in cLeg), tax: tLeg?.combo }));

  const cConf = await getP("c_conflict");
  record("10 inconsistent legacy copy (gstRate 5 / gstPercent 12): row refused with the support message; product unchanged; no private record created",
    cConf.stock === 10 && cConf.gstPercent === 12 && cConf.gstRate === 5 && !(await getTax("c_conflict")) &&
    /need to be checked by YOMICO/.test(errOf(app, 6)) && !/12|5%/.test(errOf(app, 6)), errOf(app, 6));
  record("11 another seller's private record: row refused, product and that record unchanged",
    (await getP("c_foreign_tax")).stock === 10 && (await getTax("c_foreign_tax"))?.vendorId === B && /need to be checked/.test(errOf(app, 7)), errOf(app, 7));
  record("12 ₹499 minimum applies to a Combo in Bulk Edit", (await getP("c_floor")).sellingPrice === 799 && /at least ₹499/.test(errOf(app, 8)), errOf(app, 8));

  const sCost = await getP("s_cost"), pCost = await getPriv("s_cost");
  record("13 policy B: bulk edit keeps productPrivate.costPrice (300) and never puts costPrice on the public product",
    sCost.stock === 30 && !("costPrice" in sCost) && pCost?.costPrice === 300, JSON.stringify(pCost));
  const sLeg = await getP("s_legacy_cost"), pLeg = await getPriv("s_legacy_cost");
  record("14 policy B: a legacy public costPrice is moved into productPrivate by a bulk edit (not silently lost)",
    sLeg.stock === 30 && !("costPrice" in sLeg) && pLeg?.costPrice === 250 && pLeg?.vendorId === A, JSON.stringify(pLeg));

  const stamp = (await getP("c_live_hsn")).updatedAt?.toMillis?.();
  const exp2 = await edit(A, { mode: "export" });
  const v2 = new Map<string, string>((exp2.body.rows || []).map((r: Loose) => [r.productId, r.version]));
  const again = await edit(A, { mode: "apply", rows: [{ rowNumber: 2, productId: "c_live_hsn", version: v2.get("c_live_hsn"), values: { hsn: "62041100" } }] });
  record("15 re-applying a Combo's (private) HSN -> unchanged, nothing written",
    statusOf(again) === "2:unchanged" && (await getP("c_live_hsn")).updatedAt?.toMillis?.() === stamp, statusOf(again));

  const costCol = await edit(A, { mode: "check", rows: [{ rowNumber: 2, productId: "s_cost", version: v2.get("s_cost"), values: { costPrice: 1 } }] });
  record("16 costPrice is not a Bulk Edit column (refused)", /can't be changed with Bulk Edit: costPrice/.test(errOf(costCol, 2)), errOf(costCol, 2));

  // ============ Bulk Create can't make a Combo ============
  const photo = (name: string) => `https://firebasestorage.googleapis.com/v0/b/${BUCKET}/o/${encodeURIComponent(`products/${A}/${name}`)}?alt=media&token=t`;
  const draft = draftFromRow({ rowNumber: 2, cells: {
    sku: "INT-C-1", title: "Hidden Combo", description: "Bulk row.", brand: "Lumo", categoryCode: "MEN_TSHIRT_ROUND_NECK",
    mrp: 999, sellingPrice: 799, stock: 10, gstRate: 12, imageFiles: "a.jpg",
  } as never });
  if (draft.errors.length) throw new Error(`fixture row invalid: ${draft.errors.join("; ")}`);
  const good = withImages(draft.product, [photo("c1.jpg")]);
  const countA = async () => (await db.collection("products").where("vendorId", "==", A).get()).size;
  const n0 = await countA();
  const ok = await create(A, { mode: "check", rows: [{ rowNumber: 2, product: good }] });
  record("17 control: the same bulk row without hidden fields is valid", ok.status === 200 && statusOf(ok) === "2:ready", `${ok.status} ${statusOf(ok)} ${JSON.stringify(ok.body).slice(0, 300)}`);
  const hidden = await create(A, { mode: "import", rows: [
    { rowNumber: 2, product: { ...good, listingType: "set" } },
    { rowNumber: 3, product: { ...good, sku: "INT-C-2", setContents: ITEMS } },
    { rowNumber: 4, product: { ...good, sku: "INT-C-3", listingType: "set", setContents: ITEMS } },
  ] });
  const created = (await db.collection("products").where("vendorId", "==", A).get()).docs.map((d) => d.data());
  record("18 Bulk Create: a row carrying listingType and/or setContents is refused; no product created; no Combo exists from bulk",
    hidden.status === 200 && statusOf(hidden) === "2:error,3:error,4:error" && (await countA()) === n0 &&
    !created.some((p: Loose) => p.sku?.startsWith?.("INT-C")) && /listingType/.test(errOf(hidden, 2)) && /setContents/.test(errOf(hidden, 3)),
    `${statusOf(hidden)} | ${errOf(hidden, 2)} | ${errOf(hidden, 3)}`);
  // ============ Seller authorization boundary (apply re-checks INSIDE each write transaction) ============
  // Deterministic injection: the harness wraps the shared Firestore instance's
  // runTransaction (getAdminDb() returns this same instance). Inside every
  // ROW transaction (the rate limiter's transaction, on rateLimits/*, is
  // skipped), `beforeTx` runs after the transaction has started and BEFORE its
  // first read — i.e. after the route's request-level seller gate has passed —
  // and commits a change with a plain write outside the transaction. The only
  // check that can see that change is the one the transaction itself makes.
  const C = "int_bulk_auth_c";
  const realRunTx = db.runTransaction.bind(db);
  let beforeTx: ((call: number) => Promise<void>) | null = null;
  let txCalls = 0; // row transactions (attempts) reached
  // Concurrent case: started (NOT awaited) right after a row transaction's
  // first read (its seller check) has returned, while that transaction is
  // still open.
  let afterSellerRead: (() => Promise<unknown>) | null = null;
  let pendingWrite: Promise<unknown> | null = null;
  (db as Loose).runTransaction = (fn: Loose, opts?: Loose) =>
    realRunTx(async (tx: Loose) => {
      let first = true;
      const proxy = new Proxy(tx, {
        get(target: Loose, key: string | symbol) {
          if (key === "get") {
            return async (refOrQuery: Loose) => {
              let rowFirst = false;
              if (first) {
                first = false;
                const path = String(refOrQuery?.path ?? "");
                if (!path.startsWith("rateLimits/")) {
                  rowFirst = true;
                  txCalls++;
                  if (beforeTx) await beforeTx(txCalls);
                }
              }
              const res = await target.get(refOrQuery);
              if (rowFirst && afterSellerRead) {
                const w = afterSellerRead;
                afterSellerRead = null;
                pendingWrite = w();
              }
              return res;
            };
          }
          const v = target[key];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      return fn(proxy);
    }, opts);
  const vendorRef = db.collection("vendors").doc(C);
  const setSeller = (status: string) => vendorRef.set({ uid: C, email: `${C}@example.com`, businessName: "Shop C", status, kycStatus: "Approved" });
  const resetAuth = async () => {
    beforeTx = null; txCalls = 0;
    await setSeller("Approved");
    await db.collection("vendors_public").doc(C).delete();
    for (const d of (await db.collection("vendors").where("uid", "==", C).get()).docs) if (d.id !== C) await d.ref.delete();
    await db.collection("products").doc("auth_1").set(base(C, 501, { hsn: "9405", gstRate: 12 }));
    await db.collection("products").doc("auth_2").set(base(C, 502, { hsn: "9405", gstRate: 12 }));
    await db.collection("products").doc("auth_combo").set(combo(C, 503));
    await db.collection("productTaxPrivate").doc("auth_combo").set(taxDoc(C));
  };
  const authRows = async (ids: string[], values: Record<string, unknown>) => {
    const e = await edit(C, { mode: "export" });
    const vv = new Map<string, string>((e.body.rows || []).map((r: Loose) => [r.productId, r.version]));
    return ids.map((id, i) => ({ rowNumber: i + 2, productId: id, version: vv.get(id), values }));
  };
  const same = async (id: string, snap: string) => JSON.stringify(await getP(id)) === snap;

  // 19 permitted control: approved seller, injection hook armed with a no-op -> updated, in a transaction
  await resetAuth();
  {
    const rowsC = await authRows(["auth_1"], { stock: 21 });
    beforeTx = async () => {};
    const r = await edit(C, { mode: "apply", rows: rowsC });
    record("19 permitted: an approved seller's apply runs in a transaction (hook reached) and updates the row",
      statusOf(r) === "2:updated" && txCalls === 1 && (await getP("auth_1")).stock === 21, `${statusOf(r)} tx=${txCalls}`);
  }

  // 20 approval removed between PREVIEW and APPLY (between requests): preview ready, apply refused at the request gate
  await resetAuth();
  {
    const rowsC = await authRows(["auth_1"], { stock: 22 });
    const chk = await edit(C, { mode: "check", rows: rowsC });
    await setSeller("Blocked");
    const before = JSON.stringify(await getP("auth_1"));
    const r = await edit(C, { mode: "apply", rows: rowsC });
    record("20 seller blocked between preview and apply: preview said ready, apply -> 403, nothing written",
      statusOf(chk) === "2:ready" && r.status === 403 && /not approved/.test(r.body.error) && (await same("auth_1", before)), `${statusOf(chk)} -> ${r.status}`);
  }

  // 21 blocked AFTER the request gate passed, BEFORE the write transaction: only the in-transaction check can refuse
  await resetAuth();
  {
    const rowsC = await authRows(["auth_1"], { stock: 23 });
    const before = JSON.stringify(await getP("auth_1"));
    beforeTx = async () => { await setSeller("Blocked"); };
    const r = await edit(C, { mode: "apply", rows: rowsC });
    record("21 blocked after the request-level check passed: the transaction's own seller read refuses the row; product unchanged",
      r.status === 200 && statusOf(r) === "2:error" && /not approved to change products/.test(errOf(r, 2)) && (await same("auth_1", before)),
      `${r.status} ${statusOf(r)} ${errOf(r, 2)}`);
  }

  // 22 only the vendors_public mirror blocked, after the request gate: the canonical check inside the transaction refuses
  await resetAuth();
  {
    const rowsC = await authRows(["auth_1"], { stock: 24 });
    const before = JSON.stringify(await getP("auth_1"));
    beforeTx = async () => { await db.collection("vendors_public").doc(C).set({ status: "Blocked" }); };
    const r = await edit(C, { mode: "apply", rows: rowsC });
    record("22 vendors_public mirror blocked after the request gate: refused inside the transaction (canonical readSellerApproval), unchanged",
      statusOf(r) === "2:error" && /not approved/.test(errOf(r, 2)) && (await same("auth_1", before)), `${statusOf(r)} ${errOf(r, 2)}`);
  }

  // 23 mirror blocked BEFORE preview: the read-only preview itself refuses (403), writes nothing
  await resetAuth();
  {
    const rowsC = await authRows(["auth_1"], { stock: 25 });
    await db.collection("vendors_public").doc(C).set({ status: "Blocked" });
    const before = JSON.stringify(await getP("auth_1"));
    const r = await edit(C, { mode: "check", rows: rowsC });
    record("23 preview with a blocked mirror -> 403 (canonical check on the read-only path); nothing written",
      r.status === 403 && (await same("auth_1", before)), `${r.status} ${r.body.error}`);
  }

  // 24 blocked between row 1's transaction and row 2's: row 1 committed while approved, row 2 refused
  await resetAuth();
  {
    const rowsC = await authRows(["auth_1", "auth_2"], { stock: 26 });
    const before2 = JSON.stringify(await getP("auth_2"));
    beforeTx = async (call) => { if (call === 2) await setSeller("Blocked"); };
    const r = await edit(C, { mode: "apply", rows: rowsC });
    record("24 blocked mid-apply: row 1 (approved at its commit) updated; row 2 refused by its own transaction; row 2 unchanged",
      statusOf(r) === "2:updated,3:error" && (await getP("auth_1")).stock === 26 && (await same("auth_2", before2)), statusOf(r));
  }

  // 25 ownership moved to another seller after preview, before the transaction: refused as not yours
  await resetAuth();
  {
    const rowsC = await authRows(["auth_1"], { stock: 27 });
    beforeTx = async () => { await db.collection("products").doc("auth_1").update({ vendorId: B }); };
    const r = await edit(C, { mode: "apply", rows: rowsC });
    const p = await getP("auth_1");
    record("25 product ownership changed before the transaction: refused ('not found in your products'), stock untouched",
      statusOf(r) === "2:error" && /not found in your products/.test(errOf(r, 2)) && p.stock === 10 && p.vendorId === B, `${statusOf(r)} ${errOf(r, 2)}`);
  }

  // 26 a second vendors record appears before the transaction: refused with the duplicate-record message
  await resetAuth();
  {
    const rowsC = await authRows(["auth_1"], { stock: 28 });
    const before = JSON.stringify(await getP("auth_1"));
    beforeTx = async () => { await db.collection("vendors").add({ uid: C, status: "Approved" }); };
    const r = await edit(C, { mode: "apply", rows: rowsC });
    record("26 a duplicate vendors record appears before the transaction: refused (more than one record), unchanged",
      statusOf(r) === "2:error" && /more than one record/.test(errOf(r, 2)) && (await same("auth_1", before)), `${statusOf(r)} ${errOf(r, 2)}`);
  }

  // 27 Combo row, seller blocked before the transaction: nothing written — product AND productTaxPrivate untouched
  await resetAuth();
  {
    const rowsC = await authRows(["auth_combo"], { hsn: "62041100" });
    const beforeP = JSON.stringify(await getP("auth_combo")), beforeT = JSON.stringify(await getTax("auth_combo"));
    beforeTx = async () => { await setSeller("Blocked"); };
    const r = await edit(C, { mode: "apply", rows: rowsC });
    record("27 Combo HSN change with the seller blocked before the transaction: refused; product and productTaxPrivate unchanged",
      statusOf(r) === "2:error" && (await same("auth_combo", beforeP)) && JSON.stringify(await getTax("auth_combo")) === beforeT, statusOf(r));
  }

  // 28 re-approved -> permitted again (the refusal is the live status, not a sticky flag)
  await resetAuth();
  {
    await setSeller("Blocked");
    await setSeller("Approved");
    const rowsC = await authRows(["auth_combo"], { hsn: "62041100" });
    const r = await edit(C, { mode: "apply", rows: rowsC });
    const t = await getTax("auth_combo"), p = await getP("auth_combo");
    record("28 seller re-approved: the same Combo change is applied — private HSN only, never public",
      statusOf(r) === "2:updated" && t?.combo?.hsn === "62041100" && noPublicTax(p), `${statusOf(r)} ${JSON.stringify(t?.combo)}`);
  }
  // 29 TRULY concurrent: the block is written while the row transaction is
  // open, after its seller read. Which commits first is Firestore's choice
  // (not forced by the harness), so the assertion is on serializability:
  //   (a) the row committed BEFORE the block (approved at its commit), or
  //   (b) the transaction was retried / refused after the block, unchanged.
  // Never: the product update committing AFTER the block's commit.
  await resetAuth();
  {
    const rowsC = await authRows(["auth_1"], { stock: 29 });
    const before = JSON.stringify(await getP("auth_1"));
    afterSellerRead = () => setSeller("Blocked");
    const r = await edit(C, { mode: "apply", rows: rowsC });
    const wr = (await Promise.race([pendingWrite, new Promise((_, rej) => setTimeout(() => rej(new Error("block write did not complete")), 30_000))])) as Loose;
    const ns = (t: Loose) => (t ? BigInt(t.seconds) * 1_000_000_000n + BigInt(t.nanoseconds) : null); // ms ties are common
    const blockAt = ns(wr?.writeTime);
    const snap = await db.collection("products").doc("auth_1").get();
    const productAt = ns(snap.updateTime);
    const updated = statusOf(r) === "2:updated";
    const outcome = updated
      ? (productAt !== null && blockAt !== null && productAt < blockAt && snap.data()?.stock === 29 ? "a: update committed before the block" : "VIOLATION: update committed after the block")
      : (/not approved/.test(errOf(r, 2)) && (await same("auth_1", before)) ? "b: refused after the block, unchanged" : "unexpected");
    record("29 concurrent block during an open row transaction: the outcome is serializable (update before the block, or refused after it)",
      outcome.startsWith("a:") || outcome.startsWith("b:"), `${outcome} (product@${productAt} block@${blockAt}, ${statusOf(r)})`);
  }
  pendingWrite = null;
  beforeTx = null;
  (db as Loose).runTransaction = realRunTx;

} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
