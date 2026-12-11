/*
 * Plain-Node unit test (no emulator) — Set Products P2a:
 * lib/products/setContents.ts setSnapshotForOrderLine / setSnapshotKey.
 *
 * Proves: a single product yields NO fields (also with a stray setContents,
 * or a missing / unexpected listingType); a valid set yields exactly
 * { listingType: "set", setContents: <cleaned copy> } sharing no object with
 * the product; a set whose stored contents are missing or invalid fails
 * closed; the comparison key ignores map key order and tells single from set.
 *
 * Run:  npm test -- set-order-snapshots-helper
 */
const { setSnapshotForOrderLine, setSnapshotKey } = await import("../../../lib/products/setContents.ts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}
const cp = (...c: number[]) => String.fromCodePoint(...c);
const keys = (o: object) => Object.keys(o).sort().join(",");

// 1. Single products: no fields, whatever else they carry.
const singles: Record<string, unknown> = {
  noListingType: { title: "Lamp" },
  explicitSingle: { title: "Lamp", listingType: "single" },
  strayContents: { title: "Lamp", setContents: [{ name: "Kurti", qty: 2 }] },
  unexpectedType: { title: "Lamp", listingType: "bundle", setContents: [{ name: "Kurti", qty: 2 }] },
  upperCaseSet: { title: "Lamp", listingType: "SET", setContents: [{ name: "Kurti", qty: 2 }] },
  nullProduct: null,
  undefinedProduct: undefined,
};
const singleResults = Object.entries(singles).map(([k, p]) => {
  const r = setSnapshotForOrderLine(p);
  return [k, r.ok === true && r.ok && keys(r.fields) === ""] as const;
});
check("1 single products (absent / \"single\" / unexpected listingType, stray setContents, null) yield NO snapshot fields",
  singleResults.every(([, ok]) => ok), JSON.stringify(singleResults));

// 2. Valid set: exact fields, cleaned copy, no shared objects.
const stored = [
  { qty: 1, name: "Kurti", description: "Cotton" },
  { name: "Pant", qty: 1 },
  { name: "Dupatta", qty: 1 },
];
const product = { title: "Kurti Set", listingType: "set", setContents: stored, price: 1299 };
const r2 = setSnapshotForOrderLine(product);
const f2 = r2.ok ? (r2.fields as any) : null;
check("2 a valid set yields exactly { listingType: \"set\", setContents } with the cleaned contents",
  r2.ok && keys(f2) === "listingType,setContents" && f2.listingType === "set" &&
  JSON.stringify(f2.setContents) === JSON.stringify([
    { name: "Kurti", qty: 1, description: "Cotton" }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 },
  ]), JSON.stringify(f2));
check("3 the snapshot shares no object with the product (mutating the product afterwards does not change it)",
  !!f2 && f2.setContents !== stored && f2.setContents.every((c: unknown, i: number) => c !== stored[i]) &&
  (() => { stored[0].name = "CHANGED"; return f2.setContents[0].name === "Kurti"; })());

// 3. Invalid / missing stored contents on a set: fail closed.
const badSets: Record<string, unknown> = {
  missing: { listingType: "set" },
  nullContents: { listingType: "set", setContents: null },
  notArray: { listingType: "set", setContents: { name: "Kurti", qty: 2 } },
  empty: { listingType: "set", setContents: [] },
  onePiece: { listingType: "set", setContents: [{ name: "Kurti", qty: 1 }] },
  qtyZero: { listingType: "set", setContents: [{ name: "Kurti", qty: 0 }, { name: "Pant", qty: 2 }] },
  qtyString: { listingType: "set", setContents: [{ name: "Kurti", qty: "2" }] },
  extraKey: { listingType: "set", setContents: [{ name: "Kurti", qty: 2, price: 10 }] },
  invisible: { listingType: "set", setContents: [{ name: `Kur${cp(0x200b)}ti`, qty: 2 }] },
  tooMany: { listingType: "set", setContents: Array.from({ length: 11 }, (_, i) => ({ name: `I${i}`, qty: 1 })) },
  entryNull: { listingType: "set", setContents: [null, { name: "Pant", qty: 2 }] },
};
const badPassed = Object.entries(badSets).filter(([, p]) => setSnapshotForOrderLine(p).ok).map(([k]) => k);
check("4 a set whose stored contents are missing or invalid fails closed (ok: false)", badPassed.length === 0, JSON.stringify(badPassed));

// 4. Comparison key.
const reordered = { listingType: "set", setContents: [{ description: "Cotton", qty: 1, name: "Kurti" }, { qty: 1, name: "Pant" }, { qty: 1, name: "Dupatta" }] };
check("5 setSnapshotKey: equal for the same contents in another key order; \"\" for single lines; different when contents differ",
  !!f2 && setSnapshotKey(f2).length > 0 &&
  setSnapshotKey({ listingType: "set", setContents: [{ name: "Kurti", qty: 1, description: "Cotton" }, { name: "Pant", qty: 1 }, { name: "Dupatta", qty: 1 }] }) === setSnapshotKey(reordered) &&
  setSnapshotKey({ name: "Lamp", qty: 1 }) === "" && setSnapshotKey({ setContents: [{ name: "x", qty: 2 }] }) === "" &&
  setSnapshotKey(null) === "" &&
  setSnapshotKey(reordered) !== setSnapshotKey({ listingType: "set", setContents: [{ name: "Kurti", qty: 2 }] }));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
