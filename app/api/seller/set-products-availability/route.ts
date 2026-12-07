import { verifyRequestUser } from "@/lib/serverAuth";
import { sellerEmailNotVerified } from "@/lib/sellerEmailVerification";
import { setProductsEnabled } from "@/lib/products/setProductsFlag";

// ---------------------------------------------------------------------------
// GET /api/seller/set-products-availability -> { enabled: boolean }
//
// Whether Set / Combo product CREATION is switched on
// (lib/products/setProductsFlag.ts, server-only and OFF by default), so the
// seller product form offers the "Set" option only when the server would
// accept one. Display only: app/api/seller/create-product enforces the switch
// itself on every request, whatever this returned.
//
// Signed-in callers only. Returns nothing but the one boolean — not the
// purchase gate, no seller or product data, no environment details.
// ---------------------------------------------------------------------------

export async function GET(request: Request) {
  const requester = await verifyRequestUser(request);
  if (!requester) {
    return Response.json({ error: "Please sign in." }, { status: 401 });
  }
  // Seller routes require a server-verified email (lib/sellerEmailVerification.ts).
  const unverified = sellerEmailNotVerified(requester);
  if (unverified) return unverified;
  return Response.json(
    { enabled: setProductsEnabled() },
    { headers: { "Cache-Control": "no-store" } }
  );
}
