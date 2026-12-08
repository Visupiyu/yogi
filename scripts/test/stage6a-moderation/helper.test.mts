/**
 * Stage 6A (P1 / P1B / P3) — pure checks of lib/products/approvalRequirements.ts:
 * what a product must satisfy, as stored, before approve / unblock may put it
 * on sale. No Firebase.
 *
 * Run:  npm test -- stage6a-moderation-helper
 */
const ar = await import("../../../lib/products/approvalRequirements.ts");
const { MIN_SELLING_PRICE } = await import("../../../lib/products/sellerProductValidation.ts");
const { COMBO_CATEGORY_BLOCKED_MESSAGE } = await import("../../../lib/products/setContents.ts");

let pass = 0;
let fail = 0;
const J = JSON.stringify;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${!ok && detail ? "  — " + detail : ""}`);
  if (ok) pass++;
  else fail++;
}
const res = (p: unknown) => ar.checkApprovalRequirements(p);
const ok = (p: unknown) => res(p).ok;
const errs = (p: unknown) => { const r = res(p); return r.ok ? [] : r.errors; };

const CONTENTS = [{ itemId: "i_00000000000000a1", name: "Kurti", qty: 1 }, { itemId: "i_00000000000000a2", name: "Pant", qty: 1 }];
const single = (extra: Record<string, unknown> = {}) => ({ title: "Lamp", categoryId: "HOME", sellingPrice: 799, mrp: 999, ...extra });
const combo = (extra: Record<string, unknown> = {}) => ({ ...single({ categoryId: "FASHION", sellingPrice: 1299, mrp: 1999 }), listingType: "set", setContents: CONTENTS, ...extra });

check("H1 the floor is the existing MIN_SELLING_PRICE (₹499) — no new constant", MIN_SELLING_PRICE === 499);

check("H2 (P1/P1B) single product: below ₹499 refused (498), exactly ₹499 accepted, above accepted (500)",
  !ok(single({ sellingPrice: 498 })) && ok(single({ sellingPrice: 499 })) && ok(single({ sellingPrice: 500 })),
  J([errs(single({ sellingPrice: 498 })), errs(single({ sellingPrice: 499 }))]));

check("H3 the refusal names the price and the floor (actionable)",
  J(errs(single({ sellingPrice: 300 }))) === J(["Selling price must be at least ₹499 (it is ₹300)."]) &&
    J(errs(single({ sellingPrice: 0, price: undefined }))) === J(["Selling price must be at least ₹499 (no valid price is set)."]),
  J([errs(single({ sellingPrice: 300 })), errs(single({ sellingPrice: 0 }))]));

check("H4 the price checked is the one checkout charges (productBasePrice): a legacy product with only `price` is judged on it",
  ok({ title: "Old", price: 650 }) && !ok({ title: "Old", price: 450 }) && !ok({ title: "No price" }));

check("H5 (P1B) every chargeable variant price: a priced variant below ₹499 is refused; a variant priced 0 uses the base price",
  !ok(single({ variants: [{ price: 899 }, { price: 300 }] })) &&
    J(errs(single({ variants: [{ price: 899 }, { price: 300 }] }))) === J(["Variant 2 price must be at least ₹499 (it is ₹300)."]) &&
    ok(single({ sellingPrice: 600, variants: [{ price: 0 }, { price: 700 }] })) &&
    J(errs(single({ sellingPrice: 450, variants: [{ price: 0 }] }))) ===
      J(["Selling price must be at least ₹499 (it is ₹450).", "Variant 1 price must be at least ₹499 (it is ₹450)."]),
  J(errs(single({ sellingPrice: 450, variants: [{ price: 0 }] }))));

check("H6 (P1) Grocery: a COMBO in Grocery is refused with the existing Combo message (any case / spaces); a SINGLE product in Grocery is NOT affected",
  J(errs(combo({ categoryId: "GROCERY" }))) === J([COMBO_CATEGORY_BLOCKED_MESSAGE]) &&
    !ok(combo({ categoryId: " grocery " })) && ok(single({ categoryId: "GROCERY" })) && ok(combo()),
  J(errs(combo({ categoryId: "GROCERY" }))));

check("H7 (P1/P1B) Combo: ₹499 applies to the Combo price too; contents that cannot be ordered are refused (same validator as the order snapshot)",
  !ok(combo({ sellingPrice: 450 })) &&
    errs(combo({ setContents: [{ name: "Kurti", qty: 1 }] })).some((e) => e.startsWith("Combo contents: ")) &&
    !ok(combo({ setContents: [] })) && !ok(combo({ setContents: "x" })),
  J(errs(combo({ setContents: [{ name: "Kurti", qty: 1 }] }))));

check("H8 several problems are all reported at once",
  errs(combo({ categoryId: "GROCERY", sellingPrice: 100, setContents: [] })).length === 3,
  J(errs(combo({ categoryId: "GROCERY", sellingPrice: 100, setContents: [] }))));

check("H9 no GST / HSN data is required (Stage 5A: classification review not available)",
  ok(single({ hsn: undefined, gstRate: undefined })) && ok(combo()));

check("H10 only approve and unblock (the actions that put a product on sale) are checked; reject and block never are",
  ar.actionNeedsApprovalRequirements("approve") && ar.actionNeedsApprovalRequirements("unblock") &&
    !ar.actionNeedsApprovalRequirements("reject") && !ar.actionNeedsApprovalRequirements("block") && !ar.actionNeedsApprovalRequirements(undefined));

check("H11 the admin message joins every problem and names the action",
  ar.approvalRequirementsMessage("unblock", ["A.", "B."]) === "This product can't be unblocked yet: A. B." &&
    ar.approvalRequirementsMessage("approve", ["A."]).startsWith("This product can't be approved yet:"));

check("H12 malformed input never throws and is refused", !ok(null) && !ok(undefined) && !ok("x"));

// ---- Stage 6A closure ----
const pc = await import("../../../lib/products/adminPriceCategoryEdit.ts");
const LIVE = { approvalStatus: "approved", approved: true, active: true };
const plan = (p: unknown, b: unknown) => pc.planAdminPriceCategoryEdit(p, b);

check("H13 'on sale without another approval check' = live, or archived from live; pending / rejected / blocked / archived-from-pending are not",
  pc.onSaleWithoutReapproval(single(LIVE)) && pc.onSaleWithoutReapproval(single({ ...LIVE, active: false, archived: true, archivedFromStatus: "live" })) &&
    !pc.onSaleWithoutReapproval(single({ approvalStatus: "pending" })) && !pc.onSaleWithoutReapproval(single({ approvalStatus: "rejected" })) &&
    !pc.onSaleWithoutReapproval(single({ ...LIVE, active: false })) &&
    !pc.onSaleWithoutReapproval(single({ approvalStatus: "pending", archived: true, archivedFromStatus: "pending" })));

{
  const a = plan(single(LIVE), { sellingPrice: 498 });
  const b = plan(single(LIVE), { sellingPrice: 499 });
  const c = plan(single({ approvalStatus: "pending" }), { sellingPrice: 300 });
  check("H14 live: below ₹499 refused 409 with the shared requirement text; exactly ₹499 accepted; a pending product takes it (approval re-checks later)",
    !a.ok && a.status === 409 && a.code === ar.APPROVAL_REQUIREMENTS_CODE && J(a.errors) === J(["Selling price must be at least ₹499 (it is ₹498)."]) &&
      b.ok && b.checked && J(b.changes) === J({ sellingPrice: 499 }) && J(b.previous) === J({ sellingPrice: 799 }) &&
      c.ok && !c.checked, J([a, b, c]));
}
{
  const withV = single({ ...LIVE, variants: [{ id: "v1", price: 899, stock: 2 }, { id: "v2", price: 0, stock: 1 }] });
  const a = plan(withV, { variantPrices: [899, 300] });
  const b = plan(withV, { variantPrices: [999, 0] });
  const c = plan(withV, { variantPrices: [999] });
  const d = plan(single(LIVE), { variantPrices: [] });
  check("H15 variant prices: every variant judged; ids / stock kept; count must match existing variants",
    !a.ok && a.status === 409 && b.ok && J(b.changes.variants) === J([{ id: "v1", price: 999, stock: 2 }, { id: "v2", price: 0, stock: 1 }]) &&
      !c.ok && c.status === 400 && !d.ok && d.status === 400, J([a, b, c, d]));
}
{
  const a = plan(combo(LIVE), { categoryId: "GROCERY" });
  const b = plan(single(LIVE), { categoryId: "GROCERY" });
  const c = plan(combo(LIVE), { categoryId: "FURNITURE" }); // a real top-level id: Combo hierarchies must be in the catalog tree (Stage 6A final)
  const d = plan(combo({ ...LIVE, setContents: [] }), { sellingPrice: 1500 });
  check("H16 Combo into Grocery refused when live; a single product may; a Combo with unorderable contents can't be edited while live",
    !a.ok && a.status === 409 && J(a.errors) === J([COMBO_CATEGORY_BLOCKED_MESSAGE]) && b.ok && c.ok && !d.ok && d.status === 409, J([a, d]));
}
{
  const bad = [
    plan(single(LIVE), { mrp: 100 }), plan(single(LIVE), { approvalStatus: "approved" }), plan(single(LIVE), { sellingPrice: "900" }),
    plan(single(LIVE), { sellingPrice: 0 }), plan(single(LIVE), { categoryId: "  " }), plan(single(LIVE), {}), plan(single(LIVE), null), plan(single(LIVE), [1]),
  ];
  check("H17 only the allowed fields with well-formed values; mrp (F-14) and moderation fields are refused 400; nothing adjusted to pass",
    bad.every((r) => !r.ok && r.status === 400), J(bad));
}
check("H18 seller-not-approved messages are actionable for each verdict and name the action (approve AND unblock need an approved seller; reject / block never)",
  ar.sellerNotApprovedMessage("unblock", "record-not-approved").includes("Approve the seller under Vendors first, then unblock") &&
    ar.sellerNotApprovedMessage("approve", "record-not-approved").startsWith("This product can't be approved:") &&
    ar.sellerNotApprovedMessage("approve", "record-not-approved").includes("then approve the product") &&
    ar.sellerNotApprovedMessage("unblock", "mirror-not-approved").includes("not approved") &&
    ar.sellerNotApprovedMessage("approve", "no-record").includes("no seller account matches") &&
    ar.sellerNotApprovedMessage("approve", "missing-uid").includes("no seller on record") &&
    ar.sellerNotApprovedMessage("unblock", "too-many-records").includes("duplicate") && ar.SELLER_NOT_APPROVED_CODE === "SELLER_NOT_APPROVED" &&
    ar.actionNeedsApprovedSeller("approve") && ar.actionNeedsApprovedSeller("unblock") &&
    !ar.actionNeedsApprovedSeller("reject") && !ar.actionNeedsApprovedSeller("block"));

// ---- Stage 6A final: Combo category hierarchy ----
check("H19 lineage follows parentId in the catalog tree to the top level; unknown ids have none",
  J(ar.categoryLineageOf("RICE")) === J(["RICE", "GROCERY_FOODGRAINS", "GROCERY"]) &&
    J(ar.categoryLineageOf("MEN_SHIRTS")) === J(["MEN_SHIRTS", "FASHION_MEN_TOPWEAR", "FASHION_MEN_CLOTHING", "FASHION_MEN", "FASHION"]) &&
    J(ar.categoryLineageOf("NOT_A_CATEGORY")) === "[]" && J(ar.categoryLineageOf(undefined)) === "[]");
check("H20 approval: a Combo with a Grocery sub or leaf category under another top-level id is refused (Grocery message); a SINGLE product with the same hierarchy is not; unknown sub / leaf ids fall back to categoryId",
  J(errs(combo({ subCategoryId: "GROCERY_SNACKS" }))) === J([COMBO_CATEGORY_BLOCKED_MESSAGE]) &&
    J(errs(combo({ subCategoryId: "FASHION_MEN", leafCategoryId: "RICE" }))) === J([COMBO_CATEGORY_BLOCKED_MESSAGE]) &&
    ok(single({ categoryId: "FASHION", leafCategoryId: "RICE" })) &&
    ok(combo({ subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS" })) && ok(combo({ subCategoryId: "LEGACY_X" })) &&
    errs(combo({ categoryId: "GROCERY", subCategoryId: "GROCERY_SNACKS" })).length === 1);
{
  const C = combo({ ...LIVE, subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS" });
  const P = combo({ approvalStatus: "pending", subCategoryId: "FASHION_MEN", leafCategoryId: "MEN_SHIRTS" });
  const r = {
    validLive: plan(C, { categoryId: "FASHION", subCategoryId: "FASHION_WOMEN", leafCategoryId: "" }),
    validPending: plan(P, { categoryId: "FURNITURE", subCategoryId: "", leafCategoryId: "" }),
    leafGroceryLive: plan(C, { leafCategoryId: "RICE" }),
    subGroceryPending: plan(P, { subCategoryId: "GROCERY_SNACKS", leafCategoryId: "" }),
    fullGroceryPending: plan(P, { categoryId: "GROCERY", subCategoryId: "GROCERY_FOODGRAINS", leafCategoryId: "RICE" }),
    staleSub: plan(C, { categoryId: "FURNITURE" }),
    wrongLeaf: plan(P, { leafCategoryId: "FASHION_WOMEN" }),
    unknownTop: plan(P, { categoryId: "HOME", subCategoryId: "", leafCategoryId: "" }),
    singleAnything: plan(single(LIVE), { categoryId: "HOME", subCategoryId: "HOME_DECOR" }),
  };
  const st = (x: ReturnType<typeof plan>) => (x.ok ? "ok" : `${x.status}${x.code ? ":" + x.code : ""}`);
  check("H21 endpoint, Combo hierarchy: valid changes accepted (live and pending); a Grocery sub / leaf / top level is refused 409 for ANY Combo (moved into Grocery); a hierarchy the tree does not confirm (stale sub after a category change, leaf not under sub, unknown top level) is refused 400 with the reason; single products keep the old behaviour (no tree check)",
    st(r.validLive) === "ok" && st(r.validPending) === "ok" &&
      st(r.leafGroceryLive) === "409:APPROVAL_REQUIREMENTS_NOT_MET" && st(r.subGroceryPending) === "409:APPROVAL_REQUIREMENTS_NOT_MET" &&
      st(r.fullGroceryPending) === "409:APPROVAL_REQUIREMENTS_NOT_MET" &&
      st(r.staleSub) === "400" && !r.staleSub.ok && r.staleSub.error.includes(`Sub-category "FASHION_MEN" is not under "FURNITURE"`) &&
      st(r.wrongLeaf) === "400" && st(r.unknownTop) === "400" && st(r.singleAnything) === "ok",
    J(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, st(v)]))));
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
