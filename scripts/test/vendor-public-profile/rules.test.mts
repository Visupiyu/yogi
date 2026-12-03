/*
 * Firestore RULES test — H1 privacy: a seller's public storefront profile
 * (vendors_public/{uid}, world-readable) holds ONLY public storefront fields.
 *
 * Proves, against firestore.rules on the LOCAL emulator:
 *   - a signed-out visitor can read a public profile, and one written the way
 *     app/vendor-register and app/admin/vendors now write it holds no
 *     personal contact field;
 *   - customers and other sellers still cannot read a private vendors record;
 *   - a seller cannot create a public profile carrying email, businessPhone,
 *     fullName, sales counters or any unrecognised field, cannot add them to
 *     an existing profile, and cannot touch another seller's profile;
 *   - an admin browser cannot add personal / unknown fields either, but can
 *     still change status on a profile stored BEFORE H1 (personal fields still
 *     present) and can remove those legacy fields;
 *   - positive controls: the real registration payload, a logo change and the
 *     admin backfill payload still succeed; approved storefront fields stay
 *     publicly readable.
 * Plus static checks: the rules allow-list equals PUBLIC_PROFILE_FIELDS, the
 * business-change mirror copies no personal field, and the /store directory
 * no longer renders the owner's name.
 *
 * Synthetic data only. Refuses to run unless FIRESTORE_EMULATOR_HOST is a
 * local emulator; uses the demo-yomico-test project.
 *
 *   npm test -- vendor-public-profile-rules
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { deleteField, doc, getDoc, serverTimestamp, setDoc, updateDoc } from "firebase/firestore";

const hostPort = process.env.FIRESTORE_EMULATOR_HOST;
if (!hostPort || !/^(127\.0\.0\.1|localhost):\d+$/.test(hostPort)) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST is not a local emulator. Run under `firebase emulators:exec`.");
  process.exit(2);
}
const [host, port] = hostPort.split(":");
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const RULES = fs.readFileSync(path.join(REPO, "firestore.rules"), "utf8");

const { PUBLIC_PROFILE_FIELDS, LEGACY_PERSONAL_PROFILE_FIELDS, publicProfileFromVendor } =
  await import("../../../lib/sellerPublicProfile.ts");
const { PUBLIC_MIRROR_FIELDS } = await import("../../../lib/sellerBusiness.ts");

const env = await initializeTestEnvironment({
  projectId: "demo-yomico-test",
  firestore: { rules: RULES, host, port: Number(port) },
});

let pass = 0;
let fail = 0;
async function check(name: string, fn: () => Promise<unknown> | unknown) {
  try {
    const r = await fn();
    if (r === false) throw new Error("assertion was false");
    console.log(`PASS  ${name}`); pass++;
  } catch (e) { console.log(`FAIL  ${name}  — ${(e as Error).message}`); fail++; }
}

const ADMIN_EMAIL = "adminyogimart@gmail.com";
const as = (uid: string, email = `${uid}@example.com`) =>
  env.authenticatedContext(uid, { email, email_verified: true }).firestore();
const adminDb = () => as("adminUid", ADMIN_EMAIL);
const anon = () => env.unauthenticatedContext().firestore();
const PERSONAL = ["fullName", "email", "businessPhone"];
const hasPersonal = (d: Record<string, unknown> | undefined) => !!d && PERSONAL.some((k) => k in d);

// Synthetic private vendors data (what app/vendor-register keeps privately).
const vendorForm = (uid: string) => ({
  uid, fullName: "Synthetic Owner", email: `${uid}@example.com`, businessPhone: "9000000001",
  businessName: `Shop ${uid}`, businessType: "Sole Proprietorship", city: "Testpur", state: "Teststate",
  storeLogo: "", storeBanner: "", accountNumber: "000011112222", panNumber: "AAAAA0000A",
});
// Exactly what app/vendor-register now writes to vendors_public.
const registration = (uid: string) =>
  publicProfileFromVendor(vendorForm(uid), { uid, status: "Pending", rating: 0, createdAt: serverTimestamp() });

await env.clearFirestore();
await env.withSecurityRulesDisabled(async (ctx) => {
  const f = ctx.firestore();
  await setDoc(doc(f, "vendors", "vA"), { ...vendorForm("sellerA"), status: "Approved" });
  await setDoc(doc(f, "vendors", "vB"), { ...vendorForm("sellerB"), status: "Approved" });
  // An Approved profile in the new public-only shape.
  await setDoc(doc(f, "vendors_public", "sellerA"), {
    uid: "sellerA", businessName: "Shop sellerA", status: "Approved", storeLogo: "https://x/logo.png",
    storeBanner: "", city: "Testpur", state: "Teststate", rating: 4.5,
  });
  await setDoc(doc(f, "vendors_public", "sellerB"), {
    uid: "sellerB", businessName: "Shop sellerB", status: "Approved", storeLogo: "", storeBanner: "",
    city: "Testpur", state: "Teststate", rating: 0,
  });
  // A profile stored BEFORE H1: still carries personal contact fields.
  await setDoc(doc(f, "vendors_public", "legacyL"), {
    uid: "legacyL", businessName: "Legacy Shop", status: "Approved", storeLogo: "", storeBanner: "",
    city: "Testpur", state: "Teststate", rating: 0,
    fullName: "Legacy Owner", email: "legacy@example.com", businessPhone: "9000000009",
    businessType: "Sole Proprietorship", totalOrders: 3, totalSales: 3, totalRevenue: 1500,
  });
});

// ---------- 1 / 10: public reads ----------
await check("1  positive control: a seller creates their profile with EXACTLY the registration payload (allowed)", () =>
  assertSucceeds(setDoc(doc(as("newS"), "vendors_public", "newS"), registration("newS"))));
await check("1  a signed-out visitor can read that profile, and it holds NO personal contact field (fullName / email / businessPhone)", async () => {
  const snap = await assertSucceeds(getDoc(doc(anon(), "vendors_public", "newS")));
  const d = snap.data() as Record<string, unknown>;
  return snap.exists() && d.businessName === "Shop newS" && !hasPersonal(d) &&
    Object.keys(d).every((k) => (PUBLIC_PROFILE_FIELDS as readonly string[]).includes(k));
});
await check("10 approved storefront fields stay publicly readable (business name, logo, city, state, rating, status)", async () => {
  const snap = await assertSucceeds(getDoc(doc(anon(), "vendors_public", "sellerA")));
  const d = snap.data() as Record<string, unknown>;
  return d.businessName === "Shop sellerA" && d.storeLogo === "https://x/logo.png" && d.city === "Testpur" &&
    d.state === "Teststate" && d.rating === 4.5 && d.status === "Approved";
});

// ---------- 2 / 3: private vendors records ----------
await check("2  a customer cannot read a seller's private vendors record", () =>
  assertFails(getDoc(doc(as("customerC"), "vendors", "vA"))));
await check("2  a signed-out visitor cannot read a seller's private vendors record", () =>
  assertFails(getDoc(doc(anon(), "vendors", "vA"))));
await check("3  seller A cannot read seller B's private vendors record", () =>
  assertFails(getDoc(doc(as("sellerA"), "vendors", "vB"))));
await check("3  positive control: seller A can read their OWN private vendors record", () =>
  assertSucceeds(getDoc(doc(as("sellerA"), "vendors", "vA"))));

// ---------- 4–7: seller create ----------
for (const [n, field, value] of [
  ["4", "email", "x@example.com"],
  ["5", "businessPhone", "9000000002"],
  ["6", "fullName", "Some Owner"],
  ["7", "businessType", "Sole Proprietorship"],
  ["7", "totalRevenue", 0],
  ["7", "totalSales", 0],
  ["7", "totalOrders", 0],
  ["7", "panNumber", "AAAAA0000A"],
  ["7", "notes", "anything"],
] as const) {
  const uid = `c_${field}`;
  await check(`${n}  a seller CANNOT create a public profile containing ${field}`, () =>
    assertFails(setDoc(doc(as(uid), "vendors_public", uid), { ...registration(uid), [field]: value })));
}

// ---------- 8: seller update ----------
for (const [field, value] of [
  ["email", "x@example.com"], ["businessPhone", "9000000002"], ["fullName", "Some Owner"],
  ["businessType", "LLP"], ["notes", "anything"],
] as const) {
  await check(`8  a seller CANNOT add ${field} to their existing public profile (update or merge)`, async () => {
    await assertFails(updateDoc(doc(as("sellerA"), "vendors_public", "sellerA"), { [field]: value }));
    await assertFails(setDoc(doc(as("sellerA"), "vendors_public", "sellerA"),
      { uid: "sellerA", storeLogo: "https://x/l2.png", [field]: value }, { merge: true }));
  });
}
await check("8  positive control: a seller can still change their own logo / banner (Store Settings merge)", () =>
  assertSucceeds(setDoc(doc(as("sellerA"), "vendors_public", "sellerA"),
    { uid: "sellerA", storeLogo: "https://x/l3.png", storeBanner: "https://x/b3.png" }, { merge: true })));

// ---------- 9: another seller ----------
await check("9  seller A CANNOT update seller B's public profile (even an allowed field)", () =>
  assertFails(updateDoc(doc(as("sellerA"), "vendors_public", "sellerB"), { storeLogo: "https://x/evil.png" })));
await check("9  seller A CANNOT create a public profile under seller B's uid", () =>
  assertFails(setDoc(doc(as("sellerA"), "vendors_public", "sellerZ"), registration("sellerZ"))));
await check("9  a signed-out visitor CANNOT write a public profile", () =>
  assertFails(setDoc(doc(anon(), "vendors_public", "anonX"), registration("anonX"))));

// ---------- admin browser ----------
await check("A1 admin browser CANNOT create a public profile containing email", () =>
  assertFails(setDoc(doc(adminDb(), "vendors_public", "admX"), { ...registration("admX"), email: "x@example.com" })));
await check("A2 admin browser CANNOT add businessPhone / fullName / an unknown field to an existing profile", async () => {
  await assertFails(updateDoc(doc(adminDb(), "vendors_public", "sellerB"), { businessPhone: "9000000003" }));
  await assertFails(updateDoc(doc(adminDb(), "vendors_public", "sellerB"), { fullName: "X" }));
  await assertFails(updateDoc(doc(adminDb(), "vendors_public", "sellerB"), { notes: "x" }));
});
await check("A3 admin browser CANNOT change a legacy profile's stored email", () =>
  assertFails(updateDoc(doc(adminDb(), "vendors_public", "legacyL"), { email: "other@example.com" })));
await check("A4 positive control: admin can still change status (and rating) on a profile stored before H1 that still holds personal fields", () =>
  assertSucceeds(updateDoc(doc(adminDb(), "vendors_public", "legacyL"), { status: "Blocked", rating: 4 })));
await check("A5 positive control: admin can REMOVE the legacy personal fields (cleanup path)", async () => {
  await assertSucceeds(updateDoc(doc(adminDb(), "vendors_public", "legacyL"),
    { fullName: deleteField(), email: deleteField(), businessPhone: deleteField() }));
  const d = (await getDoc(doc(anon(), "vendors_public", "legacyL"))).data() as Record<string, unknown>;
  return !hasPersonal(d) && d.businessName === "Legacy Shop";
});
await check("A6 positive control: the admin backfill payload (app/admin/vendors) is accepted and holds no personal field", async () => {
  const payload = publicProfileFromVendor({ ...vendorForm("sellerB"), rating: 0 }, { uid: "sellerB", status: "Approved", rating: 0, createdAt: null });
  await assertSucceeds(setDoc(doc(adminDb(), "vendors_public", "sellerB"), payload, { merge: true }));
  return !hasPersonal(payload as Record<string, unknown>);
});
await check("A7 positive control: admin creates a fresh public-only profile", () =>
  assertSucceeds(setDoc(doc(adminDb(), "vendors_public", "admY"), registration("admY"))));

// ---------- static: one allow-list, no personal mirror, no rendered owner name ----------
await check("S1 firestore.rules publicVendorProfileFields() is exactly PUBLIC_PROFILE_FIELDS", () => {
  const m = RULES.match(/function publicVendorProfileFields\(\)\s*\{\s*return\s*\[([^\]]*)\]/);
  const inRules = (m?.[1].match(/'([^']+)'/g) || []).map((s) => s.slice(1, -1)).sort();
  return JSON.stringify(inRules) === JSON.stringify([...PUBLIC_PROFILE_FIELDS].sort());
});
await check("S2 no personal field is a public field; the business-change mirror copies only public fields", () =>
  LEGACY_PERSONAL_PROFILE_FIELDS.every((k) => !(PUBLIC_PROFILE_FIELDS as readonly string[]).includes(k)) &&
  PUBLIC_MIRROR_FIELDS.every((k) => (PUBLIC_PROFILE_FIELDS as readonly string[]).includes(k)));
await check("S3 publicProfileFromVendor drops every non-public field (personal, bank, PAN, counters)", () => {
  const out = publicProfileFromVendor({ ...vendorForm("u"), totalRevenue: 9, extra: "x" }, { uid: "u", status: "Pending" });
  return Object.keys(out).every((k) => (PUBLIC_PROFILE_FIELDS as readonly string[]).includes(k)) && !hasPersonal(out as Record<string, unknown>);
});
await check("S4 the public /store directory no longer renders the owner's name, email or phone", () => {
  const src = fs.readFileSync(path.join(REPO, "app/store/page.tsx"), "utf8");
  return !/\.(fullName|email|businessPhone)\b/.test(src);
});

await env.cleanup();
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
