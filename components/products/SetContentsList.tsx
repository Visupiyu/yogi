// Combo products (stored listingType "set") — read-only list of what a Combo
// contains, for the admin
// moderation card and the seller's own product screens (P3). Display only:
// every value is rendered as React text (escaped), never as HTML. Built from
// lib/products/setContentsForm.ts setDisplayOf, which tolerates any stored
// shape, so admin-written or malformed data shows a warning instead of
// breaking the page. Not used on any customer-facing page (that is P4).

import type { SetDisplay } from "@/lib/products/setContentsForm";

export default function SetContentsList({ display, compact = false }: { display: SetDisplay; compact?: boolean }) {
  if (!display.isSet) return null;
  return (
    <div className={compact ? "text-xs" : "text-sm"}>
      {display.invalid ? (
        <p className="mb-1 rounded bg-red-50 px-2 py-1 text-red-700">
          This Combo&apos;s contents are missing or invalid. Edit the Combo and correct its items.
        </p>
      ) : null}
      {display.entries.length === 0 ? (
        <p className="text-gray-500">No items listed.</p>
      ) : (
        <ul className="space-y-1">
          {display.entries.map((entry, index) => (
            <li key={index} className="break-words">
              <span className="font-medium text-gray-900">{entry.name}</span>
              <span className="text-gray-600"> × {entry.qty}</span>
              {entry.description ? <span className="block text-gray-500">{entry.description}</span> : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
