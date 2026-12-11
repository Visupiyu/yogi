/*
 * LOCAL-ONLY emulator harness — Combo private tax record integrity for SELLER
 * EDITS (PR #23 follow-up), through the real routes:
 *   app/api/seller/update-product                (product form)
 *   app/api/seller/bulk-edit-products  "check"   (preview, read-only)
 *   app/api/seller/bulk-edit-products  "apply"   (re-read INSIDE each row's transaction)
 *
 * Proves:
 *   - absent record + consistent legacy public copy: allowed (legacy policy) —
 *     the legacy copy is moved into a new private record
 *   - valid record (with or without a consistent legacy copy): allowed
 *   - malformed / incomplete record (missing vendorId, missing Combo HSN,
 *     missing / unsupported Combo GST rate, malformed items map, invalid item
 *     declaration, empty document), another seller's record, and a legacy
 *     copy conflicting with the private record: refused (409 on the product
 *     form, an error row in Bulk Edit), with NOTHING written — the product,
 *     its legacy public tax fields and the private record are byte-for-byte
 *     unchanged, no notification, no productPrivate
 *   - Bulk apply validates the record INSIDE the write transaction: a record
 *     made malformed after the preview (deterministic hook) is refused there
 *     and is not repaired
 *
 * Demo project only (demo-yomico-test), loopback emulator only. Both Combo
 * feature switches stay OFF (edits of existing Combos do not need them).
 *
 * Run:  npm test -- combo-tax-integrity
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
delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;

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
const { POST: updateRoute } = await import("../../../app/api/seller/update-product/route.ts");
const { POST: bulkRoute } = await import("../../../app/api/seller/bulk-edit-products/route.ts");
const { COMBO_TAX_NEEDS_REVIEW_MESSAGE } = await import("../../../lib/products/comboTax.ts");
const { Timestamp, FieldValue } = await import("firebase-admin/firestore");

const db = getAdminDb();

type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

const TAX = "productTaxPrivate";
const COLLECTIONS = ["products", "vendors", "vendors_public", "counters", "rateLimits", "notifications", TAX, "productPrivate"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const A = "cti_seller_a", B = "cti_seller_b";
const LEGACY_FIELDS = ["hsn", "gstRate", "gstPercent"];

async function call(fn: (r: Request) => Promise<Response>, url: string, uid: string, body: unknown) {
  const res = await fn(new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer test:${uid}:${uid}@example.com:true`, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json().catch(() => ({})) as Loose };
}
const update = (productId: string, product: Record<string, unknown>) =>
  call(updateRoute, "http://x/api/seller/update-product", A, { productId, product });
const bulk = (body: unknown) => call(bulkRoute, "http://x/api/seller/bulk-edit-products", A, body);

const getP = async (id: string) => (await db.collection("products").doc(id).get()).data() as Loose;
const getTax = async (id: string) => { const s = await db.collection(TAX).doc(id).get(); return s.exists ? s.data() : "ABSENT"; };
const getPriv = async (id: string) => { const s = await db.collection("productPrivate").doc(id).get(); return s.exists ? s.data() : "ABSENT"; };
const state = async (id: string) => JSON.stringify([await getP(id), await getTax(id), await getPriv(id)]);
const notificationCount = async () => (await db.collection("notifications").get()).size;

const ITEMS = [{ itemId: "i_00000000000000a1", name: "Kurti", qty: 1 }, { itemId: "i_00000000000000a2", name: "Pant", qty: 1 }];
const T0 = Timestamp.fromMillis(1_700_000_000_000);
let n = 0;
const combo = (extra: Record<string, unknown> = {}) => ({
  vendorId: A, vendorName: "Shop A", productNumber: `PCT${String(++n).padStart(6, "0")}`, sku: `CTI-${n}`, title: `Combo ${n}`,
  approvalStatus: "approved", approved: true, active: true, featured: false, mrp: 999, sellingPrice: 799, stock: 10,
  returnDays: 7, weight: 0.5, discount: 20, variants: [], sales: 0, createdAt: T0,
  categoryId: "FASHION", subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS",
  listingType: "set", setContents: ITEMS, ...extra,
});
const LEGACY = { hsn: "6204", gstRate: 5, gstPercent: 5 };
const validTax = (vendorId = A) => ({
  vendorId, combo: { hsn: "6204", gstRate: 5 },
  items: Object.fromEntries(ITEMS.map((i) => [i.itemId, { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 }])),
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T0 },
  updatedAt: T0,
});
const tax = (f: (d: Loose) => void) => { const d: Loose = validTax(); f(d); return d; };

// [name, public legacy copy?, private record (undefined = absent), expected]
type Case = { key: string; label: string; legacy: boolean; taxDoc: Loose | undefined; allowed: boolean };
const CASES: Case[] = [
  { key: "absent_legacy", label: "absent record + consistent legacy copy (legacy policy)", legacy: true, taxDoc: undefined, allowed: true },
  { key: "valid", label: "valid record, no legacy public fields", legacy: false, taxDoc: validTax(), allowed: true },
  { key: "valid_legacy", label: "valid record + consistent legacy copy", legacy: true, taxDoc: validTax(), allowed: true },
  { key: "no_vendor", label: "missing vendorId", legacy: true, taxDoc: tax((d) => { delete d.vendorId; }), allowed: false },
  { key: "wrong_vendor", label: "another seller's vendorId", legacy: true, taxDoc: validTax(B), allowed: false },
  { key: "no_combo_hsn", label: "missing Combo HSN", legacy: true, taxDoc: tax((d) => { delete d.combo.hsn; }), allowed: false },
  { key: "no_combo_rate", label: "missing Combo GST rate", legacy: true, taxDoc: tax((d) => { delete d.combo.gstRate; }), allowed: false },
  { key: "bad_combo_rate", label: "unsupported Combo GST rate (7)", legacy: true, taxDoc: tax((d) => { d.combo.gstRate = 7; }), allowed: false },
  { key: "items_array", label: "items map malformed (an array)", legacy: true, taxDoc: tax((d) => { d.items = [d.items[ITEMS[0].itemId]]; }), allowed: false },
  { key: "bad_item", label: "invalid item declaration (HSN \"62\")", legacy: true, taxDoc: tax((d) => { d.items[ITEMS[0].itemId].hsn = "62"; }), allowed: false },
  { key: "empty_doc", label: "empty private document", legacy: true, taxDoc: {}, allowed: false },
  { key: "malformed_no_legacy", label: "missing vendorId, no legacy public fields", legacy: false, taxDoc: tax((d) => { delete d.vendorId; }), allowed: false },
  { key: "conflict", label: "legacy copy conflicts with the private record", legacy: false, taxDoc: validTax(), allowed: false },
];

async function seed(prefix: string) {
  for (const c of CASES) {
    const id = `${prefix}_${c.key}`;
    const extra = c.key === "conflict" ? { gstRate: 12, gstPercent: 12 } : c.legacy ? LEGACY : {};
    await db.collection("products").doc(id).set(combo(extra));
    if (c.taxDoc !== undefined) await db.collection(TAX).doc(id).set(c.taxDoc);
  }
}

try {
  await clearAll();
  for (const uid of [A, B]) {
    await db.collection("vendors").doc(uid).set({ uid, email: `${uid}@example.com`, businessName: `Shop ${uid}`, status: "Approved", kycStatus: "Approved",
      taxProfile: { gstStatus: "REGISTERED", gstin: "27AAPFU0939F1ZV" }, taxVerificationStatus: "VERIFIED" });
  }
  await seed("u");
  await seed("b");

  // ================= product form: update-product =================
  for (const c of CASES) {
    const id = `u_${c.key}`;
    const before = await state(id);
    const notesBefore = await notificationCount();
    const r = await update(id, { stock: 11 });
    if (c.allowed) {
      const p = await getP(id), t: Loose = await getTax(id);
      const moved = !c.legacy || LEGACY_FIELDS.every((f) => !(f in p));
      record(`U ${c.key}: ${c.label} -> 200, stock saved, legacy public tax fields removed, private record well-formed`,
        r.status === 200 && p.stock === 11 && moved && t !== "ABSENT" && t.vendorId === A && t.combo.hsn === "6204" && t.combo.gstRate === 5,
        `${r.status} ${JSON.stringify(r.body).slice(0, 120)}`);
    } else {
      const p = await getP(id);
      record(`U ${c.key}: ${c.label} -> 409 COMBO_TAX_NEEDS_REVIEW, generic message; nothing written, legacy fields kept`,
        r.status === 409 && r.body.code === "COMBO_TAX_NEEDS_REVIEW" && r.body.error === COMBO_TAX_NEEDS_REVIEW_MESSAGE &&
        (await state(id)) === before && (!c.legacy || LEGACY_FIELDS.every((f) => f in p)) && (await notificationCount()) === notesBefore,
        `${r.status} ${r.body.code ?? ""}`);
    }
  }
  const valid = await getTax("u_valid");
  record("U valid: a stock-only edit does not rewrite a valid private record (updatedAt unchanged)",
    valid !== "ABSENT" && (valid as Loose).updatedAt?.toMillis?.() === T0.toMillis());

  // ================= Bulk Edit: check (preview) and apply =================
  const exp = await bulk({ mode: "export" });
  const versionOf = new Map<string, string>((exp.body.rows || []).map((r: Loose) => [r.productId, r.version]));
  const rows = CASES.map((c, i) => ({ rowNumber: i + 2, productId: `b_${c.key}`, version: versionOf.get(`b_${c.key}`), values: { stock: 11 } }));
  const rowOf = (res: Loose, id: string) => (res.body.results || []).find((r: Loose) => r.productId === id) || {};
  const ids = rows.map((r) => r.productId);
  const snapshot = async () => JSON.stringify(await Promise.all(ids.map(state)));
  record("B export lists every seeded Combo (versions available)", exp.status === 200 && rows.every((r) => !!r.version), String(exp.status));

  const before = await snapshot();
  const notesBefore = await notificationCount();
  const chk = await bulk({ mode: "check", rows });
  const chkWrong = CASES.filter((c) => {
    const r = rowOf(chk, `b_${c.key}`);
    return c.allowed ? r.status !== "ready" : !(r.status === "error" && (r.errors || []).join(" ") === COMBO_TAX_NEEDS_REVIEW_MESSAGE);
  }).map((c) => `${c.key}:${rowOf(chk, `b_${c.key}`).status}`);
  record("B check: allowed cases ready; every malformed / foreign / conflicting record -> error with the generic message",
    chk.status === 200 && chkWrong.length === 0, chkWrong.join(", ") || "ok");
  record("B check writes NOTHING (products, legacy fields, private records, productPrivate, notifications)",
    (await snapshot()) === before && (await notificationCount()) === notesBefore);

  const refusedIds = CASES.filter((c) => !c.allowed).map((c) => `b_${c.key}`);
  const refusedBefore = JSON.stringify(await Promise.all(refusedIds.map(state)));
  const app = await bulk({ mode: "apply", rows });
  const appWrong = CASES.filter((c) => {
    const r = rowOf(app, `b_${c.key}`);
    return c.allowed ? r.status !== "updated" : !(r.status === "error" && (r.errors || []).join(" ") === COMBO_TAX_NEEDS_REVIEW_MESSAGE);
  }).map((c) => `${c.key}:${rowOf(app, `b_${c.key}`).status}`);
  record("B apply: allowed rows updated; every refused row -> error with the generic message", app.status === 200 && appWrong.length === 0, appWrong.join(", ") || "ok");
  const legacyKept = await Promise.all(CASES.filter((c) => !c.allowed && c.legacy).map(async (c) => {
    const p = await getP(`b_${c.key}`);
    return LEGACY_FIELDS.every((f) => f in p);
  }));
  record("B apply: refused rows unchanged byte-for-byte (product, private record, productPrivate); legacy public tax fields NOT removed",
    JSON.stringify(await Promise.all(refusedIds.map(state))) === refusedBefore && legacyKept.every(Boolean));
  const bAbsent = await getP("b_absent_legacy"), bAbsentTax: Loose = await getTax("b_absent_legacy");
  record("B apply: absent record + consistent legacy copy -> moved into a new private record (legacy policy unchanged)",
    LEGACY_FIELDS.every((f) => !(f in bAbsent)) && bAbsentTax !== "ABSENT" && bAbsentTax.combo.gstRate === 5 && bAbsent.stock === 11);

  // ================= apply validates INSIDE the write transaction =================
  // A record that is valid at preview and made malformed between the
  // request-level work and the row's own transaction (deterministic hook on
  // the shared Firestore instance's runTransaction, before the row's first
  // read) must be refused there, with nothing written and nothing repaired.
  await db.collection("products").doc("tx_combo").set(combo(LEGACY));
  await db.collection(TAX).doc("tx_combo").set(validTax());
  const exp2 = await bulk({ mode: "export" });
  const txVersion = (exp2.body.rows || []).find((r: Loose) => r.productId === "tx_combo")?.version;
  const txRows = [{ rowNumber: 2, productId: "tx_combo", version: txVersion, values: { stock: 12 } }];
  const preview = await bulk({ mode: "check", rows: txRows });
  record("T preview: the record is valid -> ready", rowOf(preview, "tx_combo").status === "ready", rowOf(preview, "tx_combo").status);

  const realRunTx = db.runTransaction.bind(db);
  let fired = 0;
  (db as Loose).runTransaction = (fn: Loose, opts?: Loose) =>
    realRunTx(async (tx: Loose) => {
      let first = true;
      const proxy = new Proxy(tx, {
        get(target: Loose, key: string | symbol) {
          if (key === "get") {
            return async (refOrQuery: Loose) => {
              if (first) {
                first = false;
                const path = String(refOrQuery?.path ?? "");
                if (!path.startsWith("rateLimits/") && fired === 0) {
                  fired++;
                  await db.collection(TAX).doc("tx_combo").update({ vendorId: FieldValue.delete() });
                }
              }
              return target.get(refOrQuery);
            };
          }
          const v = target[key];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
      return fn(proxy);
    }, opts);
  let txApply: Loose;
  try {
    txApply = await bulk({ mode: "apply", rows: txRows });
  } finally {
    (db as Loose).runTransaction = realRunTx;
  }
  const txP = await getP("tx_combo"), txT: Loose = await getTax("tx_combo");
  record("T apply: record made malformed after the preview -> refused INSIDE the row transaction (hook fired once)",
    fired === 1 && rowOf(txApply, "tx_combo").status === "error" && (rowOf(txApply, "tx_combo").errors || []).join(" ") === COMBO_TAX_NEEDS_REVIEW_MESSAGE,
    `${fired} ${rowOf(txApply, "tx_combo").status}`);
  record("T apply: nothing written — stock unchanged, legacy public fields kept, the malformed record NOT repaired (still no vendorId)",
    txP.stock === 10 && LEGACY_FIELDS.every((f) => f in txP) && txT !== "ABSENT" && !("vendorId" in txT) && txT.combo?.gstRate === 5);
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try { await clearAll(); } catch (error) { record("CLEANUP", false, String(error)); }

const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
