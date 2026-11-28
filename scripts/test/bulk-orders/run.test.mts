/*
 * Plain-Node test (no emulator) — Bulk Order Processing rules
 * (lib/sellerOrders/bulkAccept.ts).
 *
 * Proves: only items still at Confirmed are accepted; an order is offered for
 * bulk accept only when it has such items and is not cancelled; request ids
 * are validated (count, duplicates, shape); and each order's outcome is
 * classified exactly (accepted / partial / failed / already).
 *
 * Run: npx tsx scripts/test/bulk-orders/run.test.mts
 */
import {
  BULK_ACCEPT_MAX, acceptableItemKeys, bulkAcceptEligibility, orderOutcome, summarizeBulkAccept, validateBulkOrderIds,
} from "../../../lib/sellerOrders/bulkAccept.ts";

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}

const rec = (statuses: Record<string, string>) => ({ itemFulfilment: Object.fromEntries(Object.entries(statuses).map(([k, s]) => [k, { status: s }])) });

check("K1 only items at Confirmed are acceptable (Packed, Shipped, Delivered are not)",
  acceptableItemKeys(rec({ i0_a: "Confirmed", i1_b: "Packed", i2_c: "Confirmed", i3_d: "Shipped", i4_e: "Delivered" })).join() === "i0_a,i2_c");
check("K2 a missing / malformed map has nothing to accept", acceptableItemKeys(null).length === 0 && acceptableItemKeys({ itemFulfilment: [] }).length === 0 && acceptableItemKeys({}).length === 0);

check("E1 an order with Confirmed items is eligible, with its item count", (() => { const e = bulkAcceptEligibility(rec({ a: "Confirmed", b: "Confirmed" }), "Confirmed"); return e.ok && e.items === 2; })());
check("E2 a cancelled order is not eligible (its items keep their stage on the seller record)",
  (() => { const e = bulkAcceptEligibility(rec({ a: "Confirmed" }), "Cancelled"); return !e.ok && e.reason === "Cancelled"; })());
check("E3 an order with nothing left at Confirmed is 'Already accepted'", (() => { const e = bulkAcceptEligibility(rec({ a: "Packed", b: "Shipped" }), "Packed"); return !e.ok && e.reason === "Already accepted"; })());
check("E4 a partly accepted order is still eligible for its remaining items", (() => { const e = bulkAcceptEligibility(rec({ a: "Packed", b: "Confirmed" }), "Confirmed"); return e.ok && e.items === 1; })());

const ids = (v: unknown) => validateBulkOrderIds(v);
check("V1 valid ids pass (trimmed)", (() => { const r = ids([" o1 ", "o2"]); return r.ok && r.orderIds.join() === "o1,o2"; })());
check(`V2 empty, non-list and more than ${BULK_ACCEPT_MAX} are refused`, !ids([]).ok && !ids("o1").ok && !ids(Array.from({ length: BULK_ACCEPT_MAX + 1 }, (_, i) => `o${i}`)).ok && ids(Array.from({ length: BULK_ACCEPT_MAX }, (_, i) => `o${i}`)).ok);
check("V3 the same order twice is refused (no double processing from one request)", !ids(["o1", "o1"]).ok && !ids(["o1", " o1"]).ok);
check("V4 malformed ids refused (path, blank, non-string, too long)", [["a/b"], [""], [42], ["x".repeat(201)], [null]].every((v) => !ids(v).ok));

check("O1 outcomes: all accepted / partial / failed / already",
  orderOutcome(2, []) === "accepted" && orderOutcome(1, ["x"]) === "partial" && orderOutcome(0, ["x"]) === "failed" && orderOutcome(0, []) === "already");
check("O2 summary counts each status",
  JSON.stringify(summarizeBulkAccept([{ orderId: "a", status: "accepted", accepted: 1, errors: [] }, { orderId: "b", status: "already", accepted: 0, errors: [] }, { orderId: "c", status: "failed", accepted: 0, errors: ["x"] }])) ===
    JSON.stringify({ accepted: 1, partial: 0, already: 1, failed: 1 }));

console.log(`\n${pass}/${pass + fail} bulk-orders checks passed`);
process.exit(fail === 0 ? 0 : 1);
