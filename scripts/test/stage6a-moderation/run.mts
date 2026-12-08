/**
 * Stage 6A — moderation safeguards, through the REAL admin moderation route
 * (app/api/admin/products/[id]/moderation), against the Firestore emulator.
 *
 *   P1 / P1B  approve checks the stored product (₹499 on every chargeable
 *             price, all products; a Combo's Grocery restriction and contents)
 *             inside the transaction; a refusal is 409
 *             APPROVAL_REQUIREMENTS_NOT_MET with the problems, and writes
 *             NOTHING (product, audit entry, seller notice).
 *   P2        a successful approve clears reReviewFields / reReviewRequestedAt
 *             and keeps them in the audit details; a refused approve leaves
 *             them and logs nothing (clear_no_log).
 *   P3        unblock re-checks the same requirements; a product that no
 *             longer meets them stays blocked (not purchasable).
 *   Reject / block are never held back by these checks.
 *
 * Stage 6A closure:
 *   SA   unblock also needs the product's seller approved now (lib/
 *        sellerApproval readSellerApproval, read in the transaction):
 *        blocked / missing / mismatched / mirror-disagreeing sellers are
 *        refused 409 SELLER_NOT_APPROVED with nothing written.
 *   PC   POST /api/admin/products/[id]/price-category — the only admin path
 *        for chargeable prices and category: a product on sale must still
 *        meet the approval requirements after the change, or nothing is
 *        written; pending / rejected / blocked products take the change and
 *        approve / unblock re-check it.
 *   AP   (final) APPROVE needs the seller approved too, by the same check.
 *   PCH  (final) a Combo's whole category hierarchy (categoryId, sub, leaf)
 *        changes only through the endpoint, must be one the catalog tree
 *        confirms, and can never move a Combo into Grocery at any level.
 *   DEL  admin delete goes through /manage (sales-aware) — the dashboard
 *        calls it; the browser can no longer delete (rules suite).
 *
 * Demo project only, loopback emulator only. Feature switches stay OFF.
 *
 * Run:  npm test -- stage6a-moderation
 */
import crypto from "node:crypto";
import { requireLoopbackEmulators } from "../set-tax-5a/emulatorHost.mts";

requireLoopbackEmulators(["FIRESTORE_EMULATOR_HOST"]);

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
const { POST: moderateRoute } = await import("../../../app/api/admin/products/[id]/moderation/route.ts");
const { POST: priceCategoryRoute } = await import("../../../app/api/admin/products/[id]/price-category/route.ts");
const { POST: manageRoute } = await import("../../../app/api/admin/products/[id]/manage/route.ts");
const fs = await import("node:fs");
const { isProductVisible, productModerationStatus } = await import("../../../lib/products/visibility.ts");
const { COMBO_CATEGORY_BLOCKED_MESSAGE } = await import("../../../lib/products/setContents.ts");
const { SET_PURCHASE_GATE_ENV } = await import("../../../lib/products/setPurchaseGate.ts");
// A Combo is hidden while the purchase switch is OFF (lib/products/visibility),
// so "would it be purchasable" is asked with the switch on INSIDE this process
// only, and it is turned straight back off.
const purchasable = (p: any) => {
  process.env[SET_PURCHASE_GATE_ENV] = "true";
  try { return isProductVisible(p); } finally { delete process.env[SET_PURCHASE_GATE_ENV]; }
};

const db = getAdminDb();
type Res = { name: string; pass: boolean; detail: string };
const results: Res[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}
const J = JSON.stringify;
const COLLECTIONS = ["products", "audit_logs", "notifications", "rateLimits", "vendors", "vendors_public"];
async function clearAll() { for (const name of COLLECTIONS) await db.recursiveDelete(db.collection(name)); }

const ADMIN_UID = "admin_s6a";
const S = "seller_s6a";
async function moderate(id: string, body: unknown, uid = ADMIN_UID, email = ADMIN_EMAIL) {
  const res = await moderateRoute(
    new Request(`http://x/api/admin/products/${id}/moderation`, {
      method: "POST",
      headers: { authorization: `Bearer test:${uid}:${email}:true`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}
async function callRoute(handler: any, path: string, id: string, body: unknown, uid = ADMIN_UID, email = ADMIN_EMAIL) {
  const res = await handler(
    new Request(`http://x/api/admin/products/${id}/${path}`, {
      method: "POST",
      headers: { authorization: `Bearer test:${uid}:${email}:true`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) }
  );
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}
const editPC = (id: string, body: unknown, uid?: string, email?: string) => callRoute(priceCategoryRoute, "price-category", id, body, uid, email);
const manage = (id: string, body: unknown, uid?: string, email?: string) => callRoute(manageRoute, "manage", id, body, uid, email);
// The authoritative seller record (vendors doc ids are auto-ids; uid is a field).
const vendor = (uid: string, status: string) => db.collection("vendors").add({ uid, status });
const getP = async (id: string) => (await db.collection("products").doc(id).get()).data() as any;
const audits = async (id: string) => (await db.collection("audit_logs").where("targetId", "==", id).get()).docs.map((d) => d.data() as any);
const notices = async () => (await db.collection("notifications").where("userId", "==", S).get()).size;
const stateOf = async (id: string) => J(await getP(id));

const CONTENTS = [{ itemId: "i_00000000000000b1", name: "Kurti", qty: 1 }, { itemId: "i_00000000000000b2", name: "Pant", qty: 1 }];
const LISTING = { vendorId: S, vendorName: "S6A Traders", title: "Lamp", description: "x", mrp: 1999, stock: 5, sales: 0, featured: false, categoryId: "HOME" };
const PENDING = { approvalStatus: "pending", approved: false, active: false };
const REJECTED = { approvalStatus: "rejected", approved: false, active: false, rejectionReason: "fix it" };
const BLOCKED = { approvalStatus: "approved", approved: true, active: false };
const LIVE = { approvalStatus: "approved", approved: true, active: true };
const seed = (id: string, data: Record<string, unknown>) => db.collection("products").doc(id).set({ ...LISTING, ...data });
// A Combo approval needs a valid Combo-level HSN (comboHsnApprovalError): these
// seeded Combos carry it as a legacy public copy (no private record).
const comboOf = (extra: Record<string, unknown> = {}) => ({ listingType: "set", setContents: CONTENTS, categoryId: "FASHION", sellingPrice: 1299, hsn: "6204", ...extra });

try {
  await clearAll();
  // The seller of every product below is an approved seller (unblock needs
  // one — Stage 6A closure); the SA section varies this deliberately.
  await vendor(S, "Approved");

  // ============ P1 / P1B: approval ============
  await seed("s_498", { ...PENDING, sellingPrice: 498 });
  await seed("s_499", { ...PENDING, sellingPrice: 499 });
  await seed("s_500", { ...REJECTED, sellingPrice: 500 });
  await seed("s_variant", { ...PENDING, sellingPrice: 799, variants: [{ id: "v1", price: 899, stock: 2 }, { id: "v2", price: 300, stock: 2 }] });
  await seed("s_grocery", { ...PENDING, sellingPrice: 650, categoryId: "GROCERY" });
  await seed("c_ok", { ...PENDING, ...comboOf() });
  await seed("c_grocery", { ...PENDING, ...comboOf({ categoryId: "GROCERY" }) });
  await seed("c_cheap", { ...PENDING, ...comboOf({ sellingPrice: 450 }) });
  await seed("c_badcontents", { ...PENDING, ...comboOf({ setContents: [{ name: "Kurti", qty: 1 }] }) });

  const refusedApprove: Record<string, string> = {};
  for (const id of ["s_498", "s_variant", "c_grocery", "c_cheap", "c_badcontents"]) {
    const before = await stateOf(id);
    const n0 = await notices();
    const r = await moderate(id, { action: "approve" });
    refusedApprove[id] = [r.status, r.body.code, Array.isArray(r.body.errors) ? r.body.errors.length : 0,
      before === (await stateOf(id)) ? "unchanged" : "WRITTEN", (await audits(id)).length, (await notices()) - n0].join("/");
  }
  record("P1-1 approve is REFUSED with 409 APPROVAL_REQUIREMENTS_NOT_MET and a list of problems — single below ₹499, single with a variant below ₹499, Combo in Grocery, Combo below ₹499, Combo with unorderable contents — and writes NOTHING: product unchanged, no audit entry, no seller notice",
    Object.values(refusedApprove).every((x) => /^409\/APPROVAL_REQUIREMENTS_NOT_MET\/[1-9]\/unchanged\/0\/0$/.test(x)), J(refusedApprove));

  const r498 = await moderate("s_498", { action: "approve" });
  const rGro = await moderate("c_grocery", { action: "approve" });
  record("P1-2 the refusal is actionable: it names the price and the ₹499 floor, or the Grocery rule, in both `error` (the admin toast) and `errors`",
    r498.body.errors?.[0] === "Selling price must be at least ₹499 (it is ₹498)." && r498.body.error.includes("₹498") &&
      rGro.body.errors?.includes(COMBO_CATEGORY_BLOCKED_MESSAGE) && rGro.body.error.startsWith("This product can't be approved yet:"),
    J([r498.body, rGro.body]));

  const okApprove: Record<string, string> = {};
  for (const id of ["s_499", "s_500", "s_grocery", "c_ok"]) {
    const r = await moderate(id, { action: "approve" });
    const p = await getP(id);
    okApprove[id] = `${r.status}/${productModerationStatus(p)}/${purchasable(p)}/${(await audits(id)).length}`;
  }
  record("P1-3 approve SUCCEEDS when requirements are met: single at exactly ₹499, a rejected single at ₹500, a single product in Grocery (the Grocery rule is Combo-only), a valid Combo — each live, visible, one audit entry",
    Object.values(okApprove).every((x) => x === "200/live/true/1"), J(okApprove));

  // ============ P2: clear_no_log ============
  const RR_AT = new Date("2026-11-01T10:00:00Z");
  await seed("p2_ok", { ...PENDING, sellingPrice: 799, reReviewFields: ["title", "images"], reReviewRequestedAt: RR_AT });
  await seed("p2_refused", { ...PENDING, sellingPrice: 300, reReviewFields: ["setContents"], reReviewRequestedAt: RR_AT });
  const p2a = await moderate("p2_ok", { action: "approve" });
  const p2aP = await getP("p2_ok");
  const p2aLog = (await audits("p2_ok"))[0];
  record("P2-1 a successful approve clears BOTH re-review markers and keeps their previous values in the approval audit details",
    p2a.status === 200 && !("reReviewFields" in p2aP) && !("reReviewRequestedAt" in p2aP) &&
      p2aLog?.action === "product_approve" && J(p2aLog?.details?.previousReReviewFields) === J(["title", "images"]) &&
      p2aLog?.details?.previousReReviewRequestedAt?.toMillis?.() === RR_AT.getTime(),
    `${p2a.status} details=${J(p2aLog?.details)}`);

  const p2rBefore = await stateOf("p2_refused");
  const p2r = await moderate("p2_refused", { action: "approve" });
  const p2rP = await getP("p2_refused");
  record("P2-2 a REFUSED approve (P1 failure, aborted inside the transaction) leaves both markers and the whole product untouched and creates NO audit entry — nothing partially cleared",
    p2r.status === 409 && p2rBefore === (await stateOf("p2_refused")) && J(p2rP.reReviewFields) === J(["setContents"]) &&
      p2rP.reReviewRequestedAt?.toMillis?.() === RR_AT.getTime() && (await audits("p2_refused")).length === 0,
    `${p2r.status} audits=${(await audits("p2_refused")).length}`);

  // Two approvals racing on the same product: exactly one commits.
  await seed("p2_race", { ...PENDING, sellingPrice: 799, reReviewFields: ["title"], reReviewRequestedAt: RR_AT });
  const race = await Promise.all([moderate("p2_race", { action: "approve" }), moderate("p2_race", { action: "approve" })]);
  const raceLogs = await audits("p2_race");
  record("P2-3 two concurrent approvals: exactly one succeeds (the other is refused as an invalid transition), with ONE audit entry carrying the previous markers",
    J(race.map((r) => r.status).sort()) === J([200, 409]) && raceLogs.length === 1 &&
      J(raceLogs[0].details?.previousReReviewFields) === J(["title"]) && !("reReviewFields" in (await getP("p2_race"))),
    `${J(race.map((r) => r.status))} logs=${raceLogs.length}`);

  // ============ P3: unblock revalidates ============
  await seed("u_ok", { ...BLOCKED, sellingPrice: 799 });
  await seed("u_cheap", { ...BLOCKED, sellingPrice: 300 });
  await seed("u_combo_ok", { ...BLOCKED, ...comboOf() });
  await seed("u_combo_grocery", { ...BLOCKED, ...comboOf({ categoryId: "GROCERY" }) });
  const unblockOut: Record<string, string> = {};
  for (const id of ["u_ok", "u_cheap", "u_combo_ok", "u_combo_grocery"]) {
    const before = await stateOf(id);
    const r = await moderate(id, { action: "unblock" });
    const p = await getP(id);
    unblockOut[id] = `${r.status}/${r.body.code ?? "-"}/${productModerationStatus(p)}/${purchasable(p)}/${(await audits(id)).length}/${before === (await stateOf(id)) ? "unchanged" : "changed"}`;
  }
  record("P3-1 unblock revalidates: a valid single and a valid Combo go back on sale (live, visible, one audit entry); a single below ₹499 and a Grocery Combo are REFUSED 409, stay BLOCKED and not purchasable, with nothing written",
    unblockOut.u_ok === "200/-/live/true/1/changed" && unblockOut.u_combo_ok === "200/-/live/true/1/changed" &&
      unblockOut.u_cheap === "409/APPROVAL_REQUIREMENTS_NOT_MET/blocked/false/0/unchanged" &&
      unblockOut.u_combo_grocery === "409/APPROVAL_REQUIREMENTS_NOT_MET/blocked/false/0/unchanged",
    J(unblockOut));

  const again = [await moderate("u_cheap", { action: "unblock" }), await moderate("u_cheap", { action: "unblock" })];
  const againOk = await moderate("u_ok", { action: "unblock" });
  record("P3-2 repeated unblocks are consistent: a refused one repeated stays refused with no audit entry; repeating a successful one is refused as an invalid transition (already live) — still exactly one unblock audit entry",
    again.every((r) => r.status === 409 && r.body.code === "APPROVAL_REQUIREMENTS_NOT_MET") && (await audits("u_cheap")).length === 0 &&
      productModerationStatus(await getP("u_cheap")) === "blocked" &&
      againOk.status === 409 && !againOk.body.code && (await audits("u_ok")).length === 1,
    `${J(again.map((r) => r.status))} again=${againOk.status}/${againOk.body.error}`);

  // Once fixed (as the seller's update route would), the same product unblocks.
  await db.collection("products").doc("u_cheap").update({ sellingPrice: 650 });
  const fixed = await moderate("u_cheap", { action: "unblock" });
  record("P3-3 after the price is fixed the blocked product unblocks normally (approval history kept: status approved throughout)",
    fixed.status === 200 && isProductVisible(await getP("u_cheap")) && (await getP("u_cheap")).approvalStatus === "approved",
    `${fixed.status}`);

  // ============ Reject / block never held back ============
  await seed("rb_live_cheap", { ...LIVE, sellingPrice: 100 });
  await seed("rb_pending_combo_grocery", { ...PENDING, ...comboOf({ categoryId: "GROCERY" }) });
  const blk = await moderate("rb_live_cheap", { action: "block" });
  const rej = await moderate("rb_pending_combo_grocery", { action: "reject", reason: "Grocery Combos are not allowed yet." });
  record("RB reject and block are never refused by the requirements (an admin can always take a non-compliant product off sale)",
    blk.status === 200 && productModerationStatus(await getP("rb_live_cheap")) === "blocked" &&
      rej.status === 200 && productModerationStatus(await getP("rb_pending_combo_grocery")) === "rejected",
    `${blk.status}/${rej.status}`);

  // ============ Only the server route approves; non-admins refused ============
  await seed("auth_p", { ...PENDING, sellingPrice: 799 });
  const asSeller = await moderate("auth_p", { action: "approve" }, S, "seller@example.com");
  record("AUTH the moderation route still refuses a non-admin (403), writing nothing",
    asSeller.status === 403 && productModerationStatus(await getP("auth_p")) === "pending", `${asSeller.status}`);

  // ============ SA: seller must be approved to unblock (closure P3) ============
  const sellerCase = async (id: string, vendorId: string | null, setup: () => Promise<unknown>) => {
    await setup();
    await db.collection("products").doc(id).set({ ...LISTING, ...BLOCKED, sellingPrice: 799, ...(vendorId === null ? { vendorId: null } : { vendorId }) });
    const before = await stateOf(id);
    const n0 = (await db.collection("notifications").get()).size;
    const r = await moderate(id, { action: "unblock" });
    return {
      out: [r.status, r.body.code ?? "-", before === (await stateOf(id)) ? "unchanged" : "WRITTEN", (await audits(id)).length,
        (await db.collection("notifications").get()).size - n0].join("/"),
      error: String(r.body.error ?? ""),
    };
  };
  const sa = {
    approved: await sellerCase("sa_approved", "sa_ok", () => vendor("sa_ok", "Approved")),
    blocked: await sellerCase("sa_blocked", "sa_blk", () => vendor("sa_blk", "Blocked")),
    pending: await sellerCase("sa_pending", "sa_pnd", () => vendor("sa_pnd", "Pending")),
    missing: await sellerCase("sa_missing", "sa_nobody", async () => {}),
    noVendorId: await sellerCase("sa_novendor", null, async () => {}),
    // vendors/{uid} exists and is Approved but belongs to SOMEONE ELSE (uid field differs).
    mismatched: await sellerCase("sa_mismatch", "sa_mm", () => db.collection("vendors").doc("sa_mm").set({ uid: "someone_else", status: "Approved" })),
    // vendors record Approved, public mirror says Blocked (a half-applied block).
    mirror: await sellerCase("sa_mirror", "sa_mir", async () => { await vendor("sa_mir", "Approved"); await db.collection("vendors_public").doc("sa_mir").set({ status: "Blocked" }); }),
    // one of the seller's duplicate records is not approved.
    duplicate: await sellerCase("sa_dup", "sa_dup_uid", async () => { await vendor("sa_dup_uid", "Approved"); await vendor("sa_dup_uid", "Rejected"); }),
  };
  record("SA-1 unblock with an APPROVED seller succeeds (requirements also met): 200, written, one audit entry, one seller notice",
    sa.approved.out === "200/-/WRITTEN/1/1", J(sa.approved));
  const refusedSA = ["blocked", "pending", "missing", "noVendorId", "mismatched", "mirror", "duplicate"] as const;
  record("SA-2 unblock is REFUSED 409 SELLER_NOT_APPROVED with NOTHING written (product unchanged, no audit, no notice) for a seller that is Blocked, Pending, has no record, has no vendorId on the product, has a vendors/{uid} record owned by someone else, has a disagreeing public mirror, or has a non-approved duplicate record",
    refusedSA.every((k) => sa[k].out === "409/SELLER_NOT_APPROVED/unchanged/0/0"), J(Object.fromEntries(refusedSA.map((k) => [k, sa[k].out]))));
  record("SA-3 the refusal is actionable (names the seller problem and what to do)",
    sa.blocked.error.includes("seller is not approved") && sa.blocked.error.includes("Approve the seller") &&
      sa.missing.error.includes("no seller account matches") && sa.noVendorId.error.includes("no seller on record"),
    J([sa.blocked.error, sa.missing.error, sa.noVendorId.error]));

  // Stale state: the seller was approved when the product was blocked, and is blocked since.
  const staleV = await vendor("sa_stale", "Approved");
  await db.collection("products").doc("sa_stale_p").set({ ...LISTING, vendorId: "sa_stale", ...BLOCKED, sellingPrice: 799 });
  await staleV.update({ status: "Blocked" });
  const stale = await moderate("sa_stale_p", { action: "unblock" });
  record("SA-4 stale state: a seller blocked AFTER the product was blocked is read fresh in the transaction — unblock refused, product stays blocked",
    stale.status === 409 && stale.body.code === "SELLER_NOT_APPROVED" && productModerationStatus(await getP("sa_stale_p")) === "blocked",
    `${stale.status}/${stale.body.code}`);

  // Racing a seller block: whichever commits first, no bypass.
  const raceOut: string[] = [];
  for (let i = 0; i < 4; i++) {
    const vRef = await vendor(`sa_race_${i}`, "Approved");
    await db.collection("products").doc(`sa_race_p${i}`).set({ ...LISTING, vendorId: `sa_race_${i}`, ...BLOCKED, sellingPrice: 799 });
    const [u] = await Promise.all([
      moderate(`sa_race_p${i}`, { action: "unblock" }),
      db.runTransaction(async (tx) => { await tx.get(vRef); tx.update(vRef, { status: "Blocked" }); }),
    ]);
    const p = await getP(`sa_race_p${i}`);
    const logs = (await audits(`sa_race_p${i}`)).length;
    raceOut.push(`${u.status}/${u.body.code ?? "-"}/${productModerationStatus(p)}/${logs}`);
  }
  record("SA-5 unblock racing a seller block: every outcome is one of the two serial orders — refused SELLER_NOT_APPROVED with the product still blocked and no audit, or unblocked with exactly one audit (the block landed after) — never a partial write",
    raceOut.every((x) => x === "409/SELLER_NOT_APPROVED/blocked/0" || x === "200/-/live/1"), J(raceOut));

  // Reject / block are possible whatever the seller's standing.
  await vendor("sa_bad", "Blocked");
  await db.collection("products").doc("sa_live_bad").set({ ...LISTING, vendorId: "sa_bad", ...LIVE, sellingPrice: 799 });
  await db.collection("products").doc("sa_pend_bad").set({ ...LISTING, vendorId: "sa_bad", ...PENDING, sellingPrice: 799 });
  const saBlk = await moderate("sa_live_bad", { action: "block" });
  const saRej = await moderate("sa_pend_bad", { action: "reject", reason: "Seller is blocked." });
  record("SA-6 block and reject still work for a product whose seller is NOT approved",
    saBlk.status === 200 && productModerationStatus(await getP("sa_live_bad")) === "blocked" &&
      saRej.status === 200 && productModerationStatus(await getP("sa_pend_bad")) === "rejected",
    `${saBlk.status}/${saRej.status}`);

  // ============ PC: admin price / category path (closure P1) ============
  const pcState = async (id: string) => { const p = await getP(id); return J({ sp: p.sellingPrice, price: p.price ?? null, v: p.variants ?? null, c: p.categoryId, a: [p.approvalStatus, p.approved, p.active, p.archived ?? null] }); };
  const pcRefused = async (id: string, body: unknown) => {
    const before = await stateOf(id);
    const r = await editPC(id, body);
    return { r, out: `${r.status}/${r.body.code ?? "-"}/${before === (await stateOf(id)) ? "unchanged" : "WRITTEN"}/${(await audits(id)).length}` };
  };
  await seed("pc_live", { ...LIVE, sellingPrice: 799, variants: [{ id: "v1", price: 899, stock: 2, color: "Red" }, { id: "v2", price: 0, stock: 3, color: "Blue" }] });
  await seed("pc_combo", { ...LIVE, ...comboOf() });
  await seed("pc_combo_bad", { ...LIVE, ...comboOf({ setContents: [{ name: "Kurti", qty: 1 }] }) });
  await seed("pc_pending", { ...PENDING, sellingPrice: 799 });
  await seed("pc_blocked", { ...BLOCKED, sellingPrice: 799 });
  await seed("pc_archived", { ...BLOCKED, archived: true, archivedFromStatus: "live", sellingPrice: 799 });

  const pcOk = await editPC("pc_live", { sellingPrice: 899 });
  const pcOkLog = (await audits("pc_live"))[0];
  record("PC-1 live product, valid price change: 200, written, approval untouched, ONE audit entry with previous and new values",
    pcOk.status === 200 && (await getP("pc_live")).sellingPrice === 899 && productModerationStatus(await getP("pc_live")) === "live" &&
      pcOkLog?.action === "product_price_category_update" && pcOkLog?.details?.previous?.sellingPrice === 799 &&
      pcOkLog?.details?.next?.sellingPrice === 899 && pcOkLog?.details?.requirementsChecked === true,
    `${pcOk.status} ${J(pcOkLog?.details)}`);

  const below = await pcRefused("pc_live", { sellingPrice: 498 });
  record("PC-2 live product, price below ₹499: REFUSED 409 APPROVAL_REQUIREMENTS_NOT_MET, nothing written, no audit entry, actionable message",
    below.out === "409/APPROVAL_REQUIREMENTS_NOT_MET/unchanged/1" && String(below.r.body.error).includes("₹498") &&
      String(below.r.body.error).startsWith("This change can't be saved while the product is on sale:"),
    `${below.out} ${below.r.body.error}`);

  const at499 = await editPC("pc_live", { sellingPrice: 499 });
  record("PC-3 exactly ₹499 is accepted (variant priced 0 follows it; the other variant stays ₹899)",
    at499.status === 200 && (await getP("pc_live")).sellingPrice === 499, `${at499.status} ${J(at499.body)}`);

  const vBad = await pcRefused("pc_live", { variantPrices: [899, 300] });
  const vBaseBad = await pcRefused("pc_live", { sellingPrice: 450 });
  const vOk = await editPC("pc_live", { variantPrices: [999, 0] });
  const vAfter = (await getP("pc_live")).variants;
  record("PC-4 variant prices: a variant below ₹499 is REFUSED (nothing written); a base price that would drag a 0-priced variant below ₹499 is REFUSED; a valid variant change keeps ids, stock and other fields",
    vBad.out.startsWith("409/APPROVAL_REQUIREMENTS_NOT_MET/unchanged/") && vBad.r.body.errors?.[0] === "Variant 2 price must be at least ₹499 (it is ₹300)." &&
      vBaseBad.out.startsWith("409/APPROVAL_REQUIREMENTS_NOT_MET/unchanged/") &&
      vOk.status === 200 && J(vAfter) === J([{ id: "v1", price: 999, stock: 2, color: "Red" }, { id: "v2", price: 0, stock: 3, color: "Blue" }]),
    J([vBad.out, vBaseBad.out, vOk.status, vAfter]));

  const cGro = await pcRefused("pc_combo", { categoryId: "GROCERY" });
  const cGro2 = await pcRefused("pc_combo", { categoryId: " grocery " });
  const cHome = await editPC("pc_combo", { categoryId: "FURNITURE" });
  record("PC-5 live Combo: moving it into Grocery is REFUSED (any case / spacing) with nothing written; another category is accepted",
    cGro.out === "409/APPROVAL_REQUIREMENTS_NOT_MET/unchanged/0" && cGro.r.body.errors?.includes(COMBO_CATEGORY_BLOCKED_MESSAGE) &&
      cGro2.out === "409/APPROVAL_REQUIREMENTS_NOT_MET/unchanged/0" &&
      cHome.status === 200 && (await getP("pc_combo")).categoryId === "FURNITURE",
    J([cGro.out, cGro2.out, cHome.status]));

  const cBad = await pcRefused("pc_combo_bad", { sellingPrice: 1499 });
  record("PC-6 live Combo whose contents cannot be ordered: a price change is REFUSED (the resulting product would not meet the requirements), nothing written",
    cBad.out === "409/APPROVAL_REQUIREMENTS_NOT_MET/unchanged/0" && cBad.r.body.errors?.some((e: string) => e.startsWith("Combo contents: ")),
    `${cBad.out} ${J(cBad.r.body.errors)}`);

  await seed("pc_single_gro", { ...LIVE, sellingPrice: 799 });
  const sGro = await editPC("pc_single_gro", { categoryId: "GROCERY" });
  record("PC-7 a live SINGLE product may move into Grocery (the Grocery rule is Combo-only)",
    sGro.status === 200 && (await getP("pc_single_gro")).categoryId === "GROCERY", `${sGro.status} ${J(sGro.body)}`);

  const pend = await editPC("pc_pending", { sellingPrice: 300 });
  const pendApprove = await moderate("pc_pending", { action: "approve" });
  const pendFix = await editPC("pc_pending", { sellingPrice: 650 });
  const pendApprove2 = await moderate("pc_pending", { action: "approve" });
  record("PC-8 a NON-live (pending) product takes a below-floor price (not on sale, requirementsChecked false), approval then REFUSES it; after a fix through the same path approval succeeds",
    pend.status === 200 && (await audits("pc_pending")).find((a) => a.action === "product_price_category_update")?.details?.requirementsChecked === false &&
      pendApprove.status === 409 && pendApprove.body.code === "APPROVAL_REQUIREMENTS_NOT_MET" &&
      pendFix.status === 200 && pendApprove2.status === 200 && productModerationStatus(await getP("pc_pending")) === "live",
    J([pend.status, pendApprove.status, pendFix.status, pendApprove2.status]));

  const blkEdit = await editPC("pc_blocked", { sellingPrice: 300 });
  const blkUnblock = await moderate("pc_blocked", { action: "unblock" });
  record("PC-9 a BLOCKED product takes the change (not on sale) and unblock re-checks it: refused 409, stays blocked",
    blkEdit.status === 200 && blkUnblock.status === 409 && blkUnblock.body.code === "APPROVAL_REQUIREMENTS_NOT_MET" &&
      productModerationStatus(await getP("pc_blocked")) === "blocked", J([blkEdit.status, blkUnblock.status]));

  const arch = await pcRefused("pc_archived", { sellingPrice: 300 });
  record("PC-10 a product ARCHIVED from live (the seller's restore puts it straight back on sale) is treated as on sale: below-floor change REFUSED, nothing written",
    arch.out === "409/APPROVAL_REQUIREMENTS_NOT_MET/unchanged/0", arch.out);

  const pcBefore = await pcState("pc_live");
  const asSellerPC = await editPC("pc_live", { sellingPrice: 999 }, S, "seller@example.com");
  const unknownField = await editPC("pc_live", { mrp: 5000 });
  const sneaky = await editPC("pc_live", { sellingPrice: 999, approvalStatus: "approved", active: true });
  const badType = await editPC("pc_live", { sellingPrice: "999" });
  const badVariants = await editPC("pc_live", { variantPrices: [999] });
  const empty = await editPC("pc_live", {});
  const missingProduct = await editPC("pc_nope", { sellingPrice: 999 });
  record("PC-11 refused without writing: non-admin (403); any field outside the allowed set incl. mrp (F-14 path unchanged) and moderation fields (400); non-numeric price, wrong variant count, empty body (400); unknown product (404)",
    asSellerPC.status === 403 && unknownField.status === 400 && sneaky.status === 400 && badType.status === 400 &&
      badVariants.status === 400 && empty.status === 400 && missingProduct.status === 404 && pcBefore === (await pcState("pc_live")),
    J([asSellerPC.status, unknownField.status, sneaky.status, badType.status, badVariants.status, empty.status, missingProduct.status]));

  // ============ AP: seller must be approved to APPROVE (Stage 6A final, B) ============
  const approveCase = async (id: string, vendorId: string | null, setup: () => Promise<unknown>) => {
    await setup();
    await db.collection("products").doc(id).set({ ...LISTING, ...PENDING, sellingPrice: 799, reReviewFields: ["title"], reReviewRequestedAt: RR_AT, ...(vendorId === null ? { vendorId: null } : { vendorId }) });
    const before = await stateOf(id);
    const n0 = (await db.collection("notifications").get()).size;
    const r = await moderate(id, { action: "approve" });
    return {
      out: [r.status, r.body.code ?? "-", before === (await stateOf(id)) ? "unchanged" : "WRITTEN", (await audits(id)).length,
        (await db.collection("notifications").get()).size - n0].join("/"),
      error: String(r.body.error ?? ""),
    };
  };
  const ap = {
    approved: await approveCase("ap_approved", "ap_ok", () => vendor("ap_ok", "Approved")),
    blocked: await approveCase("ap_blocked", "ap_blk", () => vendor("ap_blk", "Blocked")),
    pending: await approveCase("ap_pending", "ap_pnd", () => vendor("ap_pnd", "Pending")),
    rejected: await approveCase("ap_rejected", "ap_rej", () => vendor("ap_rej", "Rejected")),
    missing: await approveCase("ap_missing", "ap_nobody", async () => {}),
    noVendorId: await approveCase("ap_novendor", null, async () => {}),
    mismatched: await approveCase("ap_mismatch", "ap_mm", () => db.collection("vendors").doc("ap_mm").set({ uid: "someone_else", status: "Approved" })),
    mirror: await approveCase("ap_mirror", "ap_mir", async () => { await vendor("ap_mir", "Approved"); await db.collection("vendors_public").doc("ap_mir").set({ status: "Blocked" }); }),
    duplicate: await approveCase("ap_dup", "ap_dup_uid", async () => { await vendor("ap_dup_uid", "Approved"); await vendor("ap_dup_uid", "Blocked"); }),
  };
  const apOkP = await getP("ap_approved");
  const apOkLog = (await audits("ap_approved"))[0];
  record("AP-1 approve with an APPROVED seller succeeds (product checks pass): live, one audit entry, one notice, and P2 still clears the re-review markers into the audit",
    ap.approved.out === "200/-/WRITTEN/1/1" && productModerationStatus(apOkP) === "live" && !("reReviewFields" in apOkP) &&
      J(apOkLog?.details?.previousReReviewFields) === J(["title"]), J(ap.approved));
  const refusedAP = ["blocked", "pending", "rejected", "missing", "noVendorId", "mismatched", "mirror", "duplicate"] as const;
  record("AP-2 approve is REFUSED 409 SELLER_NOT_APPROVED with NOTHING written (product incl. re-review markers unchanged, no audit, no notice) for a seller that is Blocked, Pending, Rejected, has no record, has no vendorId, has a vendors/{uid} record owned by someone else, has a disagreeing public mirror, or has a non-approved duplicate record",
    refusedAP.every((k) => ap[k].out === "409/SELLER_NOT_APPROVED/unchanged/0/0"), J(Object.fromEntries(refusedAP.map((k) => [k, ap[k].out]))));
  record("AP-3 the approve refusal is actionable and names the action",
    ap.blocked.error === "This product can't be approved: its seller is not approved. Approve the seller under Vendors first, then approve the product." &&
      ap.missing.error.includes("no seller account matches") && ap.noVendorId.error.includes("no seller on record"),
    J([ap.blocked.error, ap.missing.error]));

  // Product requirements are still checked first, and still refuse on their own.
  await vendor("ap_ok2", "Approved");
  await db.collection("products").doc("ap_cheap").set({ ...LISTING, vendorId: "ap_ok2", ...PENDING, sellingPrice: 300 });
  await db.collection("products").doc("ap_combo_gro").set({ ...LISTING, vendorId: "ap_ok2", ...PENDING, ...comboOf({ subCategoryId: "GROCERY_SNACKS" }) });
  const apCheap = await moderate("ap_cheap", { action: "approve" });
  const apGro = await moderate("ap_combo_gro", { action: "approve" });
  record("AP-4 with an approved seller, the product checks still apply: below ₹499 refused, and a Combo whose SUB-category is Grocery refused with the Grocery message",
    apCheap.status === 409 && apCheap.body.code === "APPROVAL_REQUIREMENTS_NOT_MET" &&
      apGro.status === 409 && apGro.body.errors?.includes(COMBO_CATEGORY_BLOCKED_MESSAGE),
    J([apCheap.body, apGro.body]));

  // Stale: seller approved when the product was submitted, blocked since.
  const apStaleV = await vendor("ap_stale", "Approved");
  await db.collection("products").doc("ap_stale_p").set({ ...LISTING, vendorId: "ap_stale", ...PENDING, sellingPrice: 799 });
  await apStaleV.update({ status: "Blocked" });
  const apStale = await moderate("ap_stale_p", { action: "approve" });
  record("AP-5 stale state: a seller blocked after submitting is read fresh — approve refused, product stays pending",
    apStale.status === 409 && apStale.body.code === "SELLER_NOT_APPROVED" && productModerationStatus(await getP("ap_stale_p")) === "pending",
    `${apStale.status}/${apStale.body.code}`);

  const apRace: string[] = [];
  for (let i = 0; i < 4; i++) {
    const vRef = await vendor(`ap_race_${i}`, "Approved");
    await db.collection("products").doc(`ap_race_p${i}`).set({ ...LISTING, vendorId: `ap_race_${i}`, ...PENDING, sellingPrice: 799 });
    const [a] = await Promise.all([
      moderate(`ap_race_p${i}`, { action: "approve" }),
      db.runTransaction(async (tx) => { await tx.get(vRef); tx.update(vRef, { status: "Blocked" }); }),
    ]);
    apRace.push(`${a.status}/${a.body.code ?? "-"}/${productModerationStatus(await getP(`ap_race_p${i}`))}/${(await audits(`ap_race_p${i}`)).length}`);
  }
  record("AP-6 approve racing a seller block: every outcome is one of the two serial orders (refused, still pending, no audit — or approved with one audit, the block landing after); never a partial write",
    apRace.every((x) => x === "409/SELLER_NOT_APPROVED/pending/0" || x === "200/-/live/1"), J(apRace));

  // ============ PCH: Combo category hierarchy via the trusted endpoint (Stage 6A final, A) ============
  const H = { subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS" };
  await seed("pch_live", { ...LIVE, ...comboOf(H) });
  await seed("pch_pending", { ...PENDING, ...comboOf(H) });
  const hOkLive = await editPC("pch_live", { categoryId: "FASHION", subCategoryId: "FASHION_WOMEN", leafCategoryId: "" });
  const hOkPend = await editPC("pch_pending", { categoryId: "FURNITURE", subCategoryId: "", leafCategoryId: "" });
  const hLive = await getP("pch_live");
  record("PCH-1 valid hierarchy changes are accepted: a LIVE Combo (approval requirements re-checked and met) and a PENDING Combo; values stored exactly as sent, approval untouched",
    hOkLive.status === 200 && hLive.subCategoryId === "FASHION_WOMEN" && hLive.leafCategoryId === "" && productModerationStatus(hLive) === "live" &&
      hOkPend.status === 200 && (await getP("pch_pending")).categoryId === "FURNITURE" && productModerationStatus(await getP("pch_pending")) === "pending",
    J([hOkLive.status, hOkPend.status]));

  await seed("pch_live2", { ...LIVE, ...comboOf(H) });
  await seed("pch_pend2", { ...PENDING, ...comboOf(H) });
  const hRef = async (id: string, body: unknown) => { const x = await pcRefused(id, body); return `${x.out}|${x.r.body.error}`; };
  const hOut = {
    leafGroceryLive: await hRef("pch_live2", { leafCategoryId: "RICE" }),
    subGroceryLive: await hRef("pch_live2", { subCategoryId: "GROCERY_SNACKS", leafCategoryId: "" }),
    topGroceryLive: await hRef("pch_live2", { categoryId: "GROCERY", subCategoryId: "GROCERY_FOODGRAINS", leafCategoryId: "RICE" }),
    subGroceryPending: await hRef("pch_pend2", { subCategoryId: "GROCERY_SNACKS", leafCategoryId: "" }),
    staleSub: await hRef("pch_live2", { categoryId: "FURNITURE" }),
    leafNotUnderSub: await hRef("pch_pend2", { leafCategoryId: "FASHION_WOMEN" }),
    unknownTop: await hRef("pch_pend2", { categoryId: "NOT_A_CATEGORY", subCategoryId: "", leafCategoryId: "" }),
  };
  record("PCH-2 moving a Combo into Grocery at ANY level (leaf, sub, top; live or pending) is REFUSED 409 with the Grocery message; nothing written, no audit",
    ["leafGroceryLive", "subGroceryLive", "topGroceryLive", "subGroceryPending"].every((k) =>
      (hOut as any)[k] === `409/APPROVAL_REQUIREMENTS_NOT_MET/unchanged/0|${COMBO_CATEGORY_BLOCKED_MESSAGE}`), J(hOut));
  record("PCH-3 a hierarchy the catalog tree does not confirm is REFUSED 400 with the reason (stale sub-category after a category change, leaf not under its sub-category, unknown top level); nothing written, no audit",
    hOut.staleSub.startsWith("400/-/unchanged/0|") && hOut.staleSub.includes(`Sub-category "FASHION_MEN" is not under "FURNITURE"`) &&
      hOut.leafNotUnderSub.startsWith("400/-/unchanged/0|") && hOut.leafNotUnderSub.includes(`Leaf category "FASHION_WOMEN" is not under "FASHION_MEN"`) &&
      hOut.unknownTop.startsWith("400/-/unchanged/0|"), J(hOut));

  await seed("pch_live_badcontents", { ...LIVE, ...comboOf({ ...H, setContents: [] }) });
  const hBad = await pcRefused("pch_live_badcontents", { subCategoryId: "FASHION_WOMEN", leafCategoryId: "" });
  record("PCH-4 a valid hierarchy change on a LIVE Combo whose contents cannot be ordered is REFUSED (the resulting product must meet every requirement); nothing written",
    hBad.out === "409/APPROVAL_REQUIREMENTS_NOT_MET/unchanged/0" && hBad.r.body.errors?.some((e: string) => e.startsWith("Combo contents: ")), hBad.out);

  await seed("pch_single", { ...LIVE, sellingPrice: 799, categoryId: "HOME" });
  const hSingle = await editPC("pch_single", { categoryId: "GROCERY", subCategoryId: "ANY_LEGACY", leafCategoryId: "RICE" });
  record("PCH-5 single products keep their category behaviour: any hierarchy accepted (no tree check, Grocery allowed)",
    hSingle.status === 200 && (await getP("pch_single")).leafCategoryId === "RICE", `${hSingle.status} ${J(hSingle.body)}`);

  // ============ DEL: admin delete through the sales-aware server route (closure P2) ============
  await seed("del_unsold", { ...REJECTED, sellingPrice: 799, sales: 0 });
  await seed("del_sold", { ...LIVE, sellingPrice: 799, sales: 3 });
  const dSeller = await manage("del_unsold", { action: "delete" }, S, "seller@example.com");
  const dSold = await manage("del_sold", { action: "delete" });
  const dUnsold = await manage("del_unsold", { action: "delete" });
  record("DEL-1 manage route: a product WITHOUT sales is deleted (200, one audit entry); a product WITH sales is REFUSED 409 ('block it instead') and stays, with no audit; a non-admin is refused 403",
    dSeller.status === 403 && dSold.status === 409 && String(dSold.body.error).includes("Block it instead") && (await getP("del_sold")) !== undefined &&
      (await audits("del_sold")).length === 0 && dUnsold.status === 200 && (await getP("del_unsold")) === undefined &&
      (await audits("del_unsold")).filter((a) => a.action === "product_delete").length === 1,
    J([dSeller.status, dSold.status, dSold.body.error, dUnsold.status]));

  const dash = fs.readFileSync(new URL("../../../app/admin/page.tsx", import.meta.url), "utf8");
  const products = fs.readFileSync(new URL("../../../app/admin/products/page.tsx", import.meta.url), "utf8");
  record("DEL-2 admin UI: the dashboard deletes through /manage (action delete) and shows the server's refusal text; neither admin page deletes a product document from the browser",
    /\/api\/admin\/products\/\$\{encodeURIComponent\(id\)\}\/manage/.test(dash) && dash.includes(`JSON.stringify({ action: "delete" })`) &&
      dash.includes("result.error") && !/deleteDoc\(/.test(dash) && !/deleteDoc\(/.test(products) && products.includes("/manage"));

  record("SW both feature switches are OFF at the end of the suite",
    process.env.YOMICO_SET_PRODUCTS_ENABLED === undefined && process.env.YOMICO_SET_PRODUCTS_PURCHASABLE === undefined &&
      process.env[SET_PURCHASE_GATE_ENV] === undefined);
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

delete process.env.YOMICO_SET_PRODUCTS_ENABLED;
delete process.env.YOMICO_SET_PRODUCTS_PURCHASABLE;
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
