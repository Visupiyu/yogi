// ==========================================
// YOMICO Marketplace
// lib/products/setContentsForm.ts
// ==========================================
//
// Set / Combo products — the seller FORM and the admin/seller DISPLAY side of
// lib/products/setContents.ts (P3). Pure and dependency-free (apart from that
// file and stableStringify), so the exact logic the seller form and the admin
// card run is unit-tested in Node.
//
// No validation rule lives here. The form's pre-submit check calls the SAME
// validateSetContents the server applies, so the seller sees exactly the
// server's messages before any image is uploaded — and the server remains the
// authority (app/api/seller/create-product, app/api/seller/update-product).
//
// Editor rows hold what the seller is typing: qty is a string (an <input>'s
// value), and nothing is trimmed until submit — the server normalises.

import { stableStringify } from "./sellerProductFields";
import { GST_RATE_OPTIONS } from "../tax/gstRates";
import {
  SET_COMPONENT_DESCRIPTION_MAX,
  SET_COMPONENT_NAME_MAX,
  SET_MAX_COMPONENT_QTY,
  SET_MAX_ENTRIES,
  SET_MIN_TOTAL_PIECES,
  listingTypeOf,
  storedItemIdsOf,
  validateSetContents,
  validateSetContentsInput,
  type ListingType,
  type SetComponent,
} from "./setContents";

/**
 * One editor row. Stage 5A: `itemId` is the stored item's opaque identity
 * (kept, never shown, never typed — absent on a new row); `hsn` / `gstRate`
 * are the seller's declaration as typed (gstRate is the selected option's
 * text). The server-owned classification status is never part of a row.
 */
export type SetContentsRow = {
  itemId?: string;
  name: string;
  qty: string;
  description: string;
  hsn?: string;
  gstRate?: string;
};

/** The limits the editor shows — the same constants the validator enforces. */
export const SET_FORM_LIMITS = {
  maxEntries: SET_MAX_ENTRIES,
  minTotalPieces: SET_MIN_TOTAL_PIECES,
  maxQty: SET_MAX_COMPONENT_QTY,
  nameMax: SET_COMPONENT_NAME_MAX,
  descriptionMax: SET_COMPONENT_DESCRIPTION_MAX,
  /** The shared (provisional) GST rate list, lib/tax/gstRates.ts. */
  gstRates: GST_RATE_OPTIONS,
} as const;

export function emptySetRow(): SetContentsRow {
  return { name: "", qty: "1", description: "", hsn: "", gstRate: "" };
}

/**
 * Editor rows for stored contents (an edit form) — for a Combo, the seller's
 * own view with its private declarations merged back in (lib/products/
 * comboTax.ts comboEditorView). Anything malformed becomes text the seller
 * can see and fix.
 */
export function setContentsToRows(stored: unknown): SetContentsRow[] {
  if (!Array.isArray(stored)) return [];
  return stored.map((entry) => {
    const e = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    const row: SetContentsRow = {
      name: typeof e.name === "string" ? e.name : "",
      qty: typeof e.qty === "number" && Number.isFinite(e.qty) ? String(e.qty) : typeof e.qty === "string" ? e.qty : "",
      description: typeof e.description === "string" ? e.description : "",
      hsn: typeof e.hsn === "string" ? e.hsn : "",
      gstRate: typeof e.gstRate === "number" && Number.isFinite(e.gstRate) ? String(e.gstRate) : "",
    };
    if (typeof e.itemId === "string") row.itemId = e.itemId;
    return row;
  });
}

/**
 * The API payload for editor rows. A quantity or GST rate typed as digits
 * becomes a number; anything else is passed through unchanged so the
 * validator — not this function — reports it. An empty description, HSN or
 * GST rate is omitted (the validator then says it is needed). A stored row
 * keeps its itemId, so its declaration can never move to another item.
 */
export function rowsToSetContents(rows: readonly SetContentsRow[]): unknown[] {
  return rows.map((row) => {
    const qtyText = typeof row.qty === "string" ? row.qty.trim() : "";
    const qty: unknown = /^\d+$/.test(qtyText) ? Number(qtyText) : row.qty;
    const out: Record<string, unknown> = {};
    if (typeof row.itemId === "string" && row.itemId) out.itemId = row.itemId;
    out.name = row.name;
    out.qty = qty;
    if (typeof row.description === "string" && row.description.trim() !== "") out.description = row.description;
    if (typeof row.hsn === "string" && row.hsn.trim() !== "") out.hsn = row.hsn;
    const rateText = typeof row.gstRate === "string" ? row.gstRate.trim() : "";
    if (rateText !== "") out.gstRate = /^\d+$/.test(rateText) ? Number(rateText) : row.gstRate;
    return out;
  });
}

/** Total pieces the rows add up to (whole-number quantities only), for the live label. */
export function rowsPieceCount(rows: readonly SetContentsRow[]): number {
  return rows.reduce((sum, row) => {
    const t = typeof row.qty === "string" ? row.qty.trim() : "";
    return /^\d+$/.test(t) ? sum + Number(t) : sum;
  }, 0);
}

/** A row with every optional key filled, so "untouched" compares regardless of which keys a row object carries. */
const rowKey = (r: SetContentsRow) => ({
  itemId: r.itemId ?? "",
  name: r.name,
  qty: r.qty,
  description: r.description,
  hsn: r.hsn ?? "",
  gstRate: r.gstRate ?? "",
});

export type SetSubmitResult =
  | { ok: true; setContents: unknown }
  | { ok: false; errors: string[] };

/**
 * What the form sends as setContents on submit.
 *
 *   - rows unchanged from the STORED contents (an edit that did not touch
 *     them): the stored value, verbatim and NOT re-validated — exactly the
 *     server's unchanged-contents rule (P1), so contents stored before a
 *     validation rule existed never block an ordinary stock or price edit;
 *   - otherwise: the rows as a payload, checked with the server's own
 *     validateSetContentsInput (Stage 5A: an HSN code and GST rate on every
 *     item; item ids only from this Combo) so the seller sees its messages
 *     before upload.
 */
export function setContentsForSubmit(rows: readonly SetContentsRow[], stored?: unknown): SetSubmitResult {
  if (stored !== undefined && stableStringify(rows.map(rowKey)) === stableStringify(setContentsToRows(stored).map(rowKey))) {
    return { ok: true, setContents: stored };
  }
  const payload = rowsToSetContents(rows);
  const check = validateSetContentsInput(payload, storedItemIdsOf(stored));
  if (!check.ok) return { ok: false, errors: check.errors };
  return { ok: true, setContents: payload };
}

/**
 * The product payload with the listing fields applied: a set carries
 * listingType "set" and its contents; a single product carries NEITHER key
 * (the server refuses setContents on a single product, even an empty list).
 */
export function applyListingFields<T extends Record<string, unknown>>(
  payload: T,
  listing: { listingType: ListingType; setContents?: unknown }
): T {
  const out: Record<string, unknown> = { ...payload };
  delete out.listingType;
  delete out.setContents;
  if (listing.listingType === "set") {
    out.listingType = "set";
    out.setContents = listing.setContents;
  }
  return out as T;
}

// ---------------------------------------------------------------------------
// Display (admin moderation card, seller list / view)
// ---------------------------------------------------------------------------

export type SetDisplayEntry = { name: string; qty: string; description: string };

export type SetDisplay = {
  isSet: boolean;
  entries: SetDisplayEntry[];
  /** Pieces in the stored contents when they are valid, else null. */
  pieceCount: number | null;
  /** True when the stored contents fail validation (shown as a warning). */
  invalid: boolean;
  /** True when the product is waiting for review because its contents changed. */
  contentsChanged: boolean;
};

const clip = (v: string, n: number) => (v.length > n ? `${v.slice(0, n)}…` : v);

/**
 * What a set listing contains, as plain display text, from a stored product
 * (any shape — admin-written or malformed data never throws). Rendered as
 * React text only; never as HTML.
 */
export function setDisplayOf(product: unknown): SetDisplay {
  const p = (product ?? {}) as { setContents?: unknown; reReviewFields?: unknown };
  const isSet = listingTypeOf(product) === "set";
  if (!isSet) return { isSet: false, entries: [], pieceCount: null, invalid: false, contentsChanged: false };

  const raw = Array.isArray(p.setContents) ? p.setContents : [];
  const entries = raw.slice(0, 50).map((entry) => {
    const e = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
    return {
      name: typeof e.name === "string" && e.name.trim() ? clip(e.name.trim(), 200) : "(no name)",
      qty: typeof e.qty === "number" && Number.isFinite(e.qty) ? String(e.qty) : "?",
      description: typeof e.description === "string" ? clip(e.description.trim(), 400) : "",
    };
  });
  const check = validateSetContents(p.setContents);
  const contentsChanged = Array.isArray(p.reReviewFields) && p.reReviewFields.includes("setContents");
  return {
    isSet: true,
    entries,
    pieceCount: check.ok ? check.value.reduce((s: number, c: SetComponent) => s + c.qty, 0) : null,
    invalid: !check.ok,
    contentsChanged,
  };
}

/** "Combo · 3 pieces" / "Combo · contents need attention" — the badge text (stored listingType "set"). */
export function setBadgeLabel(display: SetDisplay): string {
  if (!display.isSet) return "";
  if (display.invalid || display.pieceCount === null) return "Combo · contents need attention";
  return `Combo · ${display.pieceCount} ${display.pieceCount === 1 ? "piece" : "pieces"}`;
}
