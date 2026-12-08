/*
 * LOCAL-ONLY Firestore RULES test (emulator) — Combo Stage 5A private tax data.
 *
 *   productTaxPrivate/{productId}  read: the product's own seller + admins;
 *                                  never another seller, a customer, an
 *                                  assigned delivery partner or a signed-out
 *                                  visitor. Write: nobody (Admin SDK only).
 *   orderTaxPrivate/{orderId}      read: admins only — not the order's own
 *                                  customer, its assigned delivery partner or
 *                                  the seller. Write: nobody.
 *   products/{id} (a Combo)        no browser — admin or owner — may add,
 *                                  change or remove hsn / gstRate / gstPercent
 *                                  / comboTaxReview, nor put tax keys into
 *                                  setContents. Positive controls prove the
 *                                  denials are not vacuous, and that a SINGLE
 *                                  product's rules are unchanged.
 *
 * Run:  npm test -- set-tax-5a-rules
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { deleteDoc, deleteField, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
import { requireLoopbackEmulators } from "./emulatorHost.mts";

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

const SELLER = "tax5a_seller";
const OTHER = "tax5a_other_seller";
const CUSTOMER = "tax5a_customer";
const RIDER = "tax5a_rider";
const ADMIN_EMAIL = "adminyogimart@gmail.com";

const BASE = {
  vendorId: SELLER, vendorName: "Asha Traders", title: "Kurti Set", description: "3 piece", brand: "Lumo",
  sellingPrice: 1299, mrp: 1999, stock: 5, sales: 0, rating: 0, reviewCount: 0, views: 0,
  wishlistCount: 0, productNumber: "PCT000001", createdAt: new Date("2026-01-01T00:00:00Z"),
  images: ["https://x/1.jpg"], thumbnail: "https://x/1.jpg", specifications: { Fabric: "Cotton" },
  warranty: "", returnDays: 7, sku: "KS-1",
  approvalStatus: "approved", approved: true, active: true, featured: false,
};
const COMBO = {
  ...BASE, listingType: "set",
  setContents: [{ itemId: "i_00000000000000a1", name: "Kurti", qty: 1 }, { itemId: "i_00000000000000a2", name: "Pant", qty: 1 }],
};
const SINGLE = { ...BASE, gstRate: 5, hsn: "6204" };
const TAX_DOC = {
  vendorId: SELLER,
  combo: { hsn: "6204", gstRate: 5 },
  items: {
    i_00000000000000a1: { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: new Date() },
    i_00000000000000a2: { hsn: "6203", gstRate: 12, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: new Date() },
  },
  comboTaxReview: { status: "UNVERIFIED", updatedAt: new Date() },
  updatedAt: new Date(),
};
const ORDER = { userId: CUSTOMER, deliveryPartnerId: "dp_1", status: "Confirmed", items: [{ id: "combo", name: "Kurti Set", qty: 1 }] };
const ORDER_TAX = { orderId: "order_1", lines: [{ lineIndex: 0, productId: "combo", items: [{ itemId: "i_00000000000000a1", hsn: "6204", gstRate: 5 }] }] };
const ORDER_COMBO_ITEMS = { orderId: "order_1", capturedAt: new Date(0), lines: [{ lineIndex: 0, productId: "combo", items: [{ itemId: "i_00000000000000a1", name: "Kurti", qty: 1 }, { itemId: "i_00000000000000a2", name: "Pant", qty: 1 }] }] };

async function reseed() {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const f = ctx.firestore();
    await setDoc(doc(f, "products", "combo"), COMBO);
    await setDoc(doc(f, "products", "combo_legacy"), { ...COMBO, gstRate: 5, hsn: "6204" });
    await setDoc(doc(f, "products", "single"), SINGLE);
    await setDoc(doc(f, "productTaxPrivate", "combo"), TAX_DOC);
    await setDoc(doc(f, "deliveryPartners", "dp_1"), { uid: RIDER, status: "Active", name: "Ravi" });
    await setDoc(doc(f, "orders", "order_1"), ORDER);
    await setDoc(doc(f, "orderTaxPrivate", "order_1"), ORDER_TAX);
    await setDoc(doc(f, "orderComboItemsPrivate", "order_1"), ORDER_COMBO_ITEMS);
  });
}

const as = (uid: string, email = `${uid}@example.com`) =>
  env.authenticatedContext(uid, { email, email_verified: true }).firestore();
const fsOf = {
  owner: () => as(SELLER),
  other: () => as(OTHER),
  customer: () => as(CUSTOMER),
  rider: () => as(RIDER),
  admin: () => as("tax5a_admin", ADMIN_EMAIL),
  anon: () => env.unauthenticatedContext().firestore(),
};

await reseed();

// ---------------- productTaxPrivate ----------------
await check("positive control: the Combo's own seller can read its productTaxPrivate record",
  () => assertSucceeds(getDoc(doc(fsOf.owner(), "productTaxPrivate", "combo"))));
await check("positive control: an admin can read productTaxPrivate",
  () => assertSucceeds(getDoc(doc(fsOf.admin(), "productTaxPrivate", "combo"))));
for (const who of ["other", "customer", "rider", "anon"] as const) {
  await check(`productTaxPrivate read by ${who === "other" ? "ANOTHER seller" : who} is DENIED`,
    () => assertFails(getDoc(doc(fsOf[who](), "productTaxPrivate", "combo"))));
}
await check("a missing productTaxPrivate record cannot be probed by the owner either (read of a non-existent record denied — permission-denied, exactly like another seller's record)",
  () => assertFails(getDoc(doc(fsOf.owner(), "productTaxPrivate", "combo_legacy"))));
// The seller pages' limitation (lib/products/comboTax readSellerComboTax): a
// record with NO vendorId is refused to its seller exactly like a missing one,
// so the browser can't tell them apart and must not show legacy values for a
// refused read. Only a reader the rules let see absence (an admin) gets
// exists() === false.
await env.withSecurityRulesDisabled(async (ctx) => {
  const { vendorId: _omit, ...noVendor } = TAX_DOC;
  await setDoc(doc(ctx.firestore(), "productTaxPrivate", "combo_novendor"), noVendor);
});
await check("a productTaxPrivate record with NO vendorId is DENIED to the owner (indistinguishable from a missing record in the browser)",
  () => assertFails(getDoc(doc(fsOf.owner(), "productTaxPrivate", "combo_novendor"))));
await check("an admin's read of a missing productTaxPrivate record SUCCEEDS with exists() false (absence is confirmable only where the rules allow the read)",
  async () => { const snap = await assertSucceeds(getDoc(doc(fsOf.admin(), "productTaxPrivate", "combo_legacy"))); if (snap.exists()) throw new Error("expected no document"); });
for (const who of ["owner", "other", "admin", "customer"] as const) {
  await check(`productTaxPrivate WRITE by ${who} is DENIED (update)`,
    () => assertFails(updateDoc(doc(fsOf[who](), "productTaxPrivate", "combo"), { "combo.gstRate": 0 })));
  await check(`productTaxPrivate WRITE by ${who} is DENIED (create)`,
    () => assertFails(setDoc(doc(fsOf[who](), "productTaxPrivate", "new_one"), { ...TAX_DOC, vendorId: who === "owner" ? SELLER : "x" })));
}
await check("productTaxPrivate DELETE by the owner is DENIED",
  () => assertFails(deleteDoc(doc(fsOf.owner(), "productTaxPrivate", "combo"))));
await check("productTaxPrivate DELETE by an admin browser is DENIED",
  () => assertFails(deleteDoc(doc(fsOf.admin(), "productTaxPrivate", "combo"))));

// ---------------- orderTaxPrivate ----------------
await check("positive control: the order's customer CAN read the order itself",
  () => assertSucceeds(getDoc(doc(fsOf.customer(), "orders", "order_1"))));
await check("positive control: the assigned delivery partner CAN read the order itself",
  () => assertSucceeds(getDoc(doc(fsOf.rider(), "orders", "order_1"))));
await check("positive control: an admin can read orderTaxPrivate",
  () => assertSucceeds(getDoc(doc(fsOf.admin(), "orderTaxPrivate", "order_1"))));
for (const who of ["customer", "rider", "owner", "other", "anon"] as const) {
  await check(`orderTaxPrivate read by ${who === "owner" ? "the Combo's seller" : who} is DENIED`,
    () => assertFails(getDoc(doc(fsOf[who](), "orderTaxPrivate", "order_1"))));
}
for (const who of ["admin", "customer", "owner"] as const) {
  await check(`orderTaxPrivate WRITE by ${who} is DENIED`,
    () => assertFails(setDoc(doc(fsOf[who](), "orderTaxPrivate", "order_2"), ORDER_TAX)));
}

// ---------------- orderComboItemsPrivate (Fix 2) ----------------
await check("positive control: an admin can read orderComboItemsPrivate",
  () => assertSucceeds(getDoc(doc(fsOf.admin(), "orderComboItemsPrivate", "order_1"))));
for (const who of ["customer", "rider", "owner", "other", "anon"] as const) {
  await check(`orderComboItemsPrivate read by ${who === "owner" ? "the Combo's seller" : who === "customer" ? "the order's own customer" : who} is DENIED`,
    () => assertFails(getDoc(doc(fsOf[who](), "orderComboItemsPrivate", "order_1"))));
}
for (const who of ["admin", "customer", "owner", "rider", "anon"] as const) {
  await check(`orderComboItemsPrivate CREATE by ${who} is DENIED`,
    () => assertFails(setDoc(doc(fsOf[who](), "orderComboItemsPrivate", "order_2"), { ...ORDER_COMBO_ITEMS, orderId: "order_2" })));
}
for (const who of ["admin", "customer", "owner"] as const) {
  await check(`orderComboItemsPrivate UPDATE by ${who} is DENIED`,
    () => assertFails(updateDoc(doc(fsOf[who](), "orderComboItemsPrivate", "order_1"), { lines: [] })));
  await check(`orderComboItemsPrivate DELETE by ${who} is DENIED`,
    () => assertFails(deleteDoc(doc(fsOf[who](), "orderComboItemsPrivate", "order_1"))));
}

// ---------------- public Combo: no tax field can be (re)published ----------------
await check("positive control: owner may still directly write an allowed field (warranty) on the Combo",
  () => assertSucceeds(updateDoc(doc(fsOf.owner(), "products", "combo"), { warranty: "6 months" })));
await check("positive control: an admin may still make an ordinary update (featured) on the Combo",
  () => assertSucceeds(updateDoc(doc(fsOf.admin(), "products", "combo"), { featured: true })));
for (const [label, patch] of [
  ["hsn", { hsn: "6204" }], ["gstRate", { gstRate: 5 }], ["gstPercent", { gstPercent: 5 }],
  ["comboTaxReview", { comboTaxReview: { status: "VERIFIED" } }],
] as const) {
  await check(`owner direct ADD of ${label} on the Combo is DENIED`,
    () => assertFails(updateDoc(doc(fsOf.owner(), "products", "combo"), patch as Record<string, unknown>)));
  await check(`admin browser ADD of ${label} on the Combo is DENIED`,
    () => assertFails(updateDoc(doc(fsOf.admin(), "products", "combo"), patch as Record<string, unknown>)));
}
await check("owner direct CHANGE of a legacy public hsn on a Combo is DENIED",
  () => assertFails(updateDoc(doc(fsOf.owner(), "products", "combo_legacy"), { hsn: "9999" })));
await check("admin browser REMOVE / CHANGE of a legacy public gstRate on a Combo is DENIED",
  () => assertFails(updateDoc(doc(fsOf.admin(), "products", "combo_legacy"), { gstRate: deleteField() })));
await check("owner direct write of tax keys INTO setContents is DENIED",
  () => assertFails(updateDoc(doc(fsOf.owner(), "products", "combo"), {
    setContents: [{ itemId: "i_00000000000000a1", name: "Kurti", qty: 1, hsn: "6204", gstRate: 5 }, { itemId: "i_00000000000000a2", name: "Pant", qty: 1 }],
  })));
await check("admin browser write of tax keys INTO setContents is DENIED",
  () => assertFails(updateDoc(doc(fsOf.admin(), "products", "combo"), {
    setContents: [{ itemId: "i_00000000000000a1", name: "Kurti", qty: 1, taxClassificationStatus: "VERIFIED" }],
  })));

// ---------------- single product: unchanged ----------------
await check("single product regression: owner direct change of its hsn is still ALLOWED (as before Stage 5A)",
  () => assertSucceeds(updateDoc(doc(fsOf.owner(), "products", "single"), { hsn: "6205" })));
await check("single product regression: owner direct change of gstRate is still DENIED (as before Stage 5A)",
  () => assertFails(updateDoc(doc(fsOf.owner(), "products", "single"), { gstRate: 12 })));
await check("single product regression: an admin may still update a single product's hsn / gstRate (as before Stage 5A)",
  () => assertSucceeds(updateDoc(doc(fsOf.admin(), "products", "single"), { hsn: "6206", gstRate: 12 })));
await check("single product regression: anyone can still read the public product (incl. a signed-out visitor)",
  () => assertSucceeds(getDoc(doc(fsOf.anon(), "products", "single"))));

await env.cleanup();
console.log(`\n${pass}/${pass + fail} rules checks passed`);
process.exit(fail === 0 ? 0 : 1);
