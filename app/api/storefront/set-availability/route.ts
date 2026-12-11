import { setPurchasesEnabled } from "@/lib/products/setPurchaseGate";

// ---------------------------------------------------------------------------
// GET /api/storefront/set-availability -> { purchasable: boolean }
//
// Public, read-only. Reports the server-side Set purchase gate
// (lib/products/setPurchaseGate.ts, YOMICO_SET_PRODUCTS_PURCHASABLE, OFF by
// default) so BROWSER storefront surfaces can apply the same visibility as the
// server (lib/products/visibility.ts isProductVisible's `setPurchasable`
// option). The server environment stays the only source of truth: this route
// just reads it, and every order path re-checks it server-side.
//
// Returns exactly one boolean — no configuration, environment, vendor or
// product data. Not cached, so turning the gate off takes effect at once.
// ---------------------------------------------------------------------------

export async function GET() {
  return Response.json(
    { purchasable: setPurchasesEnabled() },
    { headers: { "Cache-Control": "no-store" } }
  );
}
