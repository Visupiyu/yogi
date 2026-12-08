/**
 * INTEGRATION — combined Firestore rules matrix for main + PR #20 (public-data
 * privacy) + Combo Stage 5A / 6A, against the ONE reconciled firestore.rules.
 *
 *   Products: single and Combo, each pending / live / blocked / archived.
 *   Actors:   admin, owning seller, another seller, a signed-in customer,
 *             signed-out.
 *   Covers:   moderation fields; chargeable prices and variants; category,
 *             sub- and leaf category; costPrice and moderatedBy add / change
 *             / remove (integration policies A and B); MRP and discount; Combo
 *             tax fields and setContents; deletion; ordinary seller edits
 *             (POSITIVE controls); view counter; every private collection;
 *             reviews, questions and settings.
 *
 * Every expectation is stated per actor; a denial is only meaningful next to
 * the positive controls that prove the same actor CAN write.
 *
 * Run:  npm test -- integration-rules
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { addDoc, collection, deleteDoc, deleteField, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";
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

const OWNER = "int_owner";
const OTHER = "int_other";
const CUSTOMER = "int_customer";
const ADMIN_EMAIL = "adminyogimart@gmail.com";
type Actor = "admin" | "owner" | "other" | "customer" | "anon";
const ACTORS: Actor[] = ["admin", "owner", "other", "customer", "anon"];
const fsOf = (a: Actor) =>
  a === "admin" ? env.authenticatedContext("int_admin", { email: ADMIN_EMAIL, email_verified: true }).firestore()
  : a === "owner" ? env.authenticatedContext(OWNER).firestore()
  : a === "other" ? env.authenticatedContext(OTHER).firestore()
  : a === "customer" ? env.authenticatedContext(CUSTOMER).firestore()
  : env.unauthenticatedContext().firestore();
const p = (a: Actor, id: string) => doc(fsOf(a), "products", id);

const STATES = {
  pending: { approvalStatus: "pending", approved: false, active: false },
  live: { approvalStatus: "approved", approved: true, active: true },
  blocked: { approvalStatus: "approved", approved: true, active: false },
  archived: { approvalStatus: "approved", approved: true, active: false, archived: true, archivedFromStatus: "live" },
} as const;
type State = keyof typeof STATES;
const SINGLE = {
  vendorId: OWNER, vendorName: "Int Traders", title: "Lamp", description: "x", brand: "B",
  categoryId: "HOME", subCategoryId: "HOME_DECOR", leafCategoryId: "HOME_LAMPS",
  sellingPrice: 799, mrp: 999, discount: 20, stock: 5, sales: 0, views: 3, featured: false, warranty: "",
  hsn: "9405", gstRate: 12, variants: [{ id: "v1", price: 899, stock: 2 }], moderatedAt: new Date("2026-10-01T00:00:00Z"),
};
const COMBO = {
  ...SINGLE, title: "Kurti Set", categoryId: "FASHION", subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS",
  listingType: "set", setContents: [{ itemId: "i_00000000000000d1", name: "Kurti", qty: 1 }, { itemId: "i_00000000000000d2", name: "Pant", qty: 1 }],
  hsn: undefined, gstRate: undefined,
};
delete (COMBO as Record<string, unknown>).hsn;
delete (COMBO as Record<string, unknown>).gstRate;
const KINDS = { single: SINGLE, combo: COMBO } as const;
type Kind = keyof typeof KINDS;
const PRODUCTS: [string, Kind, State][] = [];
for (const k of Object.keys(KINDS) as Kind[]) for (const s of Object.keys(STATES) as State[]) PRODUCTS.push([`${k}_${s}`, k, s]);

async function reseed(extra: Record<string, unknown> = {}) {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async (ctx) => {
    const f = ctx.firestore();
    for (const [id, k, s] of PRODUCTS) await setDoc(doc(f, "products", id), { ...KINDS[k], ...STATES[s], ...extra });
    await setDoc(doc(f, "productPrivate", "single_live"), { costPrice: 300, vendorId: OWNER });
    await setDoc(doc(f, "productModerationPrivate", "single_live"), { moderatedBy: "int_admin" });
    await setDoc(doc(f, "productTaxPrivate", "combo_live"), { vendorId: OWNER, combo: { hsn: "6204", gstRate: 5 }, items: [] });
    await setDoc(doc(f, "orderTaxPrivate", "o1"), { lines: [] });
    await setDoc(doc(f, "orderComboItemsPrivate", "o1"), { lines: [] });
    await setDoc(doc(f, "productQuestionsPrivate", "q1"), { userId: CUSTOMER, vendorId: OWNER });
    await setDoc(doc(f, "reviewsPrivate", "r1"), { userId: CUSTOMER, orderId: "o1", vendorId: OWNER });
    await setDoc(doc(f, "adminSettings", "global"), { commissionEnabled: true, commissionRate: 10 });
    await setDoc(doc(f, "vendorPublicSuppressions", OTHER), { suppressedBy: "ops", suppressedReason: "x" });
    await setDoc(doc(f, "productQuestions", "q1"), { productId: "single_live", question: "Size?", status: "Pending", customerName: "C" });
    await setDoc(doc(f, "reviews", "r1"), { productId: "single_live", rating: 5, review: "Good", customerName: "C", photos: [] });
    await setDoc(doc(f, "settings", "global"), { deliveryCost: 40, upiEnabled: false });
  });
}

// expectation helper: allowed set of actors; everyone else must be denied.
async function matrix(label: string, id: string, change: Record<string, unknown>, allowed: Actor[], reseedEach = true, extra: Record<string, unknown> = {}) {
  for (const a of ACTORS) {
    if (reseedEach) await reseed(extra);
    const ok = allowed.includes(a);
    await check(`${label} — ${id} — ${a}: ${ok ? "ALLOWED" : "DENIED"}`, () => (ok ? assertSucceeds(updateDoc(p(a, id), change)) : assertFails(updateDoc(p(a, id), change))));
  }
}

// ---------- 1. moderation fields: nobody, from any browser ----------
for (const [id] of PRODUCTS) {
  await reseed();
  for (const a of ACTORS) {
    await check(`moderation — ${id} — ${a}: approvalStatus/active/archived/reReview writes DENIED`, async () => {
      await assertFails(updateDoc(p(a, id), { approvalStatus: id.endsWith("pending") ? "approved" : "rejected" }));
      await assertFails(updateDoc(p(a, id), { active: !id.endsWith("live") }));
      await assertFails(updateDoc(p(a, id), { archived: !id.endsWith("archived") }));
      await assertFails(updateDoc(p(a, id), { reReviewFields: ["title"] }));
    });
  }
}

// ---------- 2. chargeable prices and variants: server only ----------
for (const [id] of PRODUCTS) {
  await reseed();
  for (const a of ACTORS) {
    await check(`prices — ${id} — ${a}: sellingPrice / price / variants writes DENIED`, async () => {
      await assertFails(updateDoc(p(a, id), { sellingPrice: 999 }));
      await assertFails(updateDoc(p(a, id), { price: 999 }));
      await assertFails(updateDoc(p(a, id), { variants: [{ id: "v1", price: 100, stock: 2 }] }));
    });
  }
}

// ---------- 3. category hierarchy ----------
for (const [id, kind, state] of PRODUCTS) {
  for (const field of ["categoryId", "subCategoryId", "leafCategoryId"]) {
    const allowed: Actor[] = [];
    if (kind === "single") allowed.push("admin"); // Combo hierarchy is server-only for admins
    if (state === "pending") allowed.push("owner"); // pre-existing seller category lock: pending / rejected only
    await matrix(`category ${field}`, id, { [field]: "GROCERY_X" }, allowed);
  }
}

// ---------- 4. costPrice (policy B) and moderatedBy (policy A) ----------
for (const [id] of [PRODUCTS[1], PRODUCTS[5]]) {
  await matrix("costPrice ADD", id, { costPrice: 350 }, []);
  await matrix("costPrice CHANGE (legacy public copy)", id, { costPrice: 351 }, [], true, { costPrice: 300 });
  await matrix("costPrice REMOVE (legacy public copy) — admin cleanup only", id, { costPrice: deleteField() }, ["admin"], true, { costPrice: 300 });
  await matrix("moderatedBy ADD", id, { moderatedBy: "x" }, []);
  await matrix("moderatedBy CHANGE (legacy public copy)", id, { moderatedBy: "y" }, [], true, { moderatedBy: "old" });
  await matrix("moderatedBy REMOVE (legacy public copy) — server / ops only (policy A)", id, { moderatedBy: deleteField() }, [], true, { moderatedBy: "old" });
}

// ---------- 5. MRP / discount (F-14: admin yes, seller server-only) ----------
for (const [id] of PRODUCTS) {
  await matrix("mrp / discount", id, { mrp: 1500, discount: 46 }, ["admin"]);
}

// ---------- 6. tax fields and setContents ----------
for (const [id, kind] of PRODUCTS) {
  await matrix("hsn", id, { hsn: "6109" }, kind === "single" ? ["admin", "owner"] : []);
  await matrix("gstRate", id, { gstRate: 18 }, kind === "single" ? ["admin"] : []);
  await matrix("gstPercent", id, { gstPercent: 18 }, kind === "single" ? ["admin"] : []);
  await matrix("comboTaxReview", id, { comboTaxReview: { status: "VERIFIED" } }, kind === "single" ? ["admin"] : []);
  await matrix("setContents", id, { setContents: [{ name: "X", qty: 1 }] }, []);
  await matrix("listingType", id, { listingType: kind === "single" ? "set" : "single" }, []);
}

// ---------- 7. delete: nobody from a browser ----------
for (const [id] of PRODUCTS) {
  for (const a of ACTORS) {
    await reseed();
    await check(`delete — ${id} — ${a}: DENIED (admin deletes via /manage only)`, () => assertFails(deleteDoc(p(a, id))));
  }
}

// ---------- 8. POSITIVE seller edits and other admin edits ----------
for (const [id, , state] of PRODUCTS) {
  await matrix("ordinary listing edit (warranty, returnDays)", id, { warranty: "1 year", returnDays: 7 }, ["admin", "owner"]);
  await matrix("content edit (title)", id, { title: "Lamp v2" }, state === "pending" ? ["admin", "owner"] : ["admin"]);
  await matrix("admin featured flag", id, { featured: true }, ["admin"]);
}

// ---------- 9. view counter ----------
for (const [id] of [PRODUCTS[1], PRODUCTS[5]]) {
  await reseed();
  await check(`views — ${id} — signed-in +1 ALLOWED (customer, other seller); signed-out DENIED; +2 DENIED`, async () => {
    await assertSucceeds(updateDoc(p("customer", id), { views: 4 }));
    await assertSucceeds(updateDoc(p("other", id), { views: 5 }));
    await assertFails(updateDoc(p("anon", id), { views: 6 }));
    await assertFails(updateDoc(p("customer", id), { views: 7 }));
  });
  await check(`public read — ${id} — signed-out ALLOWED`, () => assertSucceeds(getDoc(p("anon", id))));
}

// ---------- 10. private collections ----------
await reseed();
const PRIVATE: [string, string, Actor[]][] = [
  ["productPrivate", "single_live", ["admin", "owner"]],
  ["productTaxPrivate", "combo_live", ["admin", "owner"]],
  ["productModerationPrivate", "single_live", ["admin"]],
  ["orderTaxPrivate", "o1", ["admin"]],
  ["orderComboItemsPrivate", "o1", ["admin"]],
  ["productQuestionsPrivate", "q1", ["admin"]],
  ["reviewsPrivate", "r1", ["admin"]],
  ["adminSettings", "global", ["admin"]],
  ["vendorPublicSuppressions", OTHER, ["admin"]],
];
for (const [col, id, readers] of PRIVATE) {
  for (const a of ACTORS) {
    const ok = readers.includes(a);
    await check(`${col} read — ${a}: ${ok ? "ALLOWED" : "DENIED"}`, () => (ok ? assertSucceeds(getDoc(doc(fsOf(a), col, id))) : assertFails(getDoc(doc(fsOf(a), col, id)))));
    await check(`${col} write — ${a}: DENIED (Admin SDK only, admin browser included)`, async () => {
      await assertFails(setDoc(doc(fsOf(a), col, id), { x: 1 }, { merge: true }));
      await assertFails(setDoc(doc(fsOf(a), col, `new_${a}`), { x: 1 }));
      await assertFails(deleteDoc(doc(fsOf(a), col, id)));
    });
  }
}

// ---------- 11. reviews, questions, settings ----------
for (const a of ACTORS) {
  await check(`productQuestions — ${a}: public read ALLOWED; create / update / delete DENIED (server routes only)`, async () => {
    await assertSucceeds(getDoc(doc(fsOf(a), "productQuestions", "q1")));
    await assertFails(addDoc(collection(fsOf(a), "productQuestions"), { productId: "single_live", question: "Q?", status: "Pending" }));
    await assertFails(updateDoc(doc(fsOf(a), "productQuestions", "q1"), { answer: "Yes", status: "Answered" }));
    await assertFails(deleteDoc(doc(fsOf(a), "productQuestions", "q1")));
  });
  await check(`reviews — ${a}: public read ALLOWED; create / delete DENIED (server routes only)`, async () => {
    await assertSucceeds(getDoc(doc(fsOf(a), "reviews", "r1")));
    await assertFails(addDoc(collection(fsOf(a), "reviews"), { productId: "single_live", rating: 5, review: "x", photos: [] }));
    await assertFails(deleteDoc(doc(fsOf(a), "reviews", "r1")));
  });
  await check(`settings/global — ${a}: public read ALLOWED; ${a === "admin" ? "only public fields writable" : "write DENIED"}`, async () => {
    await assertSucceeds(getDoc(doc(fsOf(a), "settings", "global")));
    if (a === "admin") {
      await assertSucceeds(updateDoc(doc(fsOf(a), "settings", "global"), { deliveryCost: 50 }));
      await assertFails(updateDoc(doc(fsOf(a), "settings", "global"), { commissionRate: 12 }));
    } else {
      await assertFails(updateDoc(doc(fsOf(a), "settings", "global"), { deliveryCost: 0 }));
    }
  });
}

// ---------- 12. product create: server only for everyone ----------
for (const a of ACTORS) {
  await check(`product create — ${a}: DENIED (create-product / bulk-create are server routes)`,
    () => assertFails(setDoc(doc(fsOf(a), "products", `new_${a}`), { ...SINGLE, ...STATES.pending })));
}

// ---------- 13. token shapes (isAdmin() must not error on a missing claim) ----------
// A token without an email claim (phone sign-in) once made isAdmin() an
// evaluation error, so the admin branch's diff() terms were still evaluated
// and large live Combos were denied on the rules budget. Every owner token
// shape must get the same answer, and no non-admin shape may act as admin.
const TOKEN_SHAPES: [string, Record<string, unknown>][] = [
  ["no email claim", {}],
  ["verified email", { email: "owner@seller.test", email_verified: true }],
  ["unverified email", { email: "owner@seller.test", email_verified: false }],
  ["phone only", { phone_number: "+910000000001" }],
];
for (const [id] of PRODUCTS) {
  for (const [shape, claims] of TOKEN_SHAPES) {
    await reseed();
    const owner = env.authenticatedContext(OWNER, claims).firestore();
    await check(`token shape — ${id} — owner (${shape}): ordinary edit ALLOWED, mrp DENIED`, async () => {
      await assertSucceeds(updateDoc(doc(owner, "products", id), { warranty: "2 years", returnDays: 10 }));
      await assertFails(updateDoc(doc(owner, "products", id), { mrp: 2000 }));
    });
  }
}
await reseed();
await check("token shape — admin email NOT verified: not an admin (featured / mrp / private read DENIED)", async () => {
  const f = env.authenticatedContext("int_admin_unverified", { email: ADMIN_EMAIL, email_verified: false }).firestore();
  await assertFails(updateDoc(doc(f, "products", "single_live"), { featured: true }));
  await assertFails(updateDoc(doc(f, "products", "single_live"), { mrp: 2000 }));
  await assertFails(getDoc(doc(f, "productModerationPrivate", "single_live")));
});
await check("token shape — phone-only user: not an admin (productPrivate read DENIED)", () =>
  assertFails(getDoc(doc(env.authenticatedContext("int_phone", { phone_number: "+910000000002" }).firestore(), "productPrivate", "single_live"))));

await env.cleanup();
console.log(`\n${pass}/${pass + fail} integration rules checks passed`);
if (fail > 0) process.exitCode = 1;
