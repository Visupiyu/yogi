// ==========================================
// YOMICO Marketplace
// lib/products/setContents.ts
// ==========================================
//
// Set / Combo products — the ONE definition of what a set listing is and how
// its contents are validated.
//
// A product is either a "single" listing (every product that existed before
// this file — `listingType` absent means single) or a "set": several pieces
// sold together as ONE purchasable product, under one MRP and one selling
// price. A set's `stock` (and each whole-set variant's stock) counts COMPLETE
// SETS; its components carry no stock and no price of their own. So the
// existing price policy (lib/products/sellerProductValidation.ts — ₹499
// minimum, MRP rules), stock, order and cancellation code apply to a set
// exactly as to a single product, unchanged.
//
//   listingType   "single" | "set". Chosen at creation, never changed after
//                 (app/api/seller/update-product refuses a change).
//   setContents   a set's components, 1–SET_MAX_ENTRIES entries of
//                 { name, qty, description? }, at least SET_MIN_TOTAL_PIECES
//                 pieces in total (so a one-entry "Steel Tumbler × 6"
//                 multipack is valid, a one-piece "set" is not). Only a set
//                 may carry it.
//
// Validation is STRICT and never coerces: an unknown key, a non-string name,
// a fractional / string / out-of-range quantity or too few / too many entries
// is refused, not trimmed or rounded. The only normalisation is trimming
// whitespace and dropping an empty optional description, so what is stored is
// exactly what was validated.
//
// Dependency-free apart from the (equally dependency-free) stableStringify:
// safe for client components, server routes and tests.
//
// STAGE 5A — item identity and seller tax declarations (lib/products/comboTax.ts).
//   Each STORED (public) item may carry an opaque, server-minted `itemId`
//   ("i_" + 16 hex), its only identity: never a position, never another
//   product's id, never anything tax-related. Items stored before Stage 5A
//   have none and get one the first time the seller changes the item list.
//   A NEW or CHANGED item list (validateSetContentsInput) must declare `hsn`
//   and `gstRate` on EVERY item; those declarations are split off by the
//   seller routes into the private productTaxPrivate/{id} record and NEVER
//   stored in the public setContents — a stored item carrying hsn, gstRate or
//   taxClassificationStatus is invalid. A client-sent taxClassificationStatus
//   is ignored (never trusted).

import { stableStringify } from "./sellerProductFields";
import { MIN_SELLING_PRICE } from "./sellerProductValidation";
import { COMBO_ITEM_ID_PATTERN, checkItemTax, normalizeHsn, type ComboItemTax, type ProductTaxPrivate } from "./comboTax";

export const LISTING_TYPES = ["single", "set"] as const;
export type ListingType = (typeof LISTING_TYPES)[number];

export type SetComponent = {
  /** Stage 5A: server-minted opaque identity (absent on items stored before Stage 5A). */
  itemId?: string;
  name: string;
  qty: number;
  description?: string;
};

/** A validated item of a NEW or CHANGED list, before its tax is split off. */
export type SetComponentInput = SetComponent & ComboItemTax;

export const SET_MIN_ENTRIES = 1;
export const SET_MAX_ENTRIES = 10;
export const SET_MIN_TOTAL_PIECES = 2;
export const SET_MAX_COMPONENT_QTY = 50;
export const SET_COMPONENT_NAME_MAX = 80;
export const SET_COMPONENT_DESCRIPTION_MAX = 200;

/** Server-minted item identity — defined in ./comboTax (which also checks stored records with it). */
export { COMBO_ITEM_ID_PATTERN };

const COMPONENT_KEYS = new Set(["itemId", "name", "qty", "description"]);
/** What a seller may send per item: the public fields plus its tax declaration. */
const INPUT_COMPONENT_KEYS = new Set(["itemId", "name", "qty", "description", "hsn", "gstRate", "taxClassificationStatus"]);

/** A new opaque item id (server routes only). Uses the platform CSPRNG. */
export function mintComboItemId(): string {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return `i_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// Characters that print as nothing or re-order the text around them, so a
// component could look blank or read differently on the product page, cart,
// invoice or an email than what was stored — output escaping does not help
// with these, it prints them faithfully. Refused ANYWHERE in a name or
// description (checked before trimming, so one at either end is refused too,
// never silently trimmed away):
//   \p{Cc} control characters (C0, DEL, C1)
//   \p{Cf} format characters — zero-width space / joiners, LRM / RLM / ALM
//          (U+061C), bidi embeddings / overrides / isolates, word joiner and
//          invisible operators, soft hyphen (U+00AD), BOM (U+FEFF),
//          interlinear annotation (U+FFF9–U+FFFB), tag characters
//          (U+E0000–U+E007F), Mongolian vowel separator (U+180E), …
//   \p{Zl} line separator (U+2028)
//   \p{Zp} paragraph separator (U+2029)
//   \p{Co} private-use characters
//   \p{Cn} unassigned code points (as of the runtime's Unicode version)
//   \p{Cs} lone surrogate halves (malformed UTF-16)
// plus characters outside those categories that render blank or invisible:
//   U+034F                         combining grapheme joiner
//   U+115F, U+1160                 Hangul choseong / jungseong fillers
//   U+17B4, U+17B5                 Khmer inherent vowels
//   U+180B–U+180F                  Mongolian free variation selectors
//   U+2800                         braille pattern blank
//   U+3164, U+FFA0                 Hangul filler / halfwidth Hangul filler
//   U+FE00–U+FE0F, U+E0100–U+E01EF variation selectors
// Ordinary combining marks (\p{M}) are NOT refused: Gujarati, Hindi and other
// scripts need them on their letters. A name made of marks alone is refused
// by HAS_VISIBLE below instead.
//
// HTML-significant characters such as < > & " are NOT refused: they are
// legitimate text ("Kids set (<2 yrs)"), and every surface that shows
// contents must escape them on output (React text nodes, escapeHtml in the
// emails, jsonLdString), exactly as product titles already rely on.
//
// Built with the RegExp constructor from ASCII-only escapes (no literal
// invisible characters in source). Unicode property escapes need the "u"
// flag, supported by the Node runtime and every current browser; a string
// keeps them clear of the ES2017 tsconfig target's regex-literal checks.
const FORBIDDEN_TEXT = new RegExp(
  "[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Co}\\p{Cn}\\p{Cs}" +
    "\\u034f\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f" +
    "\\u2800\\u3164\\uffa0\\ufe00-\\ufe0f\\u{e0100}-\\u{e01ef}]",
  "u"
);

// A name (and a non-empty description) must contain at least one meaningful
// visible character — a letter, number, punctuation mark or symbol. Spaces
// alone, combining marks alone, or any mix of the two never pass. (The blank
// fillers above that Unicode classes as letters / symbols are already refused
// by FORBIDDEN_TEXT, so they cannot satisfy this.)
const HAS_VISIBLE = new RegExp("[\\p{L}\\p{N}\\p{P}\\p{S}]", "u");

/** A stored product's listing type. Absent (every pre-existing product) is single. */
export function listingTypeOf(product: unknown): ListingType {
  const v = (product as { listingType?: unknown } | null | undefined)?.listingType;
  return v === "set" ? "set" : "single";
}

export function isSetListing(product: unknown): boolean {
  return listingTypeOf(product) === "set";
}

/** Total pieces in a (validated) set. */
export function setPieceCount(contents: readonly SetComponent[]): number {
  return contents.reduce((sum, c) => sum + c.qty, 0);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export type SetContentsResult =
  | { ok: true; value: SetComponent[] }
  | { ok: false; errors: string[] };

/**
 * Validate a Combo's STORED (public) contents — order snapshots, displays and
 * unchanged edits. On success `value` is the normalised array (trimmed text,
 * no empty description, itemId kept when present). Tax keys are refused here:
 * they never belong in the public record.
 */
export function validateSetContents(input: unknown): SetContentsResult {
  const r = checkSetContents(input, "stored", new Set());
  return r.ok ? { ok: true, value: r.value.map(publicItemOf) } : r;
}

export type SetContentsInputResult =
  | { ok: true; value: SetComponentInput[] }
  | { ok: false; errors: string[] };

/**
 * Validate a NEW or CHANGED item list as the seller sends it (Stage 5A):
 * every item must declare hsn + gstRate; an itemId, when sent, must be one of
 * THIS Combo's stored item ids (storedItemIds — empty on create) and appear
 * once; a client taxClassificationStatus is ignored. Items without an itemId
 * are new (the caller mints one).
 */
export function validateSetContentsInput(
  input: unknown,
  storedItemIds: ReadonlySet<string> = new Set()
): SetContentsInputResult {
  const r = checkSetContents(input, "input", storedItemIds);
  return r.ok ? { ok: true, value: r.value as SetComponentInput[] } : r;
}

/** The ids of a stored item list (tolerant of any shape). */
export function storedItemIdsOf(stored: unknown): Set<string> {
  const ids = new Set<string>();
  if (Array.isArray(stored)) {
    for (const e of stored) {
      const id = (e as { itemId?: unknown } | null)?.itemId;
      if (typeof id === "string" && COMBO_ITEM_ID_PATTERN.test(id)) ids.add(id);
    }
  }
  return ids;
}

function publicItemOf(c: SetComponent): SetComponent {
  const out: SetComponent = c.itemId !== undefined ? { itemId: c.itemId, name: c.name, qty: c.qty } : { name: c.name, qty: c.qty };
  if (c.description !== undefined) out.description = c.description;
  return out;
}

type CheckedItem = SetComponent & Partial<ComboItemTax>;

function checkSetContents(
  input: unknown,
  mode: "stored" | "input",
  storedItemIds: ReadonlySet<string>
): { ok: true; value: CheckedItem[] } | { ok: false; errors: string[] } {
  const allowedKeys = mode === "input" ? INPUT_COMPONENT_KEYS : COMPONENT_KEYS;
  const seenIds = new Set<string>();
  if (!Array.isArray(input)) {
    return { ok: false, errors: ["Combo contents must be a list of the items included in the Combo."] };
  }
  if (input.length < SET_MIN_ENTRIES) {
    return { ok: false, errors: ["Add at least one item to the Combo contents."] };
  }
  if (input.length > SET_MAX_ENTRIES) {
    return { ok: false, errors: [`A Combo can list at most ${SET_MAX_ENTRIES} items.`] };
  }

  const errors: string[] = [];
  const value: CheckedItem[] = [];

  input.forEach((raw, index) => {
    const label = `Combo item ${index + 1}`;
    if (!isPlainObject(raw)) {
      errors.push(`${label} is not valid.`);
      return;
    }
    const unknown = Object.keys(raw).filter((k) => !allowedKeys.has(k));
    if (unknown.length > 0) {
      errors.push(`${label} has fields that can't be set: ${unknown.join(", ")}`);
      return;
    }

    // Stage 5A identity: opaque, well-formed, unique, and (from a seller)
    // one of THIS Combo's own stored ids.
    let itemId: string | undefined;
    if (raw.itemId !== undefined) {
      if (typeof raw.itemId !== "string" || !COMBO_ITEM_ID_PATTERN.test(raw.itemId)) {
        errors.push(`${label} has an invalid item id.`);
      } else if (seenIds.has(raw.itemId)) {
        errors.push(`${label} repeats another item's id.`);
      } else if (mode === "input" && !storedItemIds.has(raw.itemId)) {
        errors.push(`${label} is not part of this Combo.`);
      } else {
        seenIds.add(raw.itemId);
        itemId = raw.itemId;
      }
    }

    // FORBIDDEN_TEXT is tested on the RAW string, before trim() — trim()
    // removes some of those characters (U+2028, U+2029, U+FEFF) at the ends,
    // which would otherwise let them through silently.
    const rawName = typeof raw.name === "string" ? raw.name : null;
    const name = rawName === null ? null : rawName.trim();
    if (rawName === null || name === null) {
      errors.push(`${label} needs a name.`);
    } else if (FORBIDDEN_TEXT.test(rawName)) {
      errors.push(`${label} name contains invisible or control characters that aren't allowed.`);
    } else if (name.length === 0 || !HAS_VISIBLE.test(name)) {
      errors.push(`${label} needs a name.`);
    } else if (name.length > SET_COMPONENT_NAME_MAX) {
      errors.push(`${label} name must be at most ${SET_COMPONENT_NAME_MAX} characters.`);
    }

    const qty = raw.qty;
    if (typeof qty !== "number" || !Number.isInteger(qty) || qty < 1 || qty > SET_MAX_COMPONENT_QTY) {
      errors.push(`${label} quantity must be a whole number from 1 to ${SET_MAX_COMPONENT_QTY}.`);
    }

    let description: string | undefined;
    if (raw.description !== undefined) {
      if (typeof raw.description !== "string") {
        errors.push(`${label} description must be text.`);
      } else {
        const d = raw.description.trim();
        if (FORBIDDEN_TEXT.test(raw.description)) {
          errors.push(`${label} description contains invisible or control characters that aren't allowed.`);
        } else if (d.length > SET_COMPONENT_DESCRIPTION_MAX) {
          errors.push(`${label} description must be at most ${SET_COMPONENT_DESCRIPTION_MAX} characters.`);
        } else if (d.length > 0 && !HAS_VISIBLE.test(d)) {
          errors.push(`${label} description must contain visible text.`);
        } else if (d.length > 0) {
          description = d;
        }
      }
    }

    // Stage 5A: a new or changed list declares hsn + gstRate on every item
    // (comboTax.checkItemTax — the shared GST rate list, provisional HSN
    // lengths). The client's taxClassificationStatus is never read.
    let tax: ComboItemTax | null = null;
    if (mode === "input") {
      const t = checkItemTax(raw, label);
      errors.push(...t.errors);
      tax = t.tax;
    }

    if (name && typeof qty === "number") {
      const item: CheckedItem = itemId !== undefined ? { itemId, name, qty } : { name, qty };
      if (description !== undefined) item.description = description;
      if (tax) {
        item.hsn = tax.hsn;
        item.gstRate = tax.gstRate;
      }
      value.push(item);
    }
  });

  if (errors.length > 0) return { ok: false, errors };
  if (setPieceCount(value) < SET_MIN_TOTAL_PIECES) {
    return { ok: false, errors: [`A Combo must contain at least ${SET_MIN_TOTAL_PIECES} pieces in total.`] };
  }
  return { ok: true, value };
}

const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);

// ---------------------------------------------------------------------------
// TEMPORARY Combo category restriction (Stage 2 business decision).
//
// A Combo ("set") may not be listed in these top-level categories until
// Stage 5 establishes the correct GST treatment for mixed-rate combinations
// (a Combo carries ONE product-level GST rate and HSN; grocery items in one
// pack may attract different rates). This is a business safety restriction,
// NOT a tax rule: no GST rate or HSN is inferred from the category. Single
// products in these categories are unaffected.
// ---------------------------------------------------------------------------
export const COMBO_BLOCKED_CATEGORY_IDS = ["GROCERY"] as const;

export const COMBO_CATEGORY_BLOCKED_MESSAGE =
  "Combo Products can't be listed in the Grocery category yet. Please list these items as Single Products.";

/** Whether a Combo may not use this top-level category id (case/space-insensitive). */
export function comboCategoryBlocked(categoryId: unknown): boolean {
  if (typeof categoryId !== "string") return false;
  const id = categoryId.trim().toUpperCase();
  return (COMBO_BLOCKED_CATEGORY_IDS as readonly string[]).includes(id);
}

const comboCategoryRefusal = () => ({
  ok: false as const,
  status: 400,
  error: COMBO_CATEGORY_BLOCKED_MESSAGE,
  code: "COMBO_CATEGORY_NOT_AVAILABLE",
});

/** An item's declaration keyed by its (minted or existing) id — what goes to productTaxPrivate. */
export type KeyedItemTax = { itemId: string } & ComboItemTax;

/**
 * Split a validated input list into the PUBLIC contents (itemId, name, qty,
 * description — every item gets an id, new ones freshly minted) and the
 * PRIVATE per-item declarations keyed by that id.
 */
export function splitComboInput(
  items: readonly SetComponentInput[],
  mint: () => string = mintComboItemId
): { setContents: SetComponent[]; itemTax: KeyedItemTax[] } {
  const setContents: SetComponent[] = [];
  const itemTax: KeyedItemTax[] = [];
  for (const it of items) {
    const itemId = it.itemId ?? mint();
    setContents.push(publicItemOf({ itemId, name: it.name, qty: it.qty, ...(it.description !== undefined ? { description: it.description } : {}) }));
    itemTax.push({ itemId, hsn: it.hsn, gstRate: it.gstRate });
  }
  return { setContents, itemTax };
}

export type ListingCreateResult =
  | { ok: true; listingType: ListingType; setContents?: SetComponent[]; itemTax?: KeyedItemTax[] }
  | { ok: false; status: number; error: string; errors?: string[]; code?: string };

/**
 * The listing type and set contents of a NEW product, from the create body.
 * A single product (listingType absent or "single") may not carry setContents;
 * a set must carry valid contents. Whether sets may be created at all is the
 * caller's feature-flag decision.
 */
export function validateListingForCreate(input: Record<string, unknown>): ListingCreateResult {
  const rawType = has(input, "listingType") ? input.listingType : undefined;
  if (rawType !== undefined && !(LISTING_TYPES as readonly unknown[]).includes(rawType)) {
    return { ok: false, status: 400, error: "Invalid listing type.", code: "INVALID_LISTING_TYPE" };
  }
  const listingType: ListingType = rawType === "set" ? "set" : "single";
  const hasContents = has(input, "setContents") && input.setContents !== undefined;

  if (listingType === "single") {
    if (hasContents) {
      return { ok: false, status: 400, error: "Only a Combo Product can list Combo contents.", code: "SET_CONTENTS_NOT_ALLOWED" };
    }
    return { ok: true, listingType };
  }

  // Temporary: no Combo in a blocked category (see COMBO_BLOCKED_CATEGORY_IDS).
  if (comboCategoryBlocked(input.categoryId)) return comboCategoryRefusal();

  if (!hasContents) {
    return { ok: false, status: 400, error: "A Combo Product must list the items it contains.", code: "SET_CONTENTS_REQUIRED" };
  }
  // Stage 5A: every item declares hsn + gstRate; a new Combo has no stored
  // ids, so a client-sent itemId is refused.
  const contents = validateSetContentsInput(input.setContents, new Set());
  if (!contents.ok) {
    return { ok: false, status: 400, error: contents.errors.join("\n"), errors: contents.errors, code: "INVALID_SET_CONTENTS" };
  }
  const split = splitComboInput(contents.value);
  return { ok: true, listingType, setContents: split.setContents, itemTax: split.itemTax };
}

export type ListingUpdateResult =
  | { ok: true; setContents?: SetComponent[]; itemTax?: KeyedItemTax[] }
  | { ok: false; status: number; error: string; errors?: string[]; code?: string };

/** An item list projected onto its PUBLIC keys, raw (for the unchanged-contents comparison). */
function publicProjection(list: unknown): unknown {
  if (!Array.isArray(list)) return list;
  return list.map((e) => {
    if (!isPlainObject(e)) return e;
    const out: Record<string, unknown> = {};
    for (const k of COMPONENT_KEYS) if (has(e, k)) out[k] = e[k];
    return out;
  });
}

/**
 * Whether the declarations sent with an item list equal what is stored (L1:
 * HSN compared after normalizeHsn). An item without an itemId sending no
 * declaration matches "nothing stored" (an untouched pre-Stage-5A item).
 */
function itemDeclarationsUnchanged(list: unknown, stored: ProductTaxPrivate<unknown> | null): boolean {
  if (!Array.isArray(list)) return false;
  return list.every((e) => {
    if (!isPlainObject(e)) return false;
    const id = typeof e.itemId === "string" ? e.itemId : "";
    const old = id && stored ? stored.items[id] : undefined;
    if (!old) return e.hsn === undefined && e.gstRate === undefined;
    return normalizeHsn(e.hsn) === old.hsn && e.gstRate === old.gstRate;
  });
}

/**
 * The set fields of an EDIT, judged against the stored product. listingType
 * may be re-sent only unchanged (it is never written by an edit). setContents
 * re-sent EXACTLY as stored (compared with stableStringify, so map key order
 * does not matter) is not an edit: it is accepted without re-validation and
 * nothing is written, so contents stored before a validation rule existed (or
 * written by an admin) can never block an ordinary stock or price edit. Any
 * CHANGED setContents may be sent only for a set and is fully validated.
 * `setContents` in the result is the normalised value to store, present only
 * when the contents actually changed.
 */
export function validateListingForUpdate(
  existing: Record<string, unknown>,
  input: Record<string, unknown>,
  /** Stage 5A: the Combo's stored private record (productTaxPrivate), or null. */
  storedTax: ProductTaxPrivate<unknown> | null = null
): ListingUpdateResult {
  const current = listingTypeOf(existing);
  if (has(input, "listingType") && input.listingType !== undefined) {
    const sent = input.listingType;
    if (!(LISTING_TYPES as readonly unknown[]).includes(sent)) {
      return { ok: false, status: 400, error: "Invalid listing type.", code: "INVALID_LISTING_TYPE" };
    }
    if (sent !== current) {
      return {
        ok: false,
        status: 403,
        error: "A product's listing type can't be changed after it is created. Create a new listing instead.",
        code: "LISTING_TYPE_LOCKED",
      };
    }
  }

  // Temporary: a Combo may not be MOVED into a blocked category (see
  // COMBO_BLOCKED_CATEGORY_IDS). Only an actual change is refused, so an edit
  // that re-sends the stored category is judged like any other edit.
  if (
    current === "set" &&
    has(input, "categoryId") &&
    input.categoryId !== undefined &&
    input.categoryId !== existing.categoryId &&
    comboCategoryBlocked(input.categoryId)
  ) {
    return comboCategoryRefusal();
  }

  if (!has(input, "setContents") || input.setContents === undefined) return { ok: true };
  if (current !== "set") {
    if (has(existing, "setContents") && stableStringify(input.setContents) === stableStringify(existing.setContents)) {
      return { ok: true }; // unchanged — not an edit
    }
    return { ok: false, status: 400, error: "Only a Combo Product can list Combo contents.", code: "SET_CONTENTS_NOT_ALLOWED" };
  }
  // Unchanged — not an edit (nothing re-validated, nothing written, stored
  // statuses kept): the PUBLIC part equals the stored contents exactly, and
  // every item's declaration equals what is stored privately (L1: HSN
  // compared after trimming the ASCII spaces at its ends).
  if (
    has(existing, "setContents") &&
    stableStringify(publicProjection(input.setContents)) === stableStringify(existing.setContents) &&
    itemDeclarationsUnchanged(input.setContents, storedTax)
  ) {
    return { ok: true };
  }
  // Changed: the whole list is validated as input (every item declares hsn +
  // gstRate — M5: each item still missing one is named), ids are checked
  // against THIS Combo's stored ids, and new items get fresh ids.
  const contents = validateSetContentsInput(input.setContents, storedItemIdsOf(existing.setContents));
  if (!contents.ok) {
    return { ok: false, status: 400, error: contents.errors.join("\n"), errors: contents.errors, code: "INVALID_SET_CONTENTS" };
  }
  const split = splitComboInput(contents.value);
  return { ok: true, setContents: split.setContents, itemTax: split.itemTax };
}

// ---------------------------------------------------------------------------
// ORDER SNAPSHOTS (P2)
//
// What an order line records about a set, so the order keeps exactly what the
// customer bought even if the product is edited or deleted later. Built ONLY
// from the product document the server itself read — never from anything in
// the request, the cart document or a client-written field.
//
//   single product  -> no fields at all (the line is exactly as before; a
//                      stray setContents on a non-set product is ignored)
//   valid set       -> { listingType: "set", setContents: <cleaned copy> }
//   invalid set     -> refused: a product marked "set" whose stored contents
//                      are missing or fail validateSetContents (an admin
//                      write, or data from before a validation rule) is not
//                      orderable — the caller refuses the order (409) before
//                      any order, stock, intent or payment write.
// ---------------------------------------------------------------------------

export type SetOrderSnapshot = { listingType: "set"; setContents: SetComponent[] };

export type SetSnapshotResult =
  | { ok: true; fields: SetOrderSnapshot | Record<string, never> }
  | { ok: false };

/** Refusal text for a set whose stored contents cannot be snapshotted. */
export const SET_SNAPSHOT_UNAVAILABLE_MESSAGE =
  "One or more products are currently unavailable. Please remove them and try again.";

/** The set fields to copy onto an order line for this SERVER-READ product. */
export function setSnapshotForOrderLine(product: unknown): SetSnapshotResult {
  if (listingTypeOf(product) !== "set") return { ok: true, fields: {} };
  const contents = validateSetContents((product as { setContents?: unknown } | null | undefined)?.setContents);
  if (!contents.ok) return { ok: false };
  // validateSetContents builds fresh objects, so the snapshot shares nothing
  // with the product document it was read from. Stage 5A: an order line keeps
  // the Stage 4 shape { name, qty, description? } — the item id stays on the
  // product, and no tax declaration is ever part of the public contents.
  return {
    ok: true,
    fields: {
      listingType: "set",
      setContents: contents.value.map((c) => (c.description !== undefined ? { name: c.name, qty: c.qty, description: c.description } : { name: c.name, qty: c.qty })),
    },
  };
}

/** One purchased Combo item with its opaque id (null for an item stored before Stage 5A). */
export type ComboPurchaseItem = { itemId: string | null; name: string; qty: number };

/**
 * The items of a SERVER-READ Combo with their opaque item ids, from the SAME
 * validation setSnapshotForOrderLine uses on the same read — so entry k here
 * is the item at position k of that read's public order-line contents. For
 * the admin-only order-time snapshot only (lib/products/comboTax.ts
 * orderComboItemsLineOf); never copied onto a public order line. null for a
 * single product or unsnapshottable contents.
 */
export function comboPurchaseItemsOf(product: unknown): ComboPurchaseItem[] | null {
  if (listingTypeOf(product) !== "set") return null;
  const contents = validateSetContents((product as { setContents?: unknown } | null | undefined)?.setContents);
  if (!contents.ok) return null;
  return contents.value.map((c) => ({ itemId: c.itemId ?? null, name: c.name, qty: c.qty }));
}

/**
 * A fresh copy of snapshot fields for ONE order line ({} for a single
 * product), so lines never share arrays or entries with each other.
 */
export function copySetSnapshot(
  fields: SetOrderSnapshot | Record<string, never> | undefined
): SetOrderSnapshot | Record<string, never> {
  if (!fields || (fields as { listingType?: unknown }).listingType !== "set") return {};
  const f = fields as SetOrderSnapshot;
  return { listingType: "set", setContents: f.setContents.map((c) => ({ ...c })) };
}

/**
 * A stable comparison key for the set fields of an order line or snapshot:
 * "" for a single-product line, otherwise the key-order-independent JSON of
 * { listingType, setContents }. Used to prove that the product read inside an
 * order transaction still yields the SAME snapshot the line was priced with.
 */
export function setSnapshotKey(line: unknown): string {
  const l = (line ?? {}) as { listingType?: unknown; setContents?: unknown };
  if (l.listingType !== "set") return "";
  return stableStringify({ listingType: "set", setContents: l.setContents });
}

// ---------------------------------------------------------------------------
// ORDER-TIME Rs 499 MINIMUM — Combo lines only (Stage 4 business decision).
//
// A Combo order line's unit price (the complete Combo price, or its selected
// variant's price) must be at least MIN_SELLING_PRICE, the same floor the
// seller routes enforce on create / update. Checked on the SERVER-priced line
// (never a client price), before any order, stock, intent, points or Razorpay
// write. Single-product lines are NOT checked here, so legacy single listings
// keep ordering exactly as before. Delivery, coupons and points never count:
// this reads the line's own unit price only.
// ---------------------------------------------------------------------------
export const COMBO_PRICE_BELOW_MINIMUM_MESSAGE =
  "A Combo in your cart can't be ordered right now. Please remove it from your cart and try again.";

/** True for a Combo order line whose server-computed unit price is below the minimum. */
export function comboLineBelowMinimum(line: unknown): boolean {
  const l = (line ?? {}) as { listingType?: unknown; price?: unknown };
  if (l.listingType !== "set") return false;
  return !(typeof l.price === "number" && Number.isFinite(l.price) && l.price >= MIN_SELLING_PRICE);
}
