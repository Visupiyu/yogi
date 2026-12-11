/*
 * LOCAL-ONLY Firestore RULES test (emulator) — Set / Combo products, P1.
 *   A seller can NEVER write listingType or setContents directly — on a
 *   pending, rejected or approved product, set or single. Both change only
 *   through app/api/seller/update-product (which refuses a listingType change
 *   and re-reviews approved contents). The direct-write allow-list is
 *   unchanged: a positive control proves an ordinary allowed field still
 *   writes, so the denials are not vacuous.
 *   An ADMIN browser is held to the same rule for these two fields (adding,
 *   changing or removing either is denied), while ordinary admin field
 *   updates and product deletion keep working (positive controls).
 *
 * Run:  npm test -- set-products-rules
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { deleteDoc, deleteField, doc, setDoc, updateDoc } from "firebase/firestore";

const hostPort = process.env.FIRESTORE_EMULATOR_HOST;
if (!hostPort || !/^(127\.0\.0\.1|localhost):\d+$/.test(hostPort)) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST is not a local emulator. Run under `firebase emulators:exec`.");
  process.exit(2);
}
const [host, port] = hostPort.split(":");
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const env = await initializeTestEnvironment({
  projectId: "demo-yomico-test",
  firestore: { rules: fs.readFileSync(path.join(REPO, "firestore.rules"), "utf8"), host, port: Number(port) },
});

let pass = 0;
let fail = 0;
async function check(name: string, fn: () => Promise<unknown>) {
  try { await fn(); console.log(`PASS  ${name}`); pass++; }
  catch (e) { console.log(`FAIL  ${name}  — ${(e as Error).message}`); fail++; }
}

const SELLER = "set_rules_seller";
const BASE = {
  vendorId: SELLER, vendorName: "Asha Traders", title: "Kurti Set", description: "3 piece", brand: "Lumo",
  sellingPrice: 1299, mrp: 1999, stock: 5, sales: 0, gstRate: 5, rating: 0, reviewCount: 0, views: 0,
  wishlistCount: 0, productNumber: "PCT000001", createdAt: new Date("2026-01-01T00:00:00Z"),
  images: ["https://x/1.jpg"], thumbnail: "https://x/1.jpg", specifications: { Fabric: "Cotton" },
  warranty: "", returnDays: 7, sku: "KS-1",
};
const CONTENTS = [{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }];
const SET = { ...BASE, listingType: "set", setContents: CONTENTS };
const MOD = {
  approved: { approvalStatus: "approved", approved: true, active: true, featured: false },
  pending: { approvalStatus: "pending", approved: false, active: false, featured: false },
  rejected: { approvalStatus: "rejected", approved: false, active: false, featured: false },
};

async function reseed() {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const f = ctx.firestore();
    for (const [state, m] of Object.entries(MOD)) {
      await setDoc(doc(f, "products", `set_${state}`), { ...SET, ...m });
      await setDoc(doc(f, "products", `single_${state}`), { ...BASE, ...m });
    }
  });
}
const owner = (id: string) =>
  doc(env.authenticatedContext(SELLER, { email: `${SELLER}@example.com`, email_verified: true }).firestore(), "products", id);

await reseed();

for (const state of Object.keys(MOD)) {
  await check(`positive control: owner may still directly write an allowed field (warranty) on the ${state} set`,
    () => assertSucceeds(updateDoc(owner(`set_${state}`), { warranty: "6 months" })));
  await check(`owner direct write of setContents on the ${state} set is DENIED`,
    () => assertFails(updateDoc(owner(`set_${state}`), { setContents: [{ name: "Kurti", qty: 2 }] })));
  await check(`owner direct delete of setContents on the ${state} set is DENIED`,
    () => assertFails(updateDoc(owner(`set_${state}`), { setContents: deleteField() })));
  await check(`owner direct change of listingType set→single on the ${state} set is DENIED`,
    () => assertFails(updateDoc(owner(`set_${state}`), { listingType: "single" })));
  await check(`owner direct removal of listingType on the ${state} set is DENIED`,
    () => assertFails(updateDoc(owner(`set_${state}`), { listingType: deleteField() })));
  await check(`owner direct conversion of the ${state} single product into a set is DENIED`,
    () => assertFails(updateDoc(owner(`single_${state}`), { listingType: "set", setContents: CONTENTS })));
  await check(`owner direct write of setContents alone on the ${state} single product is DENIED`,
    () => assertFails(updateDoc(owner(`single_${state}`), { setContents: CONTENTS })));
}
await check("seller cannot CREATE a set product directly (client product create is denied)",
  () => assertFails(setDoc(owner("new_set"), { ...SET, ...MOD.pending })));

// ---- Admin BROWSER writes (firestore.rules products update, admin branch) ----
// An admin may update any other product field and may delete a product, but
// may never add, change or remove listingType / setContents from a browser:
// those change only through the validated server routes.
const ADMIN_EMAIL = "adminyogimart@gmail.com";
const admin = (id: string) =>
  doc(env.authenticatedContext("set_rules_admin", { email: ADMIN_EMAIL, email_verified: true }).firestore(), "products", id);

await reseed();
for (const state of Object.keys(MOD)) {
  await check(`admin positive control: may update an ordinary field (title) on the ${state} set`,
    () => assertSucceeds(updateDoc(admin(`set_${state}`), { title: `Kurti Set (${state})` })));
  await check(`admin positive control: may update an ordinary field (featured) on the ${state} single product`,
    () => assertSucceeds(updateDoc(admin(`single_${state}`), { featured: true })));
  await check(`admin positive control: re-sending the ${state} set's UNCHANGED contents and type is allowed`,
    () => assertSucceeds(updateDoc(admin(`set_${state}`), { listingType: "set", setContents: CONTENTS, warranty: "1 year" })));
  await check(`admin direct CHANGE of setContents on the ${state} set is DENIED`,
    () => assertFails(updateDoc(admin(`set_${state}`), { setContents: [{ name: "Kurti", qty: 2 }] })));
  await check(`admin direct REMOVAL of setContents on the ${state} set is DENIED`,
    () => assertFails(updateDoc(admin(`set_${state}`), { setContents: deleteField() })));
  await check(`admin direct CHANGE of listingType set→single on the ${state} set is DENIED`,
    () => assertFails(updateDoc(admin(`set_${state}`), { listingType: "single" })));
  await check(`admin direct REMOVAL of listingType on the ${state} set is DENIED`,
    () => assertFails(updateDoc(admin(`set_${state}`), { listingType: deleteField() })));
  await check(`admin direct ADDITION of listingType "set" + setContents to the ${state} single product is DENIED`,
    () => assertFails(updateDoc(admin(`single_${state}`), { listingType: "set", setContents: CONTENTS })));
  await check(`admin direct ADDITION of setContents alone to the ${state} single product is DENIED`,
    () => assertFails(updateDoc(admin(`single_${state}`), { setContents: CONTENTS })));
  await check(`admin direct ADDITION of an explicit listingType "single" to the ${state} single product is DENIED`,
    () => assertFails(updateDoc(admin(`single_${state}`), { listingType: "single" })));
  await check(`admin change bundling an allowed field with a setContents change on the ${state} set is DENIED as a whole`,
    () => assertFails(updateDoc(admin(`set_${state}`), { title: "Renamed", setContents: [{ name: "Kurti", qty: 3 }] })));
}
await check("admin still cannot CREATE a product from the browser (create is server-only)",
  () => assertFails(setDoc(admin("admin_new_set"), { ...SET, ...MOD.pending })));
// Stage 6A closure (P2): changed deliberately — the admin browser can no
// longer delete a product; deletion goes through the sales-aware server route
// (app/api/admin/products/[id]/manage). Was: "admin positive control: may
// still DELETE ...".
for (const state of Object.keys(MOD)) {
  await check(`admin browser DELETE of the ${state} set product is DENIED (server /manage only)`,
    () => assertFails(deleteDoc(admin(`set_${state}`))));
  await check(`admin browser DELETE of the ${state} single product is DENIED (server /manage only)`,
    () => assertFails(deleteDoc(admin(`single_${state}`))));
}

await env.cleanup();
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
