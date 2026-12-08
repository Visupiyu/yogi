"use client";

// Combo products (stored listingType "set") — the seller's editor for what a
// Combo contains (Stage 2).
// Rows of item name, quantity and optional description. The limits shown are
// the validator's own constants (lib/products/setContentsForm.ts
// SET_FORM_LIMITS); the form checks the rows with the server's
// validateSetContents before submit, and the server re-validates.

// Stage 5A: each item also carries the seller's own HSN code and GST rate.
// They are kept private (seller + admins only — lib/products/comboTax.ts) and
// never shown to customers. The wording never promises a YOMICO review: GST
// classification review is not available yet (COMBO_TAX_RESPONSIBILITY_NOTICE).

import {
  SET_FORM_LIMITS,
  emptySetRow,
  rowsPieceCount,
  type SetContentsRow,
} from "@/lib/products/setContentsForm";
import { COMBO_TAX_RESPONSIBILITY_NOTICE } from "@/lib/products/comboTax";

export default function SetContentsEditor({
  rows,
  onChange,
  showReReviewNote,
}: {
  rows: SetContentsRow[];
  onChange: (rows: SetContentsRow[]) => void;
  /** An approved set: changing its contents sends it back to review. */
  showReReviewNote: boolean;
}) {
  const update = (index: number, patch: Partial<SetContentsRow>) =>
    onChange(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  const remove = (index: number) => onChange(rows.filter((_, i) => i !== index));
  const add = () => onChange([...rows, emptySetRow()]);
  const pieces = rowsPieceCount(rows);

  return (
    <div className="space-y-4">
      <p className="text-sm text-gray-600">
        List every item included in one Combo. Customers buy the complete Combo, never a single item from it:
        the price, variants and stock you enter are for the complete Combo, and selling one Combo reduces only
        this Combo&apos;s stock. Add 1 to {SET_FORM_LIMITS.maxEntries} items, at least{" "}
        {SET_FORM_LIMITS.minTotalPieces} pieces in total, quantity 1 to {SET_FORM_LIMITS.maxQty} each. Your
        photos should show every item in the Combo.
      </p>
      <p className="text-sm text-gray-600">
        For each item, enter its HSN code (4, 6 or 8 digits) and GST rate. Only you and YOMICO can see them;
        customers never do, and they don&apos;t change your Combo&apos;s price or invoice. {COMBO_TAX_RESPONSIBILITY_NOTICE}{" "}
        The accepted HSN lengths and rate options are provisional and may change.
      </p>
      {showReReviewNote ? (
        <p className="rounded-lg bg-yellow-50 p-3 text-sm text-yellow-800">
          This Combo is approved. Changing its items (adding, removing or editing any name, quantity or
          description) or any HSN code or GST rate — an item&apos;s or the Combo&apos;s own — sends it back to
          YOMICO for moderation, and it is hidden from customers until approved again.
        </p>
      ) : null}

      {rows.map((row, index) => (
        <div key={row.itemId ?? `new-${index}`} className="rounded-lg border p-3 sm:p-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_7rem]">
            <label className="block text-sm">
              <span className="font-medium">Item {index + 1} name</span>
              <input
                type="text"
                value={row.name}
                maxLength={SET_FORM_LIMITS.nameMax}
                onChange={(e) => update(index, { name: e.target.value })}
                className="mt-1 w-full rounded-lg border px-3 py-2"
                placeholder="e.g. Kurti"
              />
              <span className="mt-1 block text-xs text-gray-500">
                {row.name.length}/{SET_FORM_LIMITS.nameMax}
              </span>
            </label>
            <label className="block text-sm">
              <span className="font-medium">Quantity</span>
              <input
                type="number"
                inputMode="numeric"
                min={1}
                max={SET_FORM_LIMITS.maxQty}
                step={1}
                value={row.qty}
                onChange={(e) => update(index, { qty: e.target.value })}
                className="mt-1 w-full rounded-lg border px-3 py-2"
              />
            </label>
          </div>
          <label className="mt-3 block text-sm">
            <span className="font-medium">Description (optional)</span>
            <input
              type="text"
              value={row.description}
              maxLength={SET_FORM_LIMITS.descriptionMax}
              onChange={(e) => update(index, { description: e.target.value })}
              className="mt-1 w-full rounded-lg border px-3 py-2"
              placeholder="e.g. Cotton, straight cut"
            />
            <span className="mt-1 block text-xs text-gray-500">
              {row.description.length}/{SET_FORM_LIMITS.descriptionMax}
            </span>
          </label>
          {/* Stage 5A: the seller's own declaration for this item (private). */}
          <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <label className="block text-sm">
              <span className="font-medium">HSN code</span>
              <input
                type="text"
                inputMode="numeric"
                maxLength={8}
                value={row.hsn ?? ""}
                onChange={(e) => update(index, { hsn: e.target.value })}
                className="mt-1 w-full rounded-lg border px-3 py-2"
                placeholder="e.g. 6204"
              />
            </label>
            <label className="block text-sm">
              <span className="font-medium">GST rate</span>
              <select
                value={row.gstRate ?? ""}
                onChange={(e) => update(index, { gstRate: e.target.value })}
                className="mt-1 w-full rounded-lg border px-3 py-2"
              >
                <option value="">Select GST rate</option>
                {SET_FORM_LIMITS.gstRates.map((rate) => (
                  <option key={rate} value={String(rate)}>
                    {rate}%
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="mt-2 text-right">
            <button
              type="button"
              onClick={() => remove(index)}
              className="text-sm font-medium text-red-600 hover:underline"
            >
              Remove item
            </button>
          </div>
        </div>
      ))}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={add}
          disabled={rows.length >= SET_FORM_LIMITS.maxEntries}
          className="rounded-lg border border-blue-600 px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Add item
        </button>
        <span className="text-sm font-medium text-gray-700">
          Combo of {pieces} {pieces === 1 ? "piece" : "pieces"}
        </span>
      </div>
    </div>
  );
}
