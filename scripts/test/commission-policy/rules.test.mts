/*
 * LOCAL-ONLY Firestore RULES test (emulator) — commission policy fields.
 *   - orders.commissionTerms / commissionStatus / commissionSettledAt: no
 *     client (admin browser included) may write them;
 *   - sellerOrders.commissionSettlement / commissionReversedTotal /
 *     commissionReversedAt: neither the seller nor an admin browser may write them;
 *   - commissionLedger: server-only writes; the owning seller and admins read,
 *     other sellers and customers cannot.
 *
 * Run:  npm test -- commission-policy-rules
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { deleteField, doc, getDoc, setDoc, updateDoc } from "firebase/firestore";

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
const A = "sellerA";
const B = "sellerB";
const ADMIN_EMAIL = "adminyogimart@gmail.com";
const as = (uid: string, email = `${uid}@example.com`) => env.authenticatedContext(uid, { email, email_verified: true }).firestore();
const admin = () => as("admin1", ADMIN_EMAIL);
const TERMS = { rate: 0, basis: "introductory", policyVersion: "commission-v2", introductoryEndsAt: "2027-03-31T18:30:00.000Z" };

await env.withSecurityRulesDisabled(async (ctx) => {
  const f = ctx.firestore();
  await setDoc(doc(f, "orders", "o1"), {
    userId: "buyer1", vendorIds: [A], status: "Delivered", paymentMethod: "COD", paymentStatus: "Paid", finalTotal: 999, total: 999,
    items: [{ id: "p1", vendorId: A, price: 999, qty: 1 }], commissionTerms: TERMS, commissionStatus: "pending", adminNote: "",
  });
  await setDoc(doc(f, "sellerOrders", "o1_sellerA"), { orderId: "o1", vendorId: A, vendorSubtotal: 999, vendorCommission: 0, vendorEarning: 999, trackingNumber: "" });
  await setDoc(doc(f, "commissionLedger", "o1_sellerA"), { orderId: "o1", vendorId: A, rate: 0, amount: 0 });
  await setDoc(doc(f, "commissionReconciliation", "o1_ret_x"), { orderId: "o1", refundKey: "ret_x", status: "pending", candidateVendorIds: [A, B], refundAmount: 500 });
  await setDoc(doc(f, "sellerOrders", "o1_sellerA"), { commissionReconciliationPending: 1, commissionReconciliationPendingAmount: 500,
    commissionCompensatedTotal: 0, payoutHolds: { k1: { reason: "dispute", releasedAt: null } }, payoutDeliveryConfirmations: {} }, { merge: true });
  await setDoc(doc(f, "refundReversals", "o1_ret_x_rr1"), { orderId: "o1", refundKey: "ret_x", restoredBy: { [A]: 100 } });
  await setDoc(doc(f, "sellerPayoutRecoveries", A), { vendorId: A, recoveryOutstanding: 100, status: "open" });
});

await check("R1 an admin browser cannot re-stamp an order's commission rate (commissionTerms -> 5%)", () =>
  assertFails(updateDoc(doc(admin(), "orders", "o1"), { commissionTerms: { ...TERMS, rate: 0.05, basis: "standard" } })));
await check("R2 an admin browser cannot mark an order's commission settled, or remove its stamp", async () => {
  await assertFails(updateDoc(doc(admin(), "orders", "o1"), { commissionStatus: "settled" }));
  await assertFails(updateDoc(doc(admin(), "orders", "o1"), { commissionTerms: deleteField() }));
  await assertFails(updateDoc(doc(admin(), "orders", "o1"), { commissionSettledAt: new Date() }));
});
await check("R3 the seller cannot write commissionSettlement on their own sellerOrders record", () =>
  assertFails(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { commissionSettlement: { amount: 0, rate: 0 } })));
await check("R4 an admin browser cannot write commissionSettlement either", () =>
  assertFails(updateDoc(doc(admin(), "sellerOrders", "o1_sellerA"), { commissionSettlement: { amount: 999, rate: 0.05 } })));
await check("R5 the seller can still save their own shipping detail (existing behaviour)", () =>
  assertSucceeds(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { trackingNumber: "TRK1" })));
await check("R6 commissionLedger: the owning seller and an admin can read their entry", async () => {
  await assertSucceeds(getDoc(doc(as(A), "commissionLedger", "o1_sellerA")));
  await assertSucceeds(getDoc(doc(admin(), "commissionLedger", "o1_sellerA")));
});
await check("R7 commissionLedger: another seller and a customer cannot read it", async () => {
  await assertFails(getDoc(doc(as(B), "commissionLedger", "o1_sellerA")));
  await assertFails(getDoc(doc(as("buyer1"), "commissionLedger", "o1_sellerA")));
});
await check("R8 commissionLedger: nobody writes from a client (seller, admin) — create, update", async () => {
  await assertFails(setDoc(doc(as(A), "commissionLedger", "o2_sellerA"), { orderId: "o2", vendorId: A, rate: 0, amount: 0 }));
  await assertFails(updateDoc(doc(as(A), "commissionLedger", "o1_sellerA"), { amount: 0 }));
  await assertFails(updateDoc(doc(admin(), "commissionLedger", "o1_sellerA"), { amount: 50 }));
  await assertFails(setDoc(doc(admin(), "commissionLedger", "o3_sellerA"), { orderId: "o3", vendorId: A, rate: 0.05, amount: 50 }));
});
await check("R9 an admin browser can still make an unrelated, allowed order edit (existing behaviour)", () =>
  assertSucceeds(updateDoc(doc(admin(), "orders", "o1"), { adminNote: "checked" })));

await check("R10 reversal mirrors: neither the seller nor an admin browser can set or clear commissionReversedTotal / commissionReversedAt (a forged reversal would raise the seller's payable)", async () => {
  await assertFails(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { commissionReversedTotal: 999 }));
  await assertFails(updateDoc(doc(admin(), "sellerOrders", "o1_sellerA"), { commissionReversedTotal: 50 }));
  await assertFails(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { commissionReversedAt: new Date() }));
  await assertFails(setDoc(doc(admin(), "commissionLedger", "o1_sellerA_rev_ir_x"), { orderId: "o1", vendorId: A, kind: "reversal", amount: 50 }));
});

await check("R11 commissionReconciliation cases: only an admin reads them — not a candidate seller, another seller or the customer; nobody writes from a client (a seller cannot resolve or dismiss their own case)", async () => {
  await assertSucceeds(getDoc(doc(admin(), "commissionReconciliation", "o1_ret_x")));
  await assertFails(getDoc(doc(as(A), "commissionReconciliation", "o1_ret_x")));
  await assertFails(getDoc(doc(as(B), "commissionReconciliation", "o1_ret_x")));
  await assertFails(getDoc(doc(as("buyer1"), "commissionReconciliation", "o1_ret_x")));
  await assertFails(updateDoc(doc(as(A), "commissionReconciliation", "o1_ret_x"), { status: "dismissed" }));
  await assertFails(updateDoc(doc(admin(), "commissionReconciliation", "o1_ret_x"), { status: "resolved" }));
  await assertFails(setDoc(doc(admin(), "commissionReconciliation", "o2_ret_y"), { orderId: "o2", status: "pending" }));
});
await check("R12 the pending-reconciliation flag on sellerOrders is server-only: neither the seller nor an admin browser can clear or set it", async () => {
  await assertFails(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { commissionReconciliationPending: 0 }));
  await assertFails(updateDoc(doc(admin(), "sellerOrders", "o1_sellerA"), { commissionReconciliationPending: 0 }));
  await assertFails(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { commissionReconciliationPending: deleteField() }));
});
await check("R13a server-only payout / reconciliation fields on sellerOrders: as(A), 'sellerOrders', 'o1_sellerA'), { 'payoutHolds.k1.releasedAt': new Date() }));", () =>
  assertFails(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { "payoutHolds.k1.releasedAt": new Date() })));
await check("R13b server-only payout / reconciliation fields on sellerOrders: as(A), 'sellerOrders', 'o1_sellerA'), { payoutHolds: deleteField() }));", () =>
  assertFails(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { payoutHolds: deleteField() })));
await check("R13c server-only payout / reconciliation fields on sellerOrders: admin(), 'sellerOrders', 'o1_sellerA'), { payoutHolds: {} }));", () =>
  assertFails(updateDoc(doc(admin(), "sellerOrders", "o1_sellerA"), { payoutHolds: {} })));
await check("R13d server-only payout / reconciliation fields on sellerOrders: as(A), 'sellerOrders', 'o1_sellerA'), { payoutDeliveryConfirmations: { k1: { deliveredAt: new Date() } } }));", () =>
  assertFails(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { payoutDeliveryConfirmations: { k1: { deliveredAt: new Date() } } })));
await check("R13e server-only payout / reconciliation fields on sellerOrders: admin(), 'sellerOrders', 'o1_sellerA'), { payoutDeliveryConfirmations: { k1: { deliveredAt: new Date() } } }))", () =>
  assertFails(updateDoc(doc(admin(), "sellerOrders", "o1_sellerA"), { payoutDeliveryConfirmations: { k1: { deliveredAt: new Date() } } })));
await check("R13f server-only payout / reconciliation fields on sellerOrders: as(A), 'sellerOrders', 'o1_sellerA'), { commissionReconciliationPendingAmount: 0 }));", () =>
  assertFails(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { commissionReconciliationPendingAmount: 0 })));
await check("R13g server-only payout / reconciliation fields on sellerOrders: as(A), 'sellerOrders', 'o1_sellerA'), { commissionCompensatedTotal: 999 }));", () =>
  assertFails(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { commissionCompensatedTotal: 999 })));
await check("R13h server-only payout / reconciliation fields on sellerOrders: admin(), 'sellerOrders', 'o1_sellerA'), { commissionCompensatedTotal: 50 }));", () =>
  assertFails(updateDoc(doc(admin(), "sellerOrders", "o1_sellerA"), { commissionCompensatedTotal: 50 })));
await check("R14 refundReversals and sellerPayoutRecoveries are ADMIN-READ-ONLY internal records: not the seller concerned, another seller or a customer; nobody writes from a client", async () => {
  await assertSucceeds(getDoc(doc(admin(), "refundReversals", "o1_ret_x_rr1")));
  await assertSucceeds(getDoc(doc(admin(), "sellerPayoutRecoveries", A)));
  for (const who of [as(A), as(B), as("buyer1")]) {
    await assertFails(getDoc(doc(who, "refundReversals", "o1_ret_x_rr1")));
    await assertFails(getDoc(doc(who, "sellerPayoutRecoveries", A)));
  }
  await assertFails(setDoc(doc(admin(), "refundReversals", "o1_ret_x_rr2"), { orderId: "o1" }));
  await assertFails(updateDoc(doc(admin(), "sellerPayoutRecoveries", A), { recoveryOutstanding: 0 }));
  await assertFails(updateDoc(doc(as(A), "sellerPayoutRecoveries", A), { recoveryOutstanding: 0, status: "recovered" }));
});
await check("R16 refundRestoredValue (seller value restored by a provider reversal) is server-only: neither the seller nor an admin browser can set it", async () => {
  await assertFails(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { refundRestoredValue: 999 }));
  await assertFails(updateDoc(doc(admin(), "sellerOrders", "o1_sellerA"), { refundRestoredValue: 999 }));
});
await check("R17 ONE secure ticket system: no client can create a ticket directly (forged order link, forged hold outcome or a plain ticket); the customer can still read their own server-created ticket", async () => {
  const base = { userEmail: "buyer1@example.com", userId: "buyer1", subject: "Help", message: "Where is my order?", status: "Open" };
  await assertFails(setDoc(doc(as("buyer1"), "tickets", "t_fake1"), { ...base, orderRef: { orderId: "o1", lineIndex: 0, vendorId: A } }));
  await assertFails(setDoc(doc(as("buyer1"), "tickets", "t_fake2"), { ...base, payoutHold: { status: "placed" } }));
  await assertFails(setDoc(doc(as("buyer1"), "tickets", "t_plain"), base));
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "tickets", "t_server"), base));
  await assertSucceeds(getDoc(doc(as("buyer1"), "tickets", "t_server")));
  await assertFails(getDoc(doc(as("buyer2"), "tickets", "t_server")));
});
await check("R18 seller logistics charges: only the seller concerned (and admins) can read an entry; nobody can create, edit or delete one; logisticsChargesTotal is server-only", async () => {
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "sellerLogisticsCharges", "rto_o1_sellerA"), { kind: "charge", leg: "rto", orderId: "o1", vendorId: A, amount: 80 }));
  await assertSucceeds(getDoc(doc(as(A), "sellerLogisticsCharges", "rto_o1_sellerA")));
  await assertSucceeds(getDoc(doc(admin(), "sellerLogisticsCharges", "rto_o1_sellerA")));
  await assertFails(getDoc(doc(as("sellerB"), "sellerLogisticsCharges", "rto_o1_sellerA")));
  for (const who of [as(A), admin()]) {
    await assertFails(setDoc(doc(who, "sellerLogisticsCharges", "rto_o2_sellerA"), { kind: "charge", vendorId: A, amount: 1 }));
    await assertFails(updateDoc(doc(who, "sellerLogisticsCharges", "rto_o1_sellerA"), { amount: 0 }));
    await assertFails(updateDoc(doc(who, "sellerOrders", "o1_sellerA"), { logisticsChargesTotal: 0 }));
  }
});
await check("R19 seller charges (fixed ₹49 courier policy, GST TCS) are server-only: no admin browser can add / alter / remove an order's sellerChargesPolicy stamp; neither the seller nor an admin can write TCS or the RTO forward marker on a seller record", async () => {
  const stamp = { version: "seller-charges-v1", courierChargePerShipment: 49, tcsRate: 0.005 };
  await assertFails(updateDoc(doc(admin(), "orders", "o1"), { sellerChargesPolicy: stamp }));
  await assertFails(updateDoc(doc(admin(), "orders", "o1"), { sellerChargesPolicy: { ...stamp, courierChargePerShipment: 0 } }));
  for (const who of [as(A), admin()]) {
    await assertFails(updateDoc(doc(who, "sellerOrders", "o1_sellerA"), { tcsSettlement: { amount: 0 } }));
    await assertFails(updateDoc(doc(who, "sellerOrders", "o1_sellerA"), { tcsReversedTotal: 999 }));
    await assertFails(updateDoc(doc(who, "sellerOrders", "o1_sellerA"), { tcsCompensatedTotal: 0 }));
    await assertFails(updateDoc(doc(who, "sellerOrders", "o1_sellerA"), { rtoForwardCharged: true }));
    await assertFails(updateDoc(doc(who, "sellerOrders", "o1_sellerA"), { sellerDeliveryCharge: 0 }));
  }
});
await check("R20 PR #24: the order's immutable tax snapshot (seller GST evidence, TCS classification) and its server-validated delivery address are server-only — no admin browser can alter, add or remove them; the customer and the seller cannot write them; an unrelated admin note still saves", async () => {
  const TAX = { capturedAt: new Date(0), items: [], sellers: { [A]: { gstin: "24AAPFU0939F1ZV", tcs: { status: "classified", supplyType: "intra-state" } } },
    delivery: { status: "validated", stateCode: "24" } };
  const ADDR = { source: "saved-address", addressId: "addr1", state: "Gujarat", stateCode: "24" };
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "orders", "o20"), {
    userId: "buyer1", vendorIds: [A], status: "Confirmed", paymentMethod: "COD", paymentStatus: "Pending", finalTotal: 999, total: 999,
    items: [{ id: "p1", vendorId: A, price: 999, qty: 1 }], commissionTerms: TERMS, commissionStatus: "pending", adminNote: "",
    taxSnapshot: TAX, deliveryAddress: ADDR,
  }));
  await assertFails(updateDoc(doc(admin(), "orders", "o20"), { "taxSnapshot.sellers": { [A]: { gstin: "27AAPFU0939F1ZV", tcs: { status: "classified", supplyType: "inter-state" } } } }));
  await assertFails(updateDoc(doc(admin(), "orders", "o20"), { taxSnapshot: deleteField() }));
  await assertFails(updateDoc(doc(admin(), "orders", "o20"), { "deliveryAddress.stateCode": "27" }));
  await assertFails(updateDoc(doc(admin(), "orders", "o20"), { deliveryAddress: deleteField() }));
  await assertFails(updateDoc(doc(admin(), "orders", "o1"), { deliveryAddress: ADDR })); // adding one to an order that has none
  await assertFails(updateDoc(doc(admin(), "orders", "o1"), { taxSnapshot: TAX }));
  for (const who of [as("buyer1"), as(A)]) {
    await assertFails(updateDoc(doc(who, "orders", "o20"), { "deliveryAddress.stateCode": "27" }));
    await assertFails(updateDoc(doc(who, "orders", "o20"), { "taxSnapshot.delivery.stateCode": "27" }));
  }
  await assertSucceeds(updateDoc(doc(admin(), "orders", "o20"), { adminNote: "tax checked" }));
});
await check("R21 PR #24: the GST TCS register is SERVER-ONLY — no seller, customer or admin browser can read, create, edit or delete an entry", async () => {
  await env.withSecurityRulesDisabled((ctx) => setDoc(doc(ctx.firestore(), "tcsRegister", "o1__sellerA__collection"), {
    kind: "collection", orderId: "o1", vendorId: A, period: "2026-12", amount: 10, components: { cgst: 5, sgst: 5 } }));
  for (const who of [as(A), as("buyer1"), admin()]) {
    await assertFails(getDoc(doc(who, "tcsRegister", "o1__sellerA__collection")));
    await assertFails(updateDoc(doc(who, "tcsRegister", "o1__sellerA__collection"), { amount: 0 }));
    await assertFails(setDoc(doc(who, "tcsRegister", "o1__sellerA__x"), { kind: "return", orderId: "o1", vendorId: A, amount: 10 }));
  }
});
await check("R15 the seller can still save their own shipping detail after the new protections (existing behaviour)", () =>
  assertSucceeds(updateDoc(doc(as(A), "sellerOrders", "o1_sellerA"), { trackingNumber: "TRK2" })));

await env.cleanup();
console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
