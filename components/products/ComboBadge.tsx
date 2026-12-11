// Combo badge for customer product tiles (stored listingType "set").
// Renders nothing for a single product, so single-product tiles are
// unchanged. Text comes from lib/storefront/setPresentation.ts
// comboBadgeLabel and is rendered as React text (escaped), never as HTML.

import { comboBadgeLabel } from "@/lib/storefront/setPresentation";

export default function ComboBadge({ product, className = "" }: { product: unknown; className?: string }) {
  const label = comboBadgeLabel(product);
  if (!label) return null;
  return (
    <span
      className={`mt-1 inline-block rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 ${className}`}
    >
      {label}
    </span>
  );
}
