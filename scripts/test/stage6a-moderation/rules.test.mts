/**
 * Stage 6A (P4) — admin-browser moderation lock, for EVERY product (single
 * and Combo), against firestore.rules in the emulator.
 *
 *   An admin BROWSER may not change: approvalStatus, approved, active,
 *   archived, archivedFromStatus, rejectionReason, moderatedAt, moderatedBy,
 *   reReviewFields, reReviewRequestedAt — moderation goes only through the
 *   server route. Positive controls: admin title / featured edits still
 *   work (so the denials are not vacuous); seller / customer / signed-out
 *   permissions are unchanged.
 *
 * Stage 6A closure:
 *   - P1: nor may it write the CHARGEABLE prices — sellingPrice, price,
 *     variants — on any product, or a Combo's categoryId (they go through
 *     app/api/admin/products/[id]/price-category). mrp / discount / costPrice
 *     stay admin-writable (F-14, product-mrp A1); a single product's category
 *     stays admin-writable (Grocery rule is Combo-only).
 *   - P2: nobody deletes a product from a browser — admin included (deletion
 *     goes through the sales-aware /manage route).
 *
 * Run:  npm test -- stage6a-moderation-rules
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { deleteDoc, deleteField, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { requireLoopbackEmulators } from "../set-tax-5a/emulatorHost.mts";

requireLoopbackEmulators(["FIRESTORE_EMULATOR_HOST"]);
const hostPort = process.env.FIRESTORE_EMULATOR_HOST as string;
const host = hostPort.slice(0, hostPort.lastIndexOf(":"));
const port = Number(hostPort.slice(hostPort.lastIndexOf(":") + 1));
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const env = await initializeTestEnvironment({
  projectId: "demo-yomico-test",
  firestore: { rules: fs.readFileSync(path.join(REPO, "firestore.rules"), "utf8"), host, port },
});

let pass = 0;
let fail = 0;
async function check(name: string, fn: () => Promise<unknown>) {
  try { await fn(); console.log(`PASS  ${name}`); pass++; }
  catch (e) { console.log(`FAIL  ${name}  — ${(e as Error).message}`); fail++; }
}

async function assertFailsWithoutExpressionLimit(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const message = String((error as Error).message ?? error);
    const normalizedMessage = message.toLowerCase();
    const code = String((error as { code?: unknown }).code ?? "").toLowerCase();

    if (normalizedMessage.includes("maximum of 1000 expressions")) {
      throw new Error(`Request hit the Firestore expression limit: ${message}`);
    }

    const isPermissionDenied =
      code === "permission-denied" ||
      normalizedMessage.includes("permission_denied") ||
      normalizedMessage.includes("permission-denied");

    if (!isPermissionDenied) throw error;
    return;
  }
  throw new Error("Expected a PERMISSION_DENIED response.");
}

const SELLER = "s6a_seller";
const ADMIN_EMAIL = "adminyogimart@gmail.com";
const RR_AT = new Date("2026-11-01T10:00:00Z");
const BASE = {
  vendorId: SELLER, vendorName: "S6A Traders", title: "Lamp", description: "x", brand: "B", categoryId: "HOME",
  sellingPrice: 799, mrp: 999, stock: 5, sales: 0, views: 0, featured: false, warranty: "",
  variants: [{ id: "v1", price: 899, stock: 2 }],
  approvalStatus: "approved", approved: true, active: true, rejectionReason: null,
  moderatedAt: new Date("2026-10-01T00:00:00Z"), moderatedBy: "admin_x",
  reReviewFields: ["title"], reReviewRequestedAt: RR_AT, archived: false, archivedFromStatus: "live",
};
const COMBO = {
  ...BASE, title: "Kurti Set", categoryId: "FASHION", listingType: "set",
  setContents: [{ itemId: "i_00000000000000c1", name: "Kurti", qty: 1 }, { itemId: "i_00000000000000c2", name: "Pant", qty: 1 }],
};
const PENDING_SINGLE = { ...BASE, approvalStatus: "pending", approved: false, active: false };

async function reseed() {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const f = ctx.firestore();
    await setDoc(doc(f, "products", "single"), BASE);
    await setDoc(doc(f, "products", "combo"), COMBO);
    await setDoc(doc(f, "products", "pending"), PENDING_SINGLE);
  });
}
const admin = (id: string) => doc(env.authenticatedContext("s6a_admin", { email: ADMIN_EMAIL, email_verified: true }).firestore(), "products", id);
const seller = (id: string) => doc(env.authenticatedContext(SELLER).firestore(), "products", id);
const customer = (id: string) => doc(env.authenticatedContext("s6a_customer").firestore(), "products", id);
const anon = (id: string) => doc(env.unauthenticatedContext().firestore(), "products", id);

await reseed();

// ---- positive controls first (the admin context is genuinely an admin) ----
for (const id of ["single", "combo"]) {
  await check(`positive control: admin browser may still edit title on the ${id}`, () => assertSucceeds(updateDoc(admin(id), { title: "Renamed" })));
  await check(`positive control: admin browser may still set featured on the ${id}`, () => assertSucceeds(updateDoc(admin(id), { featured: true })));
}
await check("positive control: admin browser may still change a SINGLE product's category (Grocery rule is Combo-only)",
  () => assertSucceeds(updateDoc(admin("single"), { categoryId: "GROCERY" })));

// unchanged(field) semantics: absent in both documents remains unchanged;
// adding, removing, or changing a protected field is denied without the limit.
await check("unchanged helper: absent listingType in both documents permits an unrelated admin edit",
  () => assertSucceeds(updateDoc(admin("single"), { title: "Still a single" })));
await check("unchanged helper: adding listingType to a single product is denied without the expression limit",
  () => assertFailsWithoutExpressionLimit(updateDoc(admin("single"), { listingType: "set" })));
await check("unchanged helper: changing a Combo listingType is denied without the expression limit",
  () => assertFailsWithoutExpressionLimit(updateDoc(admin("combo"), { listingType: "single" })));
await check("unchanged helper: removing a Combo listingType is denied without the expression limit",
  () => assertFailsWithoutExpressionLimit(updateDoc(admin("combo"), { listingType: deleteField() })));
await check("unchanged helper: nested comboTaxReview map changes are denied without the expression limit", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => updateDoc(doc(ctx.firestore(), "products", "combo"), {
    comboTaxReview: { status: "UNVERIFIED", audit: { source: "seed" } },
  }));
  await assertFailsWithoutExpressionLimit(updateDoc(admin("combo"), { "comboTaxReview.audit.source": "browser" }));
});
await check("unchanged helper: representative moderation denial completes without the expression limit",
  () => assertFailsWithoutExpressionLimit(updateDoc(admin("single"), { approvalStatus: "rejected" })));

// ---- P4: moderation fields, every product ----
const MODERATION_WRITES: [string, Record<string, unknown>][] = [
  ["approvalStatus", { approvalStatus: "rejected" }],
  ["approved", { approved: false }],
  ["active", { active: false }],
  ["archived", { archived: true }],
  ["archivedFromStatus", { archivedFromStatus: "pending" }],
  ["rejectionReason", { rejectionReason: "x" }],
  ["moderatedAt", { moderatedAt: new Date() }],
  ["moderatedBy", { moderatedBy: "s6a_admin" }],
  ["reReviewFields (clear)", { reReviewFields: deleteField() }],
  ["reReviewFields (change)", { reReviewFields: [] }],
  ["reReviewRequestedAt (clear)", { reReviewRequestedAt: deleteField() }],
];
for (const id of ["single", "combo"]) {
  for (const [label, change] of MODERATION_WRITES) {
    await check(`P4 admin browser write of ${label} on the ${id} is DENIED`, () => assertFails(updateDoc(admin(id), change)));
  }
}
await check("P4 admin browser cannot APPROVE a pending product directly (approvalStatus + approved + active together) — DENIED",
  () => assertFails(updateDoc(admin("pending"), { approvalStatus: "approved", approved: true, active: true })));
await check("P4 admin browser cannot UNBLOCK directly (active:true on a blocked product) — DENIED", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => updateDoc(doc(ctx.firestore(), "products", "single"), { active: false }));
  await assertFails(updateDoc(admin("single"), { active: true }));
});

// ---- Closure P1: chargeable prices and a Combo's category are server-only ----
await reseed();
await check("unchanged helper: protected price denial completes without the expression limit",
  () => assertFailsWithoutExpressionLimit(updateDoc(admin("single"), { sellingPrice: 899 })));
const PRICE_WRITES: [string, Record<string, unknown>][] = [
  ["sellingPrice (below ₹499)", { sellingPrice: 100 }],
  ["sellingPrice (valid)", { sellingPrice: 899 }],
  ["legacy price", { price: 100 }],
  ["variants (price)", { variants: [{ id: "v1", price: 100, stock: 2 }] }],
  ["variants (clear)", { variants: deleteField() }],
];
for (const id of ["single", "combo", "pending"]) {
  for (const [label, change] of PRICE_WRITES) {
    await check(`P1 admin browser write of ${label} on the ${id} product is DENIED (server path only)`, () => assertFails(updateDoc(admin(id), change)));
  }
}
await check("P1 admin browser cannot move a COMBO into Grocery (categoryId) — DENIED", () => assertFails(updateDoc(admin("combo"), { categoryId: "GROCERY" })));
await check("P1 admin browser cannot change a COMBO's categoryId at all (even to a valid one) — DENIED", () => assertFails(updateDoc(admin("combo"), { categoryId: "HOME" })));
// Stage 6A final (A): the whole Combo category hierarchy.
await env.withSecurityRulesDisabled(async (ctx) => updateDoc(doc(ctx.firestore(), "products", "combo"), { subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS" }));
for (const [label, change] of [
  ["subCategoryId (to a Grocery sub-category)", { subCategoryId: "GROCERY_SNACKS" }],
  ["subCategoryId (to a valid one)", { subCategoryId: "FASHION_WOMEN" }],
  ["subCategoryId (clear)", { subCategoryId: deleteField() }],
  ["leafCategoryId (to a Grocery leaf)", { leafCategoryId: "RICE" }],
  ["leafCategoryId (to a valid one)", { leafCategoryId: "FASHION_MEN_TOPWEAR" }],
  ["leafCategoryId (clear)", { leafCategoryId: deleteField() }],
  ["whole hierarchy", { categoryId: "GROCERY", subCategoryId: "GROCERY_FOODGRAINS", leafCategoryId: "RICE" }],
] as [string, Record<string, unknown>][]) {
  await check(`A admin browser write of a COMBO's ${label} — DENIED (server price-category route only)`, () => assertFails(updateDoc(admin("combo"), change)));
}
await check("A COMBO sub / leaf category added where none was stored — DENIED", async () => {
  await env.withSecurityRulesDisabled(async (ctx) => updateDoc(doc(ctx.firestore(), "products", "combo"), { subCategoryId: deleteField(), leafCategoryId: deleteField() }));
  await assertFails(updateDoc(admin("combo"), { subCategoryId: "GROCERY_SNACKS" }));
  await assertFails(updateDoc(admin("combo"), { leafCategoryId: "RICE" }));
});
await check("A unchanged: a SINGLE product's sub / leaf category (even Grocery ones) stays admin-browser editable",
  () => assertSucceeds(updateDoc(admin("single"), { subCategoryId: "GROCERY_SNACKS", leafCategoryId: "RICE" })));
await check("A unchanged: admin browser title / featured edit of a Combo still ALLOWED (lock is field-specific)",
  () => assertSucceeds(updateDoc(admin("combo"), { title: "Kurti Set v2", featured: false })));
await check("P1 admin browser cannot bundle a price change with an allowed field — DENIED as a whole", () => assertFails(updateDoc(admin("single"), { title: "X", sellingPrice: 100 })));
for (const id of ["single", "combo"]) {
  await check(`F-14 unchanged: admin browser direct mrp / discount write on the ${id} still ALLOWED`,
    () => assertSucceeds(updateDoc(admin(id), { mrp: 1200, discount: 30 })));
  // Integration policy B (PR #20): costPrice is private (productPrivate). It
  // may not be added or changed on the public product from any browser; a
  // legacy public copy may still be removed.
  await check(`policy B: admin browser cannot ADD costPrice to the ${id} — DENIED`, () => assertFails(updateDoc(admin(id), { costPrice: 350 })));
  await check(`policy B: admin browser cannot CHANGE a legacy costPrice on the ${id}, but may REMOVE it`, async () => {
    await env.withSecurityRulesDisabled(async (ctx) => updateDoc(doc(ctx.firestore(), "products", id), { costPrice: 300 }));
    await assertFails(updateDoc(admin(id), { costPrice: 301 }));
    await assertSucceeds(updateDoc(admin(id), { costPrice: deleteField() }));
  });
  // Integration policy A: moderatedBy (stored on BASE) can't be added, changed
  // or removed from a browser — only the server route and the ops tool clean it.
  await check(`policy A: admin browser cannot CHANGE or REMOVE moderatedBy on the ${id} — DENIED`, async () => {
    await assertFails(updateDoc(admin(id), { moderatedBy: "someone_else" }));
    await assertFails(updateDoc(admin(id), { moderatedBy: deleteField() }));
  });
}

// ---- Closure P2: no browser product delete ----
await reseed();
for (const id of ["single", "combo", "pending"]) {
  await check(`P2 admin browser DELETE of the ${id} product is DENIED (server /manage only)`, () => assertFails(deleteDoc(admin(id))));
  await check(`P2 seller DELETE of own ${id} product still DENIED`, () => assertFails(deleteDoc(seller(id))));
  await check(`P2 customer / signed-out DELETE of the ${id} product DENIED`, async () => { await assertFails(deleteDoc(customer(id))); await assertFails(deleteDoc(anon(id))); });
}

// ---- Stage 5A locks still hold for admins ----
await check("Stage 5A lock intact: admin browser cannot add hsn to a Combo", () => assertFails(updateDoc(admin("combo"), { hsn: "6204" })));
await check("unchanged helper: array changes in setContents are denied without the expression limit",
  () => assertFailsWithoutExpressionLimit(updateDoc(admin("combo"), { setContents: [] })));
await check("unchanged helper: nested array-item changes in setContents are denied without the expression limit",
  () => assertFailsWithoutExpressionLimit(updateDoc(admin("combo"), { setContents: [
    { itemId: "i_00000000000000c1", name: "Kurti", qty: 2 },
    { itemId: "i_00000000000000c2", name: "Pant", qty: 1 },
  ] })));

// ---- seller / customer / signed-out permissions unchanged ----
await reseed();
await check("seller still cannot approve their own product (approvalStatus), without the expression limit",
  () => assertFailsWithoutExpressionLimit(updateDoc(seller("pending"), { approvalStatus: "approved" })));
await check("seller still cannot clear re-review markers — DENIED", () => assertFails(updateDoc(seller("single"), { reReviewFields: deleteField() })));
await check("seller still cannot change price directly, without the expression limit",
  () => assertFailsWithoutExpressionLimit(updateDoc(seller("single"), { sellingPrice: 100 })));
await check("seller still cannot change a variant array directly, without the expression limit",
  () => assertFailsWithoutExpressionLimit(updateDoc(seller("single"), { variants: [{ id: "v1", price: 900, stock: 2 }] })));
await check("positive control: seller may still edit a non-reviewed listing field (warranty) on their approved product",
  () => assertSucceeds(updateDoc(seller("single"), { warranty: "1 year" })));
await check("positive control: seller may still edit the title of a PENDING product", () => assertSucceeds(updateDoc(seller("pending"), { title: "Pending Lamp v2" })));
await check("customer cannot write moderation fields — DENIED", () => assertFails(updateDoc(customer("single"), { active: false })));
await check("positive control: a signed-in customer's view increment still works", () => assertSucceeds(updateDoc(customer("single"), { views: 1 })));
await check("signed-out write DENIED", () => assertFails(updateDoc(anon("single"), { title: "x" })));
await check("positive control: public read of a product unchanged", () => assertSucceeds(getDoc(anon("combo"))));

await env.cleanup();
console.log(`\n${pass}/${pass + fail} rules checks passed`);
if (fail > 0) process.exitCode = 1;
