// Combo order lines (stored listingType "set"): what one Combo on this ORDER contained — read
// ONLY from the immutable snapshot copied onto the line when it was ordered
// (P2: line.listingType / line.setContents). Never fetched from the product as
// it is today, so a later edit or deletion of the product cannot change what an
// old order shows. Plain React text (escaped); renders nothing for a
// single-product line, so those lines are unchanged.

import { setBadgeText, setPresentationOf } from "@/lib/storefront/setPresentation";

export default function OrderLineSetContents({ line }: { line: unknown }) {
  const set = setPresentationOf(line);
  if (!set.isSet) return null;
  return (
    <div className="mt-2 rounded-xl border border-indigo-100 bg-indigo-50 p-3 text-sm">
      <p className="font-semibold text-indigo-800">{setBadgeText(set)} — each Combo contains:</p>
      {set.contentsUnavailable ? (
        <p className="mt-1 text-gray-600">The list of items for this Combo was not recorded.</p>
      ) : (
        <ul className="mt-1 space-y-0.5 text-gray-700">
          {set.entries.map((entry, index) => (
            <li key={index} className="break-words">
              {entry.name} × {entry.qty}
              {entry.description ? <span className="text-gray-500"> — {entry.description}</span> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
