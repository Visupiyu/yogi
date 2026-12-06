/*
 * Rules for the public-data privacy cleanup (lib/publicData/publicFieldPolicy.ts):
 *   - settings/global stays publicly readable, but an admin browser may only
 *     ADD or CHANGE customer-facing fields (no commission config, no
 *     updatedBy); removing a legacy field is allowed.
 *   - adminSettings / productModerationPrivate / productQuestionsPrivate:
 *     admin read only, no client write.
 *   - productPrivate: admin or the product's own seller may read; no client write.
 *   - Existing public reads (settings, products, productQuestions, reviews,
 *     vendors_public) are unchanged.
 * LOCAL EMULATOR ONLY.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { deleteDoc, deleteField, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";

const fsHost = process.env.FIRESTORE_EMULATOR_HOST;
if (!fsHost || !/^(127\.0\.0\.1|localhost):\d+$/.test(fsHost)) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST must be a local emulator. Run under `firebase emulators:exec`.");
  process.exit(2);
}
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const [fh, fp] = fsHost.split(":");
const env = await initializeTestEnvironment({
  projectId: "demo-yomico-test",
  firestore: { rules: fs.readFileSync(path.join(REPO, "firestore.rules"), "utf8"), host: fh, port: Number(fp) },
});

let pass = 0;
let fail = 0;
async function check(name: string, fn: () => Promise<unknown>) {
  try { await fn(); console.log(`PASS  ${name}`); pass++; }
  catch (e) { console.log(`FAIL  ${name}  — ${(e as Error).message}`); fail++; }
}

const admin = env.authenticatedContext("owner_uid", { email: "adminyogimart@gmail.com", email_verified: true });
const seller = env.authenticatedContext("seller_1", { email: "seller_1@example.com", email_verified: true });
const otherSeller = env.authenticatedContext("seller_2", { email: "seller_2@example.com", email_verified: true });
const anon = env.unauthenticatedContext();

await env.clearFirestore();
await env.withSecurityRulesDisabled(async (c) => {
  const f = c.firestore();
  await setDoc(doc(f, "settings", "global"), { freeShippingThreshold: 499, standardShippingCharge: 49, upiEnabled: false, commissionRate: 0.1, updatedBy: "someone@example.com" });
  await setDoc(doc(f, "adminSettings", "global"), { commissionRate: 0.1 });
  await setDoc(doc(f, "productPrivate", "p1"), { costPrice: 300, vendorId: "seller_1" });
  await setDoc(doc(f, "productModerationPrivate", "p1"), { moderatedBy: "owner_uid" });
  await setDoc(doc(f, "productQuestionsPrivate", "q1"), { userId: "cust_1", vendorId: "seller_1" });
  await setDoc(doc(f, "products", "p1"), { title: "Bottle", vendorId: "seller_1", approved: true, active: true });
  await setDoc(doc(f, "productQuestions", "q1"), { productId: "p1", question: "?", customerName: "Ann" });
  await setDoc(doc(f, "reviews", "r1"), { productId: "p1", rating: 5, review: "ok", customerName: "Ann" });
  await setDoc(doc(f, "vendors_public", "seller_1"), { uid: "seller_1", businessName: "Shop", status: "Approved" });
});

await check("R1 public reads unchanged: anyone reads settings, products, productQuestions, reviews, vendors_public", async () => {
  const f = anon.firestore();
  for (const [c, id] of [["settings", "global"], ["products", "p1"], ["productQuestions", "q1"], ["reviews", "r1"], ["vendors_public", "seller_1"]]) {
    await assertSucceeds(getDoc(doc(f, c, id)));
  }
});

await check("R2 admin may save customer-facing settings and REMOVE legacy updatedBy / commission fields (the admin page's save)", async () => {
  const f = admin.firestore();
  await assertSucceeds(setDoc(doc(f, "settings", "global"), { freeShippingThreshold: 599, upiEnabled: true, upiVpa: "shop@upi", upiPayeeName: "YOMICO", updatedBy: deleteField() }, { merge: true }));
  await assertSucceeds(updateDoc(doc(f, "settings", "global"), { commissionRate: deleteField() }));
});

await check("R3 admin browser may NOT add or change commission config or updatedBy on public settings", async () => {
  const f = admin.firestore();
  await assertFails(setDoc(doc(f, "settings", "global"), { commissionRate: 0.2 }, { merge: true }));
  await assertFails(setDoc(doc(f, "settings", "global"), { commissionEnabled: true }, { merge: true }));
  await assertFails(setDoc(doc(f, "settings", "global"), { updatedBy: "admin@example.com" }, { merge: true }));
  await assertFails(setDoc(doc(f, "settings", "other"), { commissionRate: 0.2 }));
});

await check("R4 non-admins still cannot write settings", async () => {
  await assertFails(setDoc(doc(seller.firestore(), "settings", "global"), { freeShippingThreshold: 1 }, { merge: true }));
  await assertFails(setDoc(doc(anon.firestore(), "settings", "global"), { freeShippingThreshold: 1 }, { merge: true }));
});

await check("R5 adminSettings / productModerationPrivate / productQuestionsPrivate: admin reads; seller, anonymous and other users cannot", async () => {
  for (const [c, id] of [["adminSettings", "global"], ["productModerationPrivate", "p1"], ["productQuestionsPrivate", "q1"]]) {
    await assertSucceeds(getDoc(doc(admin.firestore(), c, id)));
    await assertFails(getDoc(doc(seller.firestore(), c, id)));
    await assertFails(getDoc(doc(anon.firestore(), c, id)));
  }
});

await check("R6 productPrivate: admin and the product's OWN seller read it; another seller and anonymous cannot", async () => {
  await assertSucceeds(getDoc(doc(admin.firestore(), "productPrivate", "p1")));
  await assertSucceeds(getDoc(doc(seller.firestore(), "productPrivate", "p1")));
  await assertFails(getDoc(doc(otherSeller.firestore(), "productPrivate", "p1")));
  await assertFails(getDoc(doc(anon.firestore(), "productPrivate", "p1")));
});

await check("R7 no client — admin included — writes any companion collection (Admin SDK only)", async () => {
  for (const ctx of [admin, seller, anon]) {
    const f = ctx.firestore();
    await assertFails(setDoc(doc(f, "adminSettings", "global"), { commissionRate: 0 }));
    await assertFails(setDoc(doc(f, "productPrivate", "p1"), { costPrice: 1, vendorId: "seller_1" }));
    await assertFails(setDoc(doc(f, "productModerationPrivate", "p1"), { moderatedBy: "x" }));
    await assertFails(setDoc(doc(f, "productQuestionsPrivate", "q1"), { userId: "x" }));
  }
});

await check("R8 a seller still cannot write costPrice on the public product directly (existing freeze unchanged)", async () => {
  await assertFails(updateDoc(doc(seller.firestore(), "products", "p1"), { costPrice: 10 }));
});

const customer = env.authenticatedContext("cust_1", { email: "cust_1@example.com", email_verified: true });
await env.withSecurityRulesDisabled(async (c) => {
  const f = c.firestore();
  await setDoc(doc(f, "orders", "o1"), { userId: "cust_1", status: "Delivered", items: [{ productId: "p1" }] });
  await setDoc(doc(f, "reviewsPrivate", "k1"), { userId: "cust_1", orderId: "o1", productId: "p1" });
});

await check("R9 reviews: no client may create one directly (even a fully valid old-app write with its own delivered order) — server route only", async () => {
  const f = customer.firestore();
  await assertFails(setDoc(doc(f, "reviews", "rx"), { productId: "p1", orderId: "o1", userId: "cust_1", rating: 5, review: "ok", photos: [], customerName: "C" }));
  await assertFails(setDoc(doc(f, "reviews", "ry"), { productId: "p1", rating: 5, review: "ok", photos: [], customerName: "C" }));
});

await check("R10 productQuestions: no client may create one directly (the old app write with userId / vendorId / customerEmail is refused)", async () => {
  const f = customer.firestore();
  await assertFails(setDoc(doc(f, "productQuestions", "qx"), { productId: "p1", vendorId: "seller_1", userId: "cust_1", customerEmail: "cust_1@example.com", customerName: "C", question: "?", answer: "", status: "Pending" }));
  await assertFails(setDoc(doc(f, "productQuestions", "qy"), { productId: "p1", customerName: "C", question: "?", answer: "", status: "Pending" }));
});

await check("R11 reviewsPrivate: admin reads; the reviewer, a seller and anonymous cannot read; nobody writes", async () => {
  await assertSucceeds(getDoc(doc(admin.firestore(), "reviewsPrivate", "k1")));
  for (const ctx of [customer, seller, anon]) await assertFails(getDoc(doc(ctx.firestore(), "reviewsPrivate", "k1")));
  for (const ctx of [admin, customer]) await assertFails(setDoc(doc(ctx.firestore(), "reviewsPrivate", "k2"), { userId: "cust_1" }));
});

await check("R12 admin browser cannot add costPrice / moderatedBy to a public product, but may remove them and still edit other fields", async () => {
  const f = admin.firestore();
  await assertFails(updateDoc(doc(f, "products", "p1"), { costPrice: 10 }));
  await assertFails(updateDoc(doc(f, "products", "p1"), { moderatedBy: "owner_uid" }));
  await assertSucceeds(updateDoc(doc(f, "products", "p1"), { featured: true }));
  await env.withSecurityRulesDisabled(async (c) => { await updateDoc(doc(c.firestore(), "products", "p1"), { costPrice: 5 }); });
  await assertSucceeds(updateDoc(doc(f, "products", "p1"), { costPrice: deleteField() }));
});

await check("R13 productPrivate written without a vendorId is readable by admin only", async () => {
  await env.withSecurityRulesDisabled(async (c) => { await setDoc(doc(c.firestore(), "productPrivate", "p9"), { costPrice: 1, vendorId: null }); });
  await assertSucceeds(getDoc(doc(admin.firestore(), "productPrivate", "p9")));
  await assertFails(getDoc(doc(seller.firestore(), "productPrivate", "p9")));
});

// ---------- UPI VPA on the public settings document ----------
{
  const { isValidUpiVpa, activeUpiVpa } = await import("../../../lib/upiVpa.ts");
  const ok = ["yomico@okhdfc", "shop.name-1@ybl", "ab@upi"].every(isValidUpiVpa);
  const bad = ["", "yomico", "@okhdfc", "yomico@", "yo mico@okhdfc", "yomico@ok@hdfc", "-yomico@okhdfc", "yomico@1bank", 42, null].every((v) => !isValidUpiVpa(v));
  const reader = [
    activeUpiVpa({ upiEnabled: true, upiVpa: "yomico@okhdfc" }),
    activeUpiVpa({ upiEnabled: false, upiVpa: "yomico@okhdfc" }),
    activeUpiVpa({ upiVpa: "yomico@okhdfc" }),
    activeUpiVpa({ upiEnabled: true, upiVpa: "not a vpa" }),
  ];
  await check("U1 VPA validation, and readers surface a VPA ONLY when UPI is enabled and the VPA is valid", async () => {
    if (!ok || !bad || JSON.stringify(reader) !== JSON.stringify(["yomico@okhdfc", "", "", ""])) throw new Error(`ok=${ok} bad=${bad} reader=${JSON.stringify(reader)}`);
  });

  const seedSettings = (data: Record<string, unknown>) =>
    env.withSecurityRulesDisabled(async (c) => { await setDoc(doc(c.firestore(), "settings", "global"), data); });
  const shipping = { freeShippingThreshold: 499, standardShippingCharge: 49, deliveryCost: 60, upiPayeeName: "YOMICO" };
  const f = admin.firestore();

  await check("U2 UPI enabled with a valid VPA: admin save ALLOWED", async () => {
    await seedSettings({ ...shipping, upiEnabled: false });
    await assertSucceeds(setDoc(doc(f, "settings", "global"), { ...shipping, upiEnabled: true, upiVpa: "yomico@okhdfc" }, { merge: true }));
  });
  await check("U3 UPI enabled with an invalid or missing VPA: REFUSED", async () => {
    await seedSettings({ ...shipping, upiEnabled: false });
    await assertFails(setDoc(doc(f, "settings", "global"), { upiEnabled: true, upiVpa: "not-a-vpa" }, { merge: true }));
    await assertFails(setDoc(doc(f, "settings", "global"), { upiEnabled: true }, { merge: true }));
  });
  await check("U4 UPI disabled with a legacy VPA: a save that keeps the VPA is REFUSED; the admin page's save (VPA removed) is ALLOWED and keeps payee name + shipping", async () => {
    await seedSettings({ ...shipping, upiEnabled: true, upiVpa: "yomico@okhdfc" });
    await assertFails(setDoc(doc(f, "settings", "global"), { upiEnabled: false }, { merge: true }));
    await assertSucceeds(setDoc(doc(f, "settings", "global"), { ...shipping, upiEnabled: false, upiVpa: deleteField() }, { merge: true }));
    const after = (await getDoc(doc(anon.firestore(), "settings", "global"))).data() as Record<string, unknown>;
    if ("upiVpa" in after || after.upiPayeeName !== "YOMICO" || after.freeShippingThreshold !== 499 || after.standardShippingCharge !== 49) {
      throw new Error(JSON.stringify(after));
    }
  });
  await check("U5 disabled UPI cannot be given a VPA", async () => {
    await seedSettings({ ...shipping, upiEnabled: false });
    await assertFails(setDoc(doc(f, "settings", "global"), { upiVpa: "yomico@okhdfc" }, { merge: true }));
  });
}

// ---------- productQuestions: no browser writes for anyone; public read unchanged ----------
{
  const customer = env.authenticatedContext("cust_1", { email: "cust_1@example.com", email_verified: true });
  const seedQ = () => env.withSecurityRulesDisabled(async (c) => {
    await setDoc(doc(c.firestore(), "productQuestions", "qa"), { productId: "p1", productName: "Bottle", customerName: "Ann", question: "Steel?", answer: "Yes", status: "Answered" });
  });
  await check("Q1 an admin browser can no longer update, re-answer, clear or delete a question (server route only)", async () => {
    await seedQ();
    const f = admin.firestore();
    await assertFails(updateDoc(doc(f, "productQuestions", "qa"), { answer: "", status: "Pending" }));
    await assertFails(updateDoc(doc(f, "productQuestions", "qa"), { userId: "cust_1" }));
    await assertFails(setDoc(doc(f, "productQuestions", "qa"), { productId: "p1", question: "rewritten" }));
    await assertFails(deleteDoc(doc(f, "productQuestions", "qa")));
    await assertFails(setDoc(doc(f, "productQuestions", "qnew"), { productId: "p1", question: "?", status: "Pending", answer: "" }));
  });
  await check("Q2 the product's own seller, another seller and the asking customer cannot write a question (answer, status, ids or delete)", async () => {
    await seedQ();
    for (const ctx of [seller, otherSeller, customer]) {
      const f = ctx.firestore();
      await assertFails(updateDoc(doc(f, "productQuestions", "qa"), { answer: "forged", status: "Answered" }));
      await assertFails(updateDoc(doc(f, "productQuestions", "qa"), { vendorId: "seller_2" }));
      await assertFails(deleteDoc(doc(f, "productQuestions", "qa")));
    }
  });
  await check("Q3 customer visibility: anyone (signed out too) still reads the question with the customer's name and the answer", async () => {
    await seedQ();
    for (const ctx of [anon, customer, seller]) {
      const d = (await assertSucceeds(getDoc(doc(ctx.firestore(), "productQuestions", "qa")))).data() as Record<string, unknown>;
      if (d.customerName !== "Ann" || d.question !== "Steel?" || d.answer !== "Yes") throw new Error(JSON.stringify(d));
    }
  });
}

// ---------- Single-allow regression checks: no older permissive rule survives
// (Firestore ORs every matching allow, so a later "if false" would not revoke one) ----------
{
  const customer = env.authenticatedContext("cust_1", { email: "cust_1@example.com", email_verified: true });

  await check("P1 admin browser cannot CHANGE an existing costPrice / moderatedBy on the public product", async () => {
    await env.withSecurityRulesDisabled(async (c) => {
      await setDoc(doc(c.firestore(), "products", "p_priv"), { title: "Lamp", vendorId: "seller_1", sellingPrice: 100, stock: 5, approved: true, active: true, costPrice: 40, moderatedBy: "owner_uid" });
    });
    const f = admin.firestore();
    await assertFails(updateDoc(doc(f, "products", "p_priv"), { costPrice: 41 }));
    await assertFails(updateDoc(doc(f, "products", "p_priv"), { moderatedBy: "someone_else" }));
    await assertFails(setDoc(doc(f, "products", "p_priv"), { title: "Lamp", vendorId: "seller_1", sellingPrice: 100, stock: 5, costPrice: 1, moderatedBy: "x" }));
  });

  await check("P2 a legitimate seller listing update on their own product still succeeds; another seller's does not", async () => {
    await env.withSecurityRulesDisabled(async (c) => {
      await setDoc(doc(c.firestore(), "products", "p_own"), { title: "Mug", vendorId: "seller_1", sellingPrice: 199, stock: 10, approved: false, active: true, approvalStatus: "pending" });
    });
    await assertSucceeds(updateDoc(doc(seller.firestore(), "products", "p_own"), { title: "Mug v2", warranty: "1 year", updatedAt: 1 }));
    await assertFails(updateDoc(doc(otherSeller.firestore(), "products", "p_own"), { title: "Hijacked" }));
  });

  await check("P3 productQuestions: customer, seller and admin browsers cannot create, update or delete", async () => {
    await env.withSecurityRulesDisabled(async (c) => {
      await setDoc(doc(c.firestore(), "productQuestions", "q_reg"), { productId: "p1", customerName: "Ann", question: "Size?", answer: "", status: "Pending" });
    });
    for (const ctx of [customer, seller, admin]) {
      const f = ctx.firestore();
      await assertFails(setDoc(doc(f, "productQuestions", "q_new_reg"), { productId: "p1", customerName: "Ann", question: "?", answer: "", status: "Pending" }));
      await assertFails(updateDoc(doc(f, "productQuestions", "q_reg"), { answer: "Large", status: "Answered" }));
      await assertFails(deleteDoc(doc(f, "productQuestions", "q_reg")));
    }
    await assertSucceeds(getDoc(doc(anon.firestore(), "productQuestions", "q_reg")));
  });

  await check("P4 reviews: customer, seller and admin browsers cannot create, update or delete; anyone can still read", async () => {
    await env.withSecurityRulesDisabled(async (c) => {
      await setDoc(doc(c.firestore(), "reviews", "r_reg"), { productId: "p1", rating: 4, review: "good", customerName: "Ann", photos: [] });
    });
    for (const ctx of [customer, seller, admin]) {
      const f = ctx.firestore();
      await assertFails(setDoc(doc(f, "reviews", "r_new_reg"), { productId: "p1", orderId: "o1", userId: "cust_1", rating: 5, review: "ok", photos: [], customerName: "C" }));
      await assertFails(updateDoc(doc(f, "reviews", "r_reg"), { rating: 1 }));
      await assertFails(deleteDoc(doc(f, "reviews", "r_reg")));
    }
    for (const ctx of [anon, customer]) await assertSucceeds(getDoc(doc(ctx.firestore(), "reviews", "r_reg")));
  });

  await check("P5 settings: admin cannot write commission fields or updatedBy (set, merge or update); permitted fields still save", async () => {
    const f = admin.firestore();
    await assertFails(updateDoc(doc(f, "settings", "global"), { commissionRate: 0.3 }));
    await assertFails(updateDoc(doc(f, "settings", "global"), { commissionEnabled: false }));
    await assertFails(updateDoc(doc(f, "settings", "global"), { updatedBy: "owner_uid" }));
    await assertFails(setDoc(doc(f, "settings", "global"), { freeShippingThreshold: 599, commissionRate: 0.3 }));
    await assertSucceeds(updateDoc(doc(f, "settings", "global"), { freeShippingThreshold: 799, standardShippingCharge: 59, updatedAt: 2 }));
    for (const ctx of [seller, customer]) await assertFails(updateDoc(doc(ctx.firestore(), "settings", "global"), { freeShippingThreshold: 1 }));
  });
}

// ---------- vendor suppression metadata: admin-only private record, never on the public profile ----------
{
  const customer = env.authenticatedContext("cust_1", { email: "cust_1@example.com", email_verified: true });
  const SUPP = { statusBeforeSuppression: "Approved", suppressedReason: "orphan public profile — no seller record", suppressedBy: "operator:secret-op" };
  await env.withSecurityRulesDisabled(async (c) => {
    await setDoc(doc(c.firestore(), "vendors_public", "seller_s"), { uid: "seller_s", businessName: "Hidden", status: "Blocked" });
    await setDoc(doc(c.firestore(), "vendorPublicSuppressions", "seller_s"), SUPP);
  });

  await check("S1 vendorPublicSuppressions: admin reads; the profile's own seller, another seller, a customer and anonymous cannot", async () => {
    await assertSucceeds(getDoc(doc(admin.firestore(), "vendorPublicSuppressions", "seller_s")));
    const own = env.authenticatedContext("seller_s", { email: "seller_s@example.com", email_verified: true });
    for (const ctx of [own, seller, customer, anon]) await assertFails(getDoc(doc(ctx.firestore(), "vendorPublicSuppressions", "seller_s")));
  });

  await check("S2 nobody — admin included — creates, changes or deletes a vendorPublicSuppressions record from a browser", async () => {
    for (const ctx of [admin, seller, customer, anon]) {
      const f = ctx.firestore();
      await assertFails(setDoc(doc(f, "vendorPublicSuppressions", "seller_new"), SUPP));
      await assertFails(updateDoc(doc(f, "vendorPublicSuppressions", "seller_s"), { suppressedReason: "edited" }));
      await assertFails(deleteDoc(doc(f, "vendorPublicSuppressions", "seller_s")));
    }
  });

  await check("S3 an admin browser cannot add any suppression field to a public vendors_public profile (status change itself still allowed)", async () => {
    const f = admin.firestore();
    for (const [k, v] of Object.entries({ ...SUPP, suppressedAt: 1 })) {
      await assertFails(updateDoc(doc(f, "vendors_public", "seller_s"), { [k]: v }));
    }
    await assertFails(setDoc(doc(f, "vendors_public", "seller_t"), { uid: "seller_t", businessName: "T", status: "Blocked", ...SUPP }));
    await assertSucceeds(updateDoc(doc(f, "vendors_public", "seller_s"), { status: "Approved" }));
  });
}

await env.cleanup();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
