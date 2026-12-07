// ==========================================
// YOMICO Marketplace
// lib/products/comboTax.ts
// ==========================================
//
// Stage 5A — a Combo's SELLER-DECLARED tax information, kept OFF the public
// product. Pure and dependency-free (apart from the shared GST rate list), so
// the same logic runs in the seller routes, the seller pages and the tests.
//
// WHO DECIDES WHAT
//   The seller declares the HSN code and GST rate of the Combo and of every
//   item in it, and stays responsible for that classification. YOMICO never
//   assigns, infers or certifies an HSN code or a GST rate. A GST
//   classification review is NOT available yet: every declaration is stored
//   "UNVERIFIED", which means only "not reviewed" — never "checked".
//
// WHERE IT LIVES
//   products/{id}            public. A Combo carries NO hsn, gstRate or
//                            comboTaxReview, and its setContents items carry
//                            only { itemId, name, qty, description? }.
//   productTaxPrivate/{id}   private (this module's shape). Written only by
//                            the seller routes (Admin SDK); readable only by
//                            the product's own seller and admins
//                            (firestore.rules). Shape:
//     { vendorId,                          // from the product, never a client
//       combo: { hsn, gstRate },           // the Combo's own declaration
//       items: { [itemId]: { hsn, gstRate, taxClassificationStatus, statusUpdatedAt } },
//       comboTaxReview: { status, updatedAt },
//       updatedAt }
//   orderTaxPrivate/{orderId} admin-only. The item-level declarations of an
//                            order's Combo lines, frozen when the order is
//                            confirmed (app/api/confirm-order) — next to the
//                            existing customer-readable taxSnapshot, which
//                            keeps only the Combo-level HSN and rate the
//                            invoice needs.
//
// Items are keyed by a server-minted, opaque itemId (lib/products/setContents
// mintComboItemId), never by position, so removing, reordering or editing
// items can never attach a declaration to the wrong item. Single products are
// untouched by all of this: their hsn / gstRate stay on the product exactly
// as before.
//
// PROVISIONAL (pending written GST-professional confirmation): the accepted
// HSN digit lengths below and the shared GST rate list (lib/tax/gstRates.ts).

import { gstRateListText, isSupportedGstRate } from "../tax/gstRates";

export const PRODUCT_TAX_PRIVATE_COLLECTION = "productTaxPrivate";
export const ORDER_TAX_PRIVATE_COLLECTION = "orderTaxPrivate";
/**
 * Admin-only record of what each Combo line of an order actually contained
 * WHEN IT WAS PLACED, with the opaque item ids (orderComboItemsPrivate/{orderId}).
 * Written by the Admin SDK in the same transaction that creates the order;
 * confirm-order matches item declarations against it, by item id only.
 */
export const ORDER_COMBO_ITEMS_PRIVATE_COLLECTION = "orderComboItemsPrivate";
/** Field on a (server-only) payment intent carrying the same lines until the order is created. */
export const INTENT_COMBO_ITEMS_FIELD = "comboItemsPrivate";

/**
 * Product-level keys a Combo never carries on its PUBLIC document. A legacy
 * copy of any of them is removed by the seller's next successful edit
 * (app/api/seller/update-product) — gstPercent (a legacy mobile field) only
 * after checkLegacyComboTax has proved it equals the authoritative rate.
 */
export const COMBO_PRIVATE_PRODUCT_FIELDS = ["hsn", "gstRate", "gstPercent", "comboTaxReview"] as const;
/** Item-level keys a PUBLIC Combo item never carries. */
export const COMBO_PRIVATE_ITEM_FIELDS = ["hsn", "gstRate", "taxClassificationStatus"] as const;

/** The only classification state this stage writes: "not reviewed". */
export const TAX_CLASSIFICATION_UNVERIFIED = "UNVERIFIED";

/** reReviewFields entries for an approved Combo whose tax declarations changed. */
export const RE_REVIEW_ITEM_TAX = "itemTax";
export const RE_REVIEW_COMBO_TAX = "comboTax";

/**
 * PROVISIONAL (pending GST-professional confirmation): an item HSN code of
 * exactly 4, 6 or 8 ASCII digits. Not a legal determination.
 */
export const COMBO_ITEM_HSN_PATTERN = /^(?:\d{4}|\d{6}|\d{8})$/;

/** Server-minted item identity: "i_" + 16 lowercase hex characters (64 random bits). */
export const COMBO_ITEM_ID_PATTERN = /^i_[0-9a-f]{16}$/;

/** Seller-facing wording (D1): no promise of a review that does not exist. */
export const COMBO_TAX_RESPONSIBILITY_NOTICE =
  "You declare these HSN codes and GST rates and remain responsible for them. GST classification review is not yet available: YOMICO does not assign or certify HSN codes or GST rates, but may ask you to correct a declaration that looks wrong.";

export type ComboItemTax = { hsn: string; gstRate: number };
export type StoredItemTax<T> = ComboItemTax & { taxClassificationStatus: string; statusUpdatedAt: T };
export type ComboTaxReview<T> = { status: string; updatedAt: T };
export type ComboLevelTax = { hsn: string; gstRate: number | null };
export type ProductTaxPrivate<T> = {
  vendorId: string;
  combo: ComboLevelTax;
  items: Record<string, StoredItemTax<T>>;
  comboTaxReview?: ComboTaxReview<T>;
  updatedAt: T;
};

const has = (o: unknown, k: string) =>
  !!o && typeof o === "object" && Object.prototype.hasOwnProperty.call(o, k);
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);

/**
 * An HSN value with ASCII spaces removed at the ends ONLY (L1: " 6204 " and
 * "6204" are the same declaration). Anything that is not a string is null —
 * never coerced (a number 6204 is not "6204").
 */
export function normalizeHsn(value: unknown): string | null {
  return typeof value === "string" ? value.replace(/^ +| +$/g, "") : null;
}

/**
 * Validate ONE item's declared tax (a new or changed item list): both fields
 * are required. Messages name the item, so a seller editing a legacy Combo is
 * told about EVERY item still missing a declaration (M5).
 */
export function checkItemTax(
  raw: Record<string, unknown>,
  label: string
): { errors: string[]; tax: ComboItemTax | null } {
  const errors: string[] = [];
  let hsn: string | null = null;
  if (raw.hsn === undefined) {
    errors.push(`${label} needs an HSN code.`);
  } else {
    const h = normalizeHsn(raw.hsn);
    if (h === null || !COMBO_ITEM_HSN_PATTERN.test(h)) errors.push(`${label} HSN code must be 4, 6 or 8 digits.`);
    else hsn = h;
  }
  let gstRate: number | null = null;
  if (raw.gstRate === undefined) {
    errors.push(`${label} needs a GST rate.`);
  } else if (!isSupportedGstRate(raw.gstRate)) {
    errors.push(`${label} GST rate must be one of ${gstRateListText()}.`);
  } else {
    gstRate = raw.gstRate === 0 ? 0 : raw.gstRate; // never store -0
  }
  return { errors, tax: hsn !== null && gstRate !== null ? { hsn, gstRate } : null };
}

/** The Combo-level declaration still stored on a PUBLIC product (Combos listed before Stage 5A), or null. */
export function legacyComboTaxOf(product: unknown): ComboLevelTax | null {
  if (!has(product, "hsn") && !has(product, "gstRate")) return null;
  const p = product as { hsn?: unknown; gstRate?: unknown };
  return {
    hsn: normalizeHsn(p.hsn) ?? "",
    gstRate: typeof p.gstRate === "number" && Number.isFinite(p.gstRate) ? p.gstRate : null,
  };
}

export type LegacyComboTaxCheck =
  | { ok: true }
  | { ok: false; reason: "vendor" | "conflict" | "unresolved" };

/** Refusal text for an edit blocked by checkLegacyComboTax (never contains a value). */
export const COMBO_TAX_NEEDS_REVIEW_MESSAGE =
  "This Combo's saved tax details need to be checked by YOMICO before it can be edited. Please contact YOMICO support.";

/**
 * Whether a Combo's legacy PUBLIC tax copies (hsn, gstRate, gstPercent) and
 * its private record (if any) agree, so an edit may move / remove them
 * without choosing between two values. Pure; values are compared, never
 * returned.
 *
 *   authoritative rate  the private record's Combo-level gstRate when a
 *                       private record exists, otherwise the legacy public
 *                       gstRate (the field confirm-order invoiced from before
 *                       Stage 5A). gstPercent is only a legacy mirror of it.
 *
 *   vendor      a private record exists whose vendorId is not this seller
 *   unresolved  a legacy value can't be compared: a non-string hsn, a
 *               non-numeric gstRate / gstPercent, or a gstPercent with no
 *               authoritative rate to compare it with
 *   conflict    a legacy value differs from the authoritative one (HSN
 *               compared after trimming ASCII spaces, L1)
 *
 * Any failure must refuse the WHOLE edit before any write — nothing is
 * deleted, reinterpreted or overwritten.
 */
export function checkLegacyComboTax(
  product: Record<string, unknown>,
  stored: ProductTaxPrivate<unknown> | null,
  sellerUid: string
): LegacyComboTaxCheck {
  if (stored && stored.vendorId !== sellerUid) return { ok: false, reason: "vendor" };
  const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

  if (has(product, "hsn")) {
    const h = normalizeHsn(product.hsn);
    if (h === null) return { ok: false, reason: "unresolved" };
    if (stored && h !== stored.combo.hsn) return { ok: false, reason: "conflict" };
  }
  if (has(product, "gstRate")) {
    if (!finite(product.gstRate)) return { ok: false, reason: "unresolved" };
    if (stored && product.gstRate !== stored.combo.gstRate) return { ok: false, reason: "conflict" };
  }
  if (has(product, "gstPercent")) {
    if (!finite(product.gstPercent)) return { ok: false, reason: "unresolved" };
    const authoritative = stored ? stored.combo.gstRate : finite(product.gstRate) ? product.gstRate : null;
    if (authoritative === null) return { ok: false, reason: "unresolved" };
    if (product.gstPercent !== authoritative) return { ok: false, reason: "conflict" };
  }
  return { ok: true };
}

/**
 * A stored productTaxPrivate record as a SELLER EDIT must see it — three
 * distinct states, never blurred:
 *
 *   absent     no document exists (a Combo listed before Stage 5A): the
 *              legacy compatibility policy applies (checkLegacyComboTax with
 *              no private record).
 *   valid      the document has exactly the shape the writers produce
 *              (planComboTax via create-product / writeSellerProductEdit).
 *   malformed  the document exists but is incomplete or mistyped. A seller
 *              edit must refuse the whole edit: it is never treated as absent,
 *              never repaired, never completed from defaults or legacy fields.
 *
 * Read-only surfaces (invoice snapshot, seller views) keep the tolerant
 * parseProductTaxPrivate below; this strict reading is for writes.
 */
export type StoredProductTaxState<T> =
  | { state: "absent" }
  | { state: "valid"; doc: ProductTaxPrivate<T> }
  | { state: "malformed" };

const TAX_DOC_KEYS = new Set(["vendorId", "combo", "items", "comboTaxReview", "updatedAt"]);
const TAX_COMBO_KEYS = new Set(["hsn", "gstRate"]);
const TAX_ITEM_KEYS = new Set(["hsn", "gstRate", "taxClassificationStatus", "statusUpdatedAt"]);
const TAX_REVIEW_KEYS = new Set(["status", "updatedAt"]);
const onlyKeys = (o: Record<string, unknown>, allowed: Set<string>) => Object.keys(o).every((k) => allowed.has(k));
/** A stored time value (a Firestore Timestamp): present, an object, not an array. Pure — no SDK import. */
const isStoredTime = (v: unknown) => isPlainObject(v);
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** True only for a document with every required field, correctly typed, and nothing else. */
export function isWellFormedProductTaxPrivate(data: unknown): boolean {
  if (!isPlainObject(data) || !onlyKeys(data, TAX_DOC_KEYS)) return false;
  if (!isNonEmptyString(data.vendorId)) return false;
  if (!isStoredTime(data.updatedAt)) return false;

  // The Combo's own declaration. Its HSN is optional at listing (an empty
  // string means "not declared" — what create-product stores when none is
  // sent), so it must be PRESENT and a string, stored trimmed; its GST rate is
  // required at listing and must be on the supported list.
  const combo = data.combo;
  if (!isPlainObject(combo) || !onlyKeys(combo, TAX_COMBO_KEYS)) return false;
  if (typeof combo.hsn !== "string" || normalizeHsn(combo.hsn) !== combo.hsn) return false;
  if (!isSupportedGstRate(combo.gstRate)) return false;

  // Item declarations, keyed by server-minted item id.
  const items = data.items;
  if (!isPlainObject(items)) return false;
  for (const [id, item] of Object.entries(items)) {
    if (!COMBO_ITEM_ID_PATTERN.test(id)) return false;
    if (!isPlainObject(item) || !onlyKeys(item, TAX_ITEM_KEYS)) return false;
    if (typeof item.hsn !== "string" || !COMBO_ITEM_HSN_PATTERN.test(item.hsn)) return false;
    if (!isSupportedGstRate(item.gstRate)) return false;
    if (!isNonEmptyString(item.taxClassificationStatus)) return false;
    if (!isStoredTime(item.statusUpdatedAt)) return false;
  }

  if (has(data, "comboTaxReview")) {
    const review = data.comboTaxReview;
    if (!isPlainObject(review) || !onlyKeys(review, TAX_REVIEW_KEYS)) return false;
    if (!isNonEmptyString(review.status) || !isStoredTime(review.updatedAt)) return false;
  }
  return true;
}

/**
 * Classify a productTaxPrivate read for a seller edit. `exists` is the
 * snapshot's own answer — a missing document and a present-but-empty one are
 * different states.
 */
export function classifyStoredProductTax<T>(exists: boolean, data: unknown): StoredProductTaxState<T> {
  if (!exists) return { state: "absent" };
  if (!isWellFormedProductTaxPrivate(data)) return { state: "malformed" };
  const doc = parseProductTaxPrivate<T>(data);
  return doc ? { state: "valid", doc } : { state: "malformed" };
}

/** A stored productTaxPrivate document, read tolerantly (absent or malformed -> null / empty parts). For read-only surfaces only. */
export function parseProductTaxPrivate<T>(data: unknown): ProductTaxPrivate<T> | null {
  if (!isPlainObject(data)) return null;
  const combo = isPlainObject(data.combo) ? data.combo : {};
  const items: Record<string, StoredItemTax<T>> = {};
  if (isPlainObject(data.items)) {
    for (const [id, v] of Object.entries(data.items)) {
      if (!isPlainObject(v) || typeof v.hsn !== "string" || typeof v.gstRate !== "number") continue;
      items[id] = {
        hsn: v.hsn,
        gstRate: v.gstRate,
        taxClassificationStatus:
          typeof v.taxClassificationStatus === "string" ? v.taxClassificationStatus : TAX_CLASSIFICATION_UNVERIFIED,
        statusUpdatedAt: v.statusUpdatedAt as T,
      };
    }
  }
  const review = isPlainObject(data.comboTaxReview) ? data.comboTaxReview : null;
  return {
    vendorId: typeof data.vendorId === "string" ? data.vendorId : "",
    combo: {
      hsn: typeof combo.hsn === "string" ? combo.hsn : "",
      gstRate: typeof combo.gstRate === "number" && Number.isFinite(combo.gstRate) ? combo.gstRate : null,
    },
    items,
    ...(review && typeof review.status === "string"
      ? { comboTaxReview: { status: review.status, updatedAt: review.updatedAt as T } }
      : {}),
    updatedAt: data.updatedAt as T,
  };
}

/** The Combo-level declaration: the private record first, else a legacy public copy, else none. */
export function comboLevelTaxOf(product: unknown, taxDoc: unknown): ComboLevelTax {
  const parsed = parseProductTaxPrivate(taxDoc);
  if (parsed) return parsed.combo;
  return legacyComboTaxOf(product) ?? { hsn: "", gstRate: null };
}

const isCombo = (product: unknown) => (product as { listingType?: unknown } | null)?.listingType === "set";

/**
 * The GST rate and HSN an INVOICE uses for a product (confirm-order's tax
 * snapshot). A single product: its own public fields, exactly as before. A
 * Combo: its private Combo-level declaration (legacy public copy as a
 * fallback). Item-level declarations are never used for invoice tax.
 */
export function invoiceTaxOf(product: unknown, taxDoc: unknown): { gstRate: number; hsn: string } {
  const d = (product ?? {}) as { gstRate?: unknown; hsn?: unknown };
  if (!isCombo(product)) {
    return { gstRate: Number(d.gstRate) || 0, hsn: typeof d.hsn === "string" ? d.hsn : "" };
  }
  const combo = comboLevelTaxOf(product, taxDoc);
  return { gstRate: Number(combo.gstRate) || 0, hsn: combo.hsn };
}

export type ComboTaxPlan<T> = {
  /** The complete private document to store (written only when needsWrite). */
  doc: ProductTaxPrivate<T>;
  needsWrite: boolean;
  /** The Combo's own HSN or GST rate changed (an edit, not a create). */
  comboChanged: boolean;
  /** Some item's declaration is new or changed (an edit, not a create). */
  itemTaxChanged: boolean;
  /** Items with a declaration were removed. */
  itemsRemoved: boolean;
};

/**
 * Plan the private record after a create or an edit.
 *
 *   comboInput   the Combo-level hsn / gstRate keys the seller SENT (absent
 *                key = unchanged). Values are validated by the caller.
 *   items        the complete validated item list when the seller's item list
 *                changed (undefined = item declarations unchanged).
 *
 * L2: an item whose declaration is unchanged keeps its stored status and
 * statusUpdatedAt; only new or changed items become UNVERIFIED. The
 * Combo-level review resets on create and whenever any declaration changes
 * or a declared item is removed.
 */
export function planComboTax<T>(a: {
  vendorId: string;
  existing: ProductTaxPrivate<T> | null;
  legacy: ComboLevelTax | null;
  comboInput: { hsn?: unknown; gstRate?: unknown };
  items: ReadonlyArray<{ itemId: string } & ComboItemTax> | undefined;
  now: T;
  create: boolean;
}): ComboTaxPlan<T> {
  const base: ComboLevelTax = a.existing?.combo ?? a.legacy ?? { hsn: "", gstRate: null };
  const combo: ComboLevelTax = {
    hsn: a.comboInput.hsn !== undefined ? normalizeHsn(a.comboInput.hsn) ?? "" : base.hsn,
    gstRate:
      a.comboInput.gstRate !== undefined
        ? typeof a.comboInput.gstRate === "number" && Number.isFinite(a.comboInput.gstRate)
          ? a.comboInput.gstRate === 0 ? 0 : a.comboInput.gstRate
          : null
        : base.gstRate,
  };
  const comboChanged = !a.create && (combo.hsn !== base.hsn || combo.gstRate !== base.gstRate);

  const oldItems = a.existing?.items ?? {};
  let items: Record<string, StoredItemTax<T>> = { ...oldItems };
  let itemTaxChanged = false;
  let itemsRemoved = false;
  if (a.items !== undefined) {
    items = {};
    for (const it of a.items) {
      const old = oldItems[it.itemId];
      if (old && old.hsn === it.hsn && old.gstRate === it.gstRate) {
        items[it.itemId] = { ...old };
      } else {
        itemTaxChanged = true;
        items[it.itemId] = {
          hsn: it.hsn,
          gstRate: it.gstRate,
          taxClassificationStatus: TAX_CLASSIFICATION_UNVERIFIED,
          statusUpdatedAt: a.now,
        };
      }
    }
    itemsRemoved = Object.keys(oldItems).some((id) => !has(items, id));
  }
  if (a.create) itemTaxChanged = false;

  const reviewReset = a.create || comboChanged || itemTaxChanged || itemsRemoved;
  const needsWrite =
    a.create || a.existing === null || a.existing.vendorId !== a.vendorId || reviewReset;
  const review = reviewReset
    ? { status: TAX_CLASSIFICATION_UNVERIFIED, updatedAt: a.now }
    : a.existing?.comboTaxReview;

  return {
    doc: {
      vendorId: a.vendorId,
      combo,
      items,
      ...(review ? { comboTaxReview: review } : {}),
      updatedAt: needsWrite ? a.now : (a.existing as ProductTaxPrivate<T>).updatedAt,
    },
    needsWrite,
    comboChanged,
    itemTaxChanged,
    itemsRemoved,
  };
}

/**
 * The SELLER's editable view of their Combo: the public product with its
 * private declarations put back (Combo-level hsn / gstRate, and each item's
 * hsn / gstRate by itemId). Used only by the seller's own edit page — whose
 * read of productTaxPrivate firestore.rules allow for the owner alone — and
 * never by any customer or admin storefront surface. A single product is
 * returned unchanged.
 */
export function comboEditorView<P extends Record<string, unknown>>(product: P, taxDoc: unknown): P {
  if (!isCombo(product)) return product;
  const parsed = parseProductTaxPrivate(taxDoc);
  const combo = parsed ? parsed.combo : legacyComboTaxOf(product) ?? { hsn: "", gstRate: null };
  const out: Record<string, unknown> = { ...product };
  delete out.comboTaxReview;
  out.hsn = combo.hsn;
  if (combo.gstRate !== null) out.gstRate = combo.gstRate;
  else delete out.gstRate;
  if (Array.isArray(product.setContents) && parsed) {
    out.setContents = product.setContents.map((entry: unknown) => {
      const e = isPlainObject(entry) ? entry : null;
      const id = e && typeof e.itemId === "string" ? e.itemId : "";
      const tax = id ? parsed.items[id] : undefined;
      return e && tax ? { ...e, hsn: tax.hsn, gstRate: tax.gstRate } : entry;
    });
  }
  return out as P;
}

export type ComboTaxDisplay = {
  isSet: boolean;
  combo: { hsn: string; gstRate: string };
  items: { name: string; hsn: string; gstRate: string }[];
};

const NOT_DECLARED = "Not declared";
const clip = (v: string, n: number) => (v.length > n ? `${v.slice(0, n)}…` : v);

/**
 * Plain display text of the seller's OWN declarations (seller product view).
 * No status label is shown: "UNVERIFIED" only means not reviewed, and a
 * review is not available yet (COMBO_TAX_RESPONSIBILITY_NOTICE).
 */
export function comboTaxDisplayOf(product: unknown, taxDoc: unknown): ComboTaxDisplay {
  if (!isCombo(product)) return { isSet: false, combo: { hsn: "", gstRate: "" }, items: [] };
  const parsed = parseProductTaxPrivate(taxDoc);
  const combo = comboLevelTaxOf(product, taxDoc);
  const raw = Array.isArray((product as { setContents?: unknown }).setContents)
    ? ((product as { setContents: unknown[] }).setContents)
    : [];
  return {
    isSet: true,
    combo: {
      hsn: combo.hsn ? clip(combo.hsn, 20) : NOT_DECLARED,
      gstRate: combo.gstRate !== null ? `${combo.gstRate}%` : NOT_DECLARED,
    },
    items: raw.slice(0, 50).map((entry) => {
      const e = isPlainObject(entry) ? entry : {};
      const id = typeof e.itemId === "string" ? e.itemId : "";
      const tax = id && parsed ? parsed.items[id] : undefined;
      return {
        name: typeof e.name === "string" && e.name.trim() ? clip(e.name.trim(), 200) : "(no name)",
        hsn: tax ? clip(tax.hsn, 20) : NOT_DECLARED,
        gstRate: tax ? `${tax.gstRate}%` : NOT_DECLARED,
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// ORDER-TIME COMBO ITEMS (admin-only orderComboItemsPrivate/{orderId})
//
//   { orderId, capturedAt, lines: [{ lineIndex, productId,
//       items: [{ itemId: string | null, name, qty }] }] }
//
// lineIndex is the line's index in the order's items[]. A line is recorded
// only when the items (from the same server product read that froze the
// public line) provably equal that line's public contents, entry for entry
// (name and qty); otherwise it is left out and confirmation reports it as
// unavailable. The public order line itself never carries an item id.
// ---------------------------------------------------------------------------

export type OrderComboItem = { itemId: string | null; name: string; qty: number };
export type OrderComboItemsLine = { lineIndex: number; productId: string; items: OrderComboItem[] };

/**
 * The private order-time line for public order line `line` (index
 * `lineIndex`), from `purchased` — the comboPurchaseItemsOf() result of the
 * SAME product read that produced the line's setContents. null when the line
 * is not a Combo line, or the two can't be proven to describe the same items.
 */
export function orderComboItemsLineOf(
  lineIndex: number,
  productId: string,
  purchased: readonly OrderComboItem[] | null | undefined,
  line: unknown
): OrderComboItemsLine | null {
  const l = isPlainObject(line) ? line : {};
  if (l.listingType !== "set" || !Array.isArray(l.setContents) || !purchased || !productId) return null;
  const contents = l.setContents as unknown[];
  if (contents.length !== purchased.length) return null;
  const same = contents.every((c, k) => {
    const e = isPlainObject(c) ? c : {};
    return e.name === purchased[k].name && e.qty === purchased[k].qty;
  });
  if (!same) return null;
  return {
    lineIndex,
    productId,
    items: purchased.map((p) => ({ itemId: p.itemId, name: p.name, qty: p.qty })),
  };
}

/** Stored order-time lines, read tolerantly (anything malformed is dropped, never repaired). */
export function parseOrderComboItemsLines(value: unknown): OrderComboItemsLine[] {
  if (!Array.isArray(value)) return [];
  const out: OrderComboItemsLine[] = [];
  for (const raw of value.slice(0, 200)) {
    if (!isPlainObject(raw)) continue;
    const { lineIndex, productId, items } = raw;
    if (typeof lineIndex !== "number" || !Number.isInteger(lineIndex) || lineIndex < 0) continue;
    if (typeof productId !== "string" || !productId || !Array.isArray(items)) continue;
    const parsed: OrderComboItem[] = [];
    let ok = true;
    for (const it of items.slice(0, 50)) {
      const e = isPlainObject(it) ? it : null;
      if (!e || typeof e.name !== "string" || typeof e.qty !== "number" ||
          !(e.itemId === null || typeof e.itemId === "string")) { ok = false; break; }
      parsed.push({ itemId: e.itemId as string | null, name: e.name, qty: e.qty });
    }
    if (ok) out.push({ lineIndex, productId, items: parsed });
  }
  return out;
}

/**
 * The order-time lines (as stored on a payment intent) that still describe
 * the order's own public lines: each must point at an existing line of
 * `orderLines` for the same product, with the same contents entry for entry,
 * and appear once. Anything else is dropped (confirmation then reports that
 * line UNAVAILABLE) — never repaired or re-pointed.
 */
export function orderComboItemsForOrder(
  stored: unknown,
  orderLines: readonly unknown[],
  productIdOf: (line: unknown) => unknown
): OrderComboItemsLine[] {
  const seen = new Set<number>();
  const out: OrderComboItemsLine[] = [];
  for (const l of parseOrderComboItemsLines(stored)) {
    if (seen.has(l.lineIndex) || l.lineIndex >= orderLines.length) continue;
    const line = orderLines[l.lineIndex];
    if (productIdOf(line) !== l.productId) continue;
    const proven = orderComboItemsLineOf(l.lineIndex, l.productId, l.items, line);
    if (!proven) continue;
    seen.add(l.lineIndex);
    out.push(proven);
  }
  return out;
}

/**
 * Per item, how its declaration was resolved at confirmation:
 *   DECLARED        the purchased item's id has a declaration
 *   NOT_DECLARED    it has an id, but the private record has no declaration for it
 *   ITEM_ID_MISSING it was purchased with no id (stored before Stage 5A)
 * Per line, ORDER_TIME_SNAPSHOT when items come from orderComboItemsPrivate,
 * UNAVAILABLE when no proven order-time record exists (items is then empty —
 * the current product contents are never used instead).
 */
export type OrderTaxItemDeclaration = "DECLARED" | "NOT_DECLARED" | "ITEM_ID_MISSING";
export type OrderTaxItemsSource = "ORDER_TIME_SNAPSHOT" | "UNAVAILABLE";

export type OrderTaxPrivateItem = {
  itemId: string | null;
  name: string;
  qty: number | null;
  hsn: string | null;
  gstRate: number | null;
  taxClassificationStatus: string | null;
  declaration: OrderTaxItemDeclaration;
};
export type OrderTaxPrivateLine = {
  lineIndex: number;
  productId: string;
  comboHsn: string;
  comboGstRate: number | null;
  itemsSource: OrderTaxItemsSource;
  items: OrderTaxPrivateItem[];
};

/**
 * The item-level declarations of one Combo order line, as they stand at
 * confirmation (admin-only orderTaxPrivate). The Combo-level HSN / rate come
 * from the product and its private record (Stage 5A, unchanged). The ITEMS
 * come only from `purchased` — the order's own order-time record for this
 * line — and each is matched to a declaration by its item id ONLY: never by
 * name, quantity, position or the product's current contents.
 */
export function orderTaxLineOf(
  lineIndex: number,
  productId: string,
  product: unknown,
  taxDoc: unknown,
  purchased: OrderComboItemsLine | null
): OrderTaxPrivateLine | null {
  if (!isCombo(product)) return null;
  const parsed = parseProductTaxPrivate(taxDoc);
  const combo = comboLevelTaxOf(product, taxDoc);
  const usable = purchased && purchased.lineIndex === lineIndex && purchased.productId === productId ? purchased : null;
  return {
    lineIndex,
    productId,
    comboHsn: combo.hsn,
    comboGstRate: combo.gstRate,
    itemsSource: usable ? "ORDER_TIME_SNAPSHOT" : "UNAVAILABLE",
    items: (usable ? usable.items : []).map((it) => {
      const tax = it.itemId && parsed && has(parsed.items, it.itemId) ? parsed.items[it.itemId] : undefined;
      return {
        itemId: it.itemId,
        name: it.name,
        qty: it.qty,
        hsn: tax ? tax.hsn : null,
        gstRate: tax ? tax.gstRate : null,
        taxClassificationStatus: tax ? tax.taxClassificationStatus : null,
        declaration: !it.itemId ? "ITEM_ID_MISSING" : tax ? "DECLARED" : "NOT_DECLARED",
      };
    }),
  };
}

/** True when any key named like a seller tax declaration appears anywhere in `value` (privacy checks). */
export function containsTaxKeys(value: unknown, keys: readonly string[] = ["hsn", "gstRate", "taxClassificationStatus", "comboTaxReview"]): boolean {
  if (Array.isArray(value)) return value.some((v) => containsTaxKeys(v, keys));
  if (!isPlainObject(value)) return false;
  return Object.entries(value).some(([k, v]) => keys.includes(k) || containsTaxKeys(v, keys));
}
