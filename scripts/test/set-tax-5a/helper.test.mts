/*
 * Plain-Node unit test (no emulator, no Firebase, no network) — Combo Stage 5A:
 * seller-declared item / Combo tax kept private, item identity, re-review
 * planning, invoice tax source, order-line shape, wording and the emulator
 * host guard.
 *
 * Run:  npm test -- set-tax-5a-helper
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (p: string) => readFileSync(path.join(root, p), "utf8");

const sc = await import("../../../lib/products/setContents.ts");
const ct = await import("../../../lib/products/comboTax.ts");
const formLib = await import("../../../lib/products/setContentsForm.ts");
const gst = await import("../../../lib/tax/gstRates.ts");
const { isLoopbackEmulatorHost } = await import("./emulatorHost.mts");

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}`}`);
}
const J = (v: unknown) => JSON.stringify(v);

const ID1 = "i_00000000000000a1";
const ID2 = "i_00000000000000a2";
const ID3 = "i_00000000000000a3";

// ---- 1. HSN normalisation (L1) ----
check("1  normalizeHsn trims ASCII spaces at the ends only; non-strings are null (never coerced)",
  ct.normalizeHsn("  6204 ") === "6204" && ct.normalizeHsn("62 04") === "62 04" && ct.normalizeHsn(6204) === null &&
    ct.normalizeHsn(null) === null && ct.normalizeHsn("\t6204") === "\t6204");

// ---- 2. Item declarations: required, shared rate list, provisional HSN lengths ----
const okHsn = ["6204", "620442", "62044290", " 6204 "].every((h) => ct.checkItemTax({ hsn: h, gstRate: 5 }, "X").tax !== null);
const badHsn = ["620", "62045", "6204429", "620442901", "62a4", "", "6204​", 6204].every((h) => ct.checkItemTax({ hsn: h, gstRate: 5 }, "X").tax === null);
const rates = [...gst.SUPPORTED_GST_RATES, 3, 7, 40, 5.5, -5, "5", null, NaN].every(
  (r) => (ct.checkItemTax({ hsn: "6204", gstRate: r }, "X").tax !== null) === gst.isSupportedGstRate(r));
const negZero = ct.checkItemTax({ hsn: "6204", gstRate: -0 }, "X").tax;
check("2  an item declaration needs an HSN code of 4/6/8 digits (after trimming) and a GST rate from the SHARED list (no list of its own); -0 is stored as 0",
  okHsn && badHsn && rates && negZero !== null && Object.is(negZero.gstRate, 0), J({ okHsn, badHsn, rates, negZero }));

// ---- 3. Public (stored) items never carry tax; itemId is opaque, unique ----
const pubOk = sc.validateSetContents([{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }]);
const pubTax = ["hsn", "gstRate", "taxClassificationStatus"].map((k) =>
  sc.validateSetContents([{ itemId: ID1, name: "Kurti", qty: 2, [k]: k === "gstRate" ? 5 : "6204" }]).ok);
const dupId = sc.validateSetContents([{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID1, name: "Pant", qty: 1 }]);
const badIds = ["", "i_123", "I_00000000000000A1", "p_abc", 7, "i_00000000000000a1x", "productId123"].map((id) =>
  sc.validateSetContents([{ itemId: id, name: "Kurti", qty: 2 }]).ok);
check("3  stored items: { itemId, name, qty, description? } validate; hsn / gstRate / taxClassificationStatus on a stored item are refused; a repeated or malformed itemId is refused",
  pubOk.ok && pubTax.every((x) => x === false) && !dupId.ok && badIds.every((x) => x === false), J({ pubTax, dupId, badIds }));

// ---- 4. M5: every missing declaration is named ----
const legacyChange = sc.validateSetContentsInput([{ name: "Kurti", qty: 1 }, { name: "Pant", qty: 1, hsn: "6203" }, { name: "Bag", qty: 1, gstRate: 12 }]);
check("4  (M5) a changed list missing declarations names EVERY item still missing one (HSN and/or GST rate) — nothing is invented",
  !legacyChange.ok && J(legacyChange.errors) === J([
    "Combo item 1 needs an HSN code.", "Combo item 1 needs a GST rate.", "Combo item 2 needs a GST rate.", "Combo item 3 needs an HSN code.",
  ]), J(legacyChange));

// ---- 5. Input ids: only this Combo's own stored ids; client status ignored ----
const stored = new Set([ID1, ID2]);
const foreign = sc.validateSetContentsInput([{ itemId: ID3, name: "Kurti", qty: 2, hsn: "6204", gstRate: 5 }], stored);
const own = sc.validateSetContentsInput([{ itemId: ID2, name: "Kurti", qty: 2, hsn: "6204", gstRate: 5, taxClassificationStatus: "VERIFIED" }], stored);
check("5  an itemId not stored on THIS Combo is refused (no foreign / invented ids); a client taxClassificationStatus is ignored (not stored, not trusted)",
  !foreign.ok && J(foreign.errors) === J(["Combo item 1 is not part of this Combo."]) &&
    own.ok && !("taxClassificationStatus" in own.value[0]) && own.value[0].itemId === ID2, J({ foreign, own }));

// ---- 6. Split: fresh ids for new items, public part has no tax ----
const inp = sc.validateSetContentsInput([{ itemId: ID1, name: "Kurti", qty: 1, hsn: "6204", gstRate: 5 }, { name: "Pant", qty: 1, hsn: " 6203 ", gstRate: 12, description: " x " }], stored);
const split = inp.ok ? sc.splitComboInput(inp.value) : null;
const many = new Set(Array.from({ length: 2000 }, () => sc.mintComboItemId()));
check("6  splitComboInput keeps existing ids, mints a fresh opaque id for each new item, and puts NO tax on the public contents; the private part is keyed by id with the normalised HSN; minted ids are well-formed and unique",
  !!split && split.setContents[0].itemId === ID1 && sc.COMBO_ITEM_ID_PATTERN.test(split.setContents[1].itemId!) &&
    split.setContents[1].itemId !== ID1 && !ct.containsTaxKeys(split.setContents) &&
    J(split.itemTax) === J([{ itemId: ID1, hsn: "6204", gstRate: 5 }, { itemId: split.setContents[1].itemId, hsn: "6203", gstRate: 12 }]) &&
    J(split.setContents[1]) === J({ itemId: split.setContents[1].itemId, name: "Pant", qty: 1, description: "x" }) &&
    many.size === 2000 && [...many].every((id) => sc.COMBO_ITEM_ID_PATTERN.test(id)), J(split));

// ---- 7. Unchanged detection (validateListingForUpdate) ----
const T0 = { s: 1 };
const taxDoc = {
  vendorId: "v", combo: { hsn: "6204", gstRate: 5 },
  items: {
    [ID1]: { hsn: "6204", gstRate: 5, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
    [ID2]: { hsn: "6203", gstRate: 12, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 },
  },
  comboTaxReview: { status: "UNVERIFIED", updatedAt: T0 }, updatedAt: T0,
};
const parsed = ct.parseProductTaxPrivate(taxDoc);
const existing = { listingType: "set", setContents: [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }] };
const same = sc.validateListingForUpdate(existing, { setContents: [
  { gstRate: 5, hsn: " 6204 ", qty: 1, name: "Kurti", itemId: ID1 }, { itemId: ID2, name: "Pant", qty: 1, hsn: "6203", gstRate: 12 },
] }, parsed);
const rateChanged = sc.validateListingForUpdate(existing, { setContents: [
  { itemId: ID1, name: "Kurti", qty: 1, hsn: "6204", gstRate: 12 }, { itemId: ID2, name: "Pant", qty: 1, hsn: "6203", gstRate: 12 },
] }, parsed);
const legacyExisting = { listingType: "set", setContents: [{ name: "Kurti", qty: 0 }, { name: "Pant", qty: 1 }] };
const legacySame = sc.validateListingForUpdate(legacyExisting, { setContents: [{ qty: 0, name: "Kurti" }, { name: "Pant", qty: 1 }] }, null);
check("7  (L1) an edit re-sending the same items and declarations (other key order, HSN padded with spaces) is UNCHANGED (nothing re-validated or written); a changed rate is a change; untouched pre-Stage-5A items (no ids, no declarations) are unchanged even if they fail today's rules",
  same.ok && same.setContents === undefined && rateChanged.ok && rateChanged.itemTax?.[0].gstRate === 12 &&
    legacySame.ok && legacySame.setContents === undefined, J({ same, rateChanged, legacySame }));

// ---- 8. planComboTax: L2 + Combo-level changes + removal ----
const NOW = { s: 2 };
const plan = (items: any, comboInput: any = {}) =>
  ct.planComboTax({ vendorId: "v", existing: parsed, legacy: null, comboInput, items, now: NOW, create: false });
const pOneItem = plan([{ itemId: ID1, hsn: "6204", gstRate: 5 }, { itemId: ID2, hsn: "6203", gstRate: 18 }]);
const pWhitespaceCombo = plan(undefined, { hsn: "  6204  ", gstRate: 5 });
const pCombo = plan(undefined, { gstRate: 12 });
const pRemove = plan([{ itemId: ID1, hsn: "6204", gstRate: 5 }]);
const pNothing = plan(undefined, {});
check("8  (L2) only the item whose declaration changed becomes UNVERIFIED with a new timestamp; the other item keeps its stored status and timestamp; the Combo-level review resets",
  pOneItem.itemTaxChanged && !pOneItem.comboChanged && pOneItem.doc.items[ID1].statusUpdatedAt === T0 &&
    pOneItem.doc.items[ID2].statusUpdatedAt === NOW && pOneItem.doc.items[ID2].gstRate === 18 &&
    pOneItem.doc.comboTaxReview?.updatedAt === NOW && pOneItem.needsWrite, J(pOneItem));
check("9  (L1) a whitespace-only Combo HSN difference is not a change (no write, no review reset); a Combo GST rate change is (comboChanged, review reset, items untouched)",
  !pWhitespaceCombo.comboChanged && !pWhitespaceCombo.needsWrite &&
    pCombo.comboChanged && !pCombo.itemTaxChanged && pCombo.doc.combo.gstRate === 12 && pCombo.doc.items[ID2].statusUpdatedAt === T0 &&
    pCombo.doc.comboTaxReview?.updatedAt === NOW, J({ pWhitespaceCombo, pCombo }));
check("10 removing an item drops its declaration and resets the Combo-level review without flagging itemTax (removal is covered by setContents); no change at all writes nothing",
  pRemove.itemsRemoved && !pRemove.itemTaxChanged && !(ID2 in pRemove.doc.items) && pRemove.doc.comboTaxReview?.updatedAt === NOW &&
    !pNothing.needsWrite && pNothing.doc.updatedAt === T0, J({ pRemove, pNothing }));
const pLegacy = ct.planComboTax({ vendorId: "v", existing: null, legacy: { hsn: "6204", gstRate: 5 }, comboInput: { hsn: "6204", gstRate: 5 }, items: undefined, now: NOW, create: false });
const pCreate = ct.planComboTax({ vendorId: "v", existing: null, legacy: null, comboInput: { hsn: " 9503 ", gstRate: 12 }, items: [{ itemId: ID1, hsn: "9503", gstRate: 12 }], now: NOW, create: true });
check("11 a legacy Combo (public values, no private record) is migrated as-is: same values, written once, NOT a change; a create writes UNVERIFIED statuses and is never itself a re-review",
  pLegacy.needsWrite && !pLegacy.comboChanged && pLegacy.doc.combo.hsn === "6204" && pLegacy.doc.combo.gstRate === 5 &&
    pCreate.needsWrite && !pCreate.comboChanged && !pCreate.itemTaxChanged && pCreate.doc.combo.hsn === "9503" &&
    pCreate.doc.items[ID1].taxClassificationStatus === "UNVERIFIED" && pCreate.doc.comboTaxReview?.status === "UNVERIFIED", J({ pLegacy, pCreate }));

// ---- 12. Identity: declarations follow ids through reorder / removal / rename ----
const productReordered = { listingType: "set", setContents: [{ itemId: ID2, name: "Pant (renamed)", qty: 2 }, { itemId: ID1, name: "Kurti", qty: 1 }] };
const view = ct.comboEditorView(productReordered, taxDoc) as any;
const productRemoved = { listingType: "set", setContents: [{ itemId: ID2, name: "Pant", qty: 2 }] };
const viewRemoved = ct.comboEditorView(productRemoved, taxDoc) as any;
const legacyNoIds = ct.comboEditorView({ listingType: "set", setContents: [{ name: "Kurti", qty: 1 }], hsn: "6204", gstRate: 5 }, null) as any;
check("12 identity: declarations follow the itemId — after reordering, renaming or removing items each item still shows ITS OWN HSN / rate; an item without an id gets none (never a positional guess)",
  view.setContents[0].hsn === "6203" && view.setContents[0].gstRate === 12 && view.setContents[1].hsn === "6204" &&
    viewRemoved.setContents[0].hsn === "6203" && viewRemoved.setContents.length === 1 &&
    !("hsn" in legacyNoIds.setContents[0]) && legacyNoIds.hsn === "6204" && legacyNoIds.gstRate === 5, J({ view, viewRemoved, legacyNoIds }));

// ---- 13. Form round trip keeps ids and declarations ----
const rows = formLib.setContentsToRows(view.setContents);
const untouched = formLib.setContentsForSubmit(rows, view.setContents);
const edited = formLib.setContentsForSubmit([{ ...rows[0], hsn: "6203", gstRate: "18" }, rows[1]], view.setContents);
const editedServer = sc.validateSetContentsInput(formLib.rowsToSetContents([{ ...rows[0], hsn: "6203", gstRate: "18" }, rows[1]]), sc.storedItemIdsOf(view.setContents));
check("13 the edit form keeps each row's itemId and declaration: untouched rows send the stored list verbatim; an edited rate is sent with the row's own id and checked by the server's own validator",
  untouched.ok && untouched.setContents === view.setContents && edited.ok && editedServer.ok &&
    J((edited as any).setContents[0]) === J({ itemId: ID2, name: "Pant (renamed)", qty: 2, hsn: "6203", gstRate: 18 }), J({ edited }));

// ---- 14. Invoice tax source (D-e) ----
const single = { gstRate: 18, hsn: "9405" };
const singleWithPrivate = ct.invoiceTaxOf(single, { combo: { hsn: "0000", gstRate: 0 } });
const singleNoRate = ct.invoiceTaxOf({ hsn: "9405" });
const combo = ct.resolveComboInvoiceTax({ listingType: "set", vendorId: "v", setContents: [] }, true, taxDoc);
const comboLegacy = ct.resolveComboInvoiceTax({ listingType: "set", vendorId: "v", gstRate: 12, hsn: "6204" }, false, undefined);
const comboNone = ct.resolveComboInvoiceTax({ listingType: "set", vendorId: "v" }, false, undefined);
let comboViaInvoiceTaxOf = "returned";
try { ct.invoiceTaxOf({ listingType: "set", gstRate: 12 }, null); } catch { comboViaInvoiceTaxOf = "threw"; }
check("14 invoice tax: a single product uses its own public gstRate / hsn exactly as before (a private record is ignored; no rate -> 0 as before); a Combo is resolved strictly — its PRIVATE Combo-level declaration, a supported legacy public rate only when no private record exists, otherwise an explicit REFUSAL (never 0%), never an item's; invoiceTaxOf refuses to price a Combo",
  J(singleWithPrivate) === J({ gstRate: 18, hsn: "9405" }) && J(singleNoRate) === J({ gstRate: 0, hsn: "9405" }) &&
    J(combo) === J({ ok: true, gstRate: 5, hsn: "6204", source: "private" }) &&
    J(comboLegacy) === J({ ok: true, gstRate: 12, hsn: "6204", source: "legacy" }) &&
    J(comboNone) === J({ ok: false, reason: "no-rate" }) && comboViaInvoiceTaxOf === "threw",
  J({ singleWithPrivate, singleNoRate, combo, comboLegacy, comboNone, comboViaInvoiceTaxOf }));

// ---- 15. Order line shape (Stage 4) + orderTaxPrivate line ----
const snap = sc.setSnapshotForOrderLine({ listingType: "set", setContents: [{ itemId: ID1, name: "Kurti", qty: 1, description: "Cotton" }, { itemId: ID2, name: "Pant", qty: 1 }] });
// Fix 2: the items come from the order-time record (purchased), not the
// product — whose current contents here differ on purpose.
const purchased15 = { lineIndex: 0, productId: "p1", items: [{ itemId: ID2, name: "Pant", qty: 1 }, { itemId: null, name: "Legacy", qty: 1 }] };
const otl = ct.orderTaxLineOf(0, "p1", { listingType: "set", setContents: [{ itemId: ID1, name: "Kurti", qty: 3 }] }, taxDoc, purchased15);
check("15 an order line keeps the Stage 4 shape { name, qty, description? } (no itemId, no tax); the admin-only orderTaxPrivate line carries each PURCHASED item's declaration by id (null for an undeclared legacy item)",
  snap.ok && J(snap.fields) === J({ listingType: "set", setContents: [{ name: "Kurti", qty: 1, description: "Cotton" }, { name: "Pant", qty: 1 }] }) &&
    otl !== null && otl.items.length === 2 && otl.items[0].hsn === "6203" && otl.items[0].gstRate === 12 && otl.items[0].taxClassificationStatus === "UNVERIFIED" &&
    otl.items[1].hsn === null && otl.items[1].itemId === null && otl.comboHsn === "6204" &&
    otl.itemsSource === "ORDER_TIME_SNAPSHOT" && otl.items[0].declaration === "DECLARED" && otl.items[1].declaration === "ITEM_ID_MISSING" &&
    ct.orderTaxLineOf(0, "p2", { gstRate: 5 }, null, null) === null, J({ snap, otl }));

// ---- 16. Wording (D1) and no literal rate list ----
const notice = ct.COMBO_TAX_RESPONSIBILITY_NOTICE;
const editorSrc = read("app/seller/components/SetContentsEditor.tsx");
const viewSrc = read("app/seller/products/view/[id]/page.tsx");
const promises = /(YOMICO|we) (will )?(verif|certif|confirm|approve)[a-z]* (your |the )?(HSN|GST|classification)|verified by YOMICO|certified by YOMICO/i;
check("16 (D1) seller wording: says GST classification review is not yet available, that the seller declares and stays responsible, and that YOMICO does not assign or certify; no page promises a YOMICO tax verification; no status label is shown",
  /not yet available/i.test(notice) && /responsible/i.test(notice) && /does not assign or certify/i.test(notice) &&
    !promises.test(notice) && !promises.test(editorSrc) && !promises.test(viewSrc) && !/UNVERIFIED/.test(viewSrc) && !/UNVERIFIED/.test(editorSrc), notice);
const noLiteral = ["lib/products/comboTax.ts", "lib/products/setContents.ts", "lib/products/setContentsForm.ts", "app/seller/components/SetContentsEditor.tsx"]
  .filter((f) => /\[\s*0\s*,\s*5\s*,\s*12\s*,\s*18\s*,\s*28\s*\]/.test(read(f)));
check("17 (GST-0) no Stage 5A file carries its own GST rate list — they all use lib/tax/gstRates.ts", noLiteral.length === 0, J(noLiteral));

// ---- 18. Privacy helper ----
check("18 containsTaxKeys finds a tax key at any depth and nowhere else",
  ct.containsTaxKeys({ a: [{ b: { gstRate: 5 } }] }) && ct.containsTaxKeys({ comboTaxReview: {} }) &&
    !ct.containsTaxKeys({ setContents: [{ itemId: ID1, name: "Kurti", qty: 1 }], gst: 5 }));

// ---- 20. Fix 1: legacy public gstPercent / hsn / gstRate vs the authoritative rate ----
const chk = (p: Record<string, unknown>, stored: unknown, uid = "v") =>
  ct.checkLegacyComboTax(p, ct.parseProductTaxPrivate(stored), uid);
const privOk = { vendorId: "v", combo: { hsn: "6204", gstRate: 5 }, items: {}, updatedAt: T0 };
const legacyCases: [string, Record<string, unknown>, unknown, string, string][] = [
  ["no legacy fields, no private", {}, null, "v", "ok"],
  ["matching public gstPercent / gstRate, no private", { hsn: " 6204 ", gstRate: 5, gstPercent: 5 }, null, "v", "ok"],
  ["gstPercent 0 matching gstRate 0", { gstRate: 0, gstPercent: 0 }, null, "v", "ok"],
  ["mismatched gstPercent", { gstRate: 5, gstPercent: 12 }, null, "v", "conflict"],
  ["gstPercent with no authoritative rate", { gstPercent: 5 }, null, "v", "unresolved"],
  ["gstPercent as text", { gstRate: 5, gstPercent: "5" }, null, "v", "unresolved"],
  ["gstRate not a number", { gstRate: "5" }, null, "v", "unresolved"],
  ["hsn not text", { hsn: 6204, gstRate: 5 }, null, "v", "unresolved"],
  ["public values matching the private record (HSN padded)", { hsn: "6204 ", gstRate: 5, gstPercent: 5 }, privOk, "v", "ok"],
  ["public gstRate conflicting with the private record", { gstRate: 12 }, privOk, "v", "conflict"],
  ["public hsn conflicting with the private record", { hsn: "6211" }, privOk, "v", "conflict"],
  ["gstPercent conflicting with the private rate (no public gstRate)", { gstPercent: 12 }, privOk, "v", "conflict"],
  ["gstPercent with a private record that has no rate", { gstPercent: 5 }, { ...privOk, combo: { hsn: "6204" } }, "v", "unresolved"],
  ["private record of ANOTHER seller", {}, { ...privOk, vendorId: "other" }, "v", "vendor"],
  ["private record with no vendorId", {}, { ...privOk, vendorId: undefined }, "v", "vendor"],
];
const legacyWrong = legacyCases.filter(([, p, s, uid, want]) => {
  const r = chk(p, s, uid);
  return (r.ok ? "ok" : r.reason) !== want;
}).map(([n]) => n);
check("20 (Fix 1) checkLegacyComboTax: a legacy public gstPercent / hsn / gstRate passes only when it equals the authoritative Combo rate (private record first, else legacy public gstRate); a mismatch is a conflict, an uncomparable or rate-less value is unresolved, another seller's private record is refused",
  legacyWrong.length === 0, J(legacyWrong));
check("21 (Fix 1) gstPercent is one of the public fields a Combo edit removes; the refusal message carries no tax value",
  ct.COMBO_PRIVATE_PRODUCT_FIELDS.includes("gstPercent" as never) && !/\d/.test(ct.COMBO_TAX_NEEDS_REVIEW_MESSAGE));

// ---- 22-26. Fix 2: order-time Combo items (admin-only orderComboItemsPrivate) ----
const P_DUP = { listingType: "set", setContents: [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Kurti", qty: 1 }, { name: "Dupatta", qty: 1, description: "Silk" }] };
const purchasedDup = sc.comboPurchaseItemsOf(P_DUP);
check("22 (Fix 2) comboPurchaseItemsOf: a Combo's items in stored order WITH their opaque ids (null for a legacy item; duplicate names keep distinct ids; no description, no tax); null for a single product or invalid contents",
  J(purchasedDup) === J([{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Kurti", qty: 1 }, { itemId: null, name: "Dupatta", qty: 1 }]) &&
    sc.comboPurchaseItemsOf({ gstRate: 5 }) === null && sc.comboPurchaseItemsOf({ listingType: "set", setContents: [] }) === null &&
    !ct.containsTaxKeys(sc.comboPurchaseItemsOf({ ...P_DUP, setContents: P_DUP.setContents }) ?? []),
  J(purchasedDup));

const lineDup = { id: "pd", listingType: "set", ...sc.setSnapshotForOrderLine(P_DUP).fields } as Record<string, unknown>;
const mkLine = (setContents: unknown[]) => ({ id: "pd", listingType: "set", setContents });
const lineCases: [string, unknown, unknown, boolean][] = [
  ["same read (duplicate names)", purchasedDup, lineDup, true],
  ["item renamed after the line froze", purchasedDup, mkLine([{ name: "Kurta", qty: 1 }, { name: "Kurti", qty: 1 }, { name: "Dupatta", qty: 1 }]), false],
  ["qty changed", purchasedDup, mkLine([{ name: "Kurti", qty: 2 }, { name: "Kurti", qty: 1 }, { name: "Dupatta", qty: 1 }]), false],
  ["reordered", purchasedDup, mkLine([{ name: "Dupatta", qty: 1 }, { name: "Kurti", qty: 1 }, { name: "Kurti", qty: 1 }]), false],
  ["item added", purchasedDup, mkLine([{ name: "Kurti", qty: 1 }, { name: "Kurti", qty: 1 }, { name: "Dupatta", qty: 1 }, { name: "Bag", qty: 1 }]), false],
  ["item removed", purchasedDup, mkLine([{ name: "Kurti", qty: 1 }, { name: "Kurti", qty: 1 }]), false],
  ["single-product line", purchasedDup, { id: "pd", name: "Lamp" }, false],
  ["no purchased items", null, lineDup, false],
];
const lineWrong = lineCases.filter(([, p, l, want]) => (ct.orderComboItemsLineOf(0, "pd", p as never, l) !== null) !== want).map(([n]) => n);
const built = ct.orderComboItemsLineOf(2, "pd", purchasedDup, lineDup);
check("23 (Fix 2) orderComboItemsLineOf records a line only when the purchased items equal the line's frozen contents entry for entry; a renamed / re-quantified / reordered / added / removed item, a single-product line or no items records nothing",
  lineWrong.length === 0 && built !== null && built.lineIndex === 2 && built.productId === "pd" && J(built.items) === J(purchasedDup) &&
    !("setContents" in built) && !ct.containsTaxKeys(built), J({ lineWrong, built }));

// Purchased order (A, B) vs current product reordered / renamed / with an item
// added and one removed: the declarations still follow the PURCHASED ids.
const taxDoc3 = { ...taxDoc, items: { ...taxDoc.items, i_00000000000000c3: { hsn: "4202", gstRate: 18, taxClassificationStatus: "UNVERIFIED", statusUpdatedAt: T0 } } };
const productNow = { listingType: "set", setContents: [{ itemId: "i_00000000000000c3", name: "Bag", qty: 1 }, { itemId: ID1, name: "Renamed top", qty: 4 }] };
const purchasedAB = { lineIndex: 1, productId: "pX", items: [{ itemId: ID1, name: "Kurti", qty: 1 }, { itemId: ID2, name: "Pant", qty: 1 }] };
const tl = ct.orderTaxLineOf(1, "pX", productNow, taxDoc3, purchasedAB);
check("24 (Fix 2) orderTaxLineOf takes the items PURCHASED (names, quantities, order) and matches each declaration by item id only — later product edits (rename, re-quantify, reorder, item added, item removed) change nothing",
  tl !== null && tl.itemsSource === "ORDER_TIME_SNAPSHOT" &&
    J(tl.items.map((i) => [i.itemId, i.name, i.qty, i.hsn, i.gstRate, i.declaration])) ===
      J([[ID1, "Kurti", 1, "6204", 5, "DECLARED"], [ID2, "Pant", 1, "6203", 12, "DECLARED"]]),
  J(tl));

const notDeclared = ct.orderTaxLineOf(0, "pX", productNow, { ...taxDoc, items: { [ID1]: taxDoc.items[ID1] } }, { ...purchasedAB, lineIndex: 0 });
const missingId = ct.orderTaxLineOf(0, "pX", productNow, taxDoc, { lineIndex: 0, productId: "pX", items: [{ itemId: null, name: "Kurti", qty: 1 }] });
const noRecord = ct.orderTaxLineOf(0, "pX", productNow, taxDoc3, null);
const wrongLine = ct.orderTaxLineOf(0, "pX", productNow, taxDoc3, purchasedAB);
const wrongProduct = ct.orderTaxLineOf(1, "pY", productNow, taxDoc3, purchasedAB);
const protoId = ct.orderTaxLineOf(0, "pX", productNow, taxDoc, { lineIndex: 0, productId: "pX", items: [{ itemId: "constructor", name: "Kurti", qty: 1 }] });
check("25 (Fix 2) unmatched purchased items are explicit: an id with no declaration is NOT_DECLARED, an item bought with no id is ITEM_ID_MISSING (both with null HSN / rate); no order-time record, or one for another line or product, gives itemsSource UNAVAILABLE with NO items — never the product's current contents, never a guess by name, quantity or position",
  notDeclared?.items[0].declaration === "DECLARED" && notDeclared?.items[1].declaration === "NOT_DECLARED" && notDeclared?.items[1].hsn === null && notDeclared?.items[1].gstRate === null &&
    missingId?.items[0].declaration === "ITEM_ID_MISSING" && missingId?.items[0].hsn === null &&
    [noRecord, wrongLine, wrongProduct].every((l) => l !== null && l.itemsSource === "UNAVAILABLE" && l.items.length === 0 && l.comboGstRate === 5) &&
    protoId?.items[0].declaration === "NOT_DECLARED",
  J({ notDeclared, missingId, noRecord, wrongLine, wrongProduct, protoId }));

const orderLines = [{ id: "single", name: "Lamp" }, { id: "pd", ...sc.setSnapshotForOrderLine(P_DUP).fields }];
const goodStored = [{ lineIndex: 1, productId: "pd", items: purchasedDup }];
const kept = ct.orderComboItemsForOrder(goodStored, orderLines, (l) => (l as { id?: unknown }).id);
const storedBad: [string, unknown][] = [
  ["not a list", { lineIndex: 1 }],
  ["points at the single-product line", [{ lineIndex: 0, productId: "single", items: purchasedDup }]],
  ["wrong product for the line", [{ lineIndex: 1, productId: "other", items: purchasedDup }]],
  ["line index out of range", [{ lineIndex: 5, productId: "pd", items: purchasedDup }]],
  ["items differ from the line", [{ lineIndex: 1, productId: "pd", items: [...(purchasedDup ?? [])].reverse() }]],
  ["malformed item", [{ lineIndex: 1, productId: "pd", items: [{ itemId: 7, name: "Kurti", qty: 1 }] }]],
];
const badKept = storedBad.filter(([, s]) => ct.orderComboItemsForOrder(s, orderLines, (l) => (l as { id?: unknown }).id).length !== 0).map(([n]) => n);
const dupKept = ct.orderComboItemsForOrder([...goodStored, ...goodStored], orderLines, (l) => (l as { id?: unknown }).id);
check("26 (Fix 2) orderComboItemsForOrder (online finalize) keeps a stored intent line only when it still points at the same product's line with identical contents, once; anything malformed or mismatched is dropped, never repaired",
  J(kept) === J(goodStored) && badKept.length === 0 && dupKept.length === 1, J({ kept, badKept, dup: dupKept.length }));

// ---- 19. D5 loopback guard ----
const goodHosts = ["127.0.0.1:8080", "localhost:8080", "[::1]:8080"];
const badHosts = ["", undefined, "8080", "0.0.0.0:8080", "10.0.0.5:8080", "example.com:8080", "127.0.0.1", "127.0.0.1:0", "127.0.0.1:70000",
  "localhost.evil.com:8080", "127.0.0.1:8080/x", "http://127.0.0.1:8080", "127.0.0.2:8080", "firestore.googleapis.com:443"];
check("19 (D5) the emulator guard accepts only loopback host:port (localhost / 127.0.0.1 / [::1]) and refuses every other host, a missing port or an out-of-range port",
  goodHosts.every((h) => isLoopbackEmulatorHost(h)) && badHosts.every((h) => !isLoopbackEmulatorHost(h)),
  J(badHosts.filter((h) => isLoopbackEmulatorHost(h))));

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
