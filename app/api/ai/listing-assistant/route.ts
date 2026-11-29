import { verifyRequestUser } from "@/lib/serverAuth";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { findSellerVendor } from "@/lib/sellerBusinessServer";
import { buildListingInput } from "@/lib/ai/seller/listingAssistantShared";
import { generateListing } from "@/lib/ai/seller/listingAssistant";

// ---------------------------------------------------------------------------
// AI Product Listing Assistant (V1) — POST { title, brand, model, category,
// description, features } -> suggested title, short title, short
// description, description and highlights.
//
// Same gates as the existing seller AI routes (app/api/ai/seller-assistant):
// a verified, APPROVED seller (one vendor record), and a per-seller rate
// limit, because every call is a Gemini request. GEMINI_API_KEY stays
// server-side (lib/ai/client.ts).
//
// Read-only: this route takes no product id and writes nothing but its rate
// limit counter. It returns text; the product form applies a field only when
// the seller chooses to, and the product is saved — through the existing
// create / update routes and their approval rules — only when the seller
// presses Save. Only the listing facts in buildListingInput are read from
// the body; price, stock, SKU, GST, images, variants and identity are never
// read and so never sent to the model.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 20;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export async function POST(request: Request) {
  try {
    const user = await verifyRequestUser(request);
    if (!user) return Response.json({ error: "Please sign in to use the AI Listing Assistant." }, { status: 401 });

    if (!(await isWithinRateLimit("ai-listing-assistant", user.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "You've used the assistant a lot in a short time. Please wait a few minutes and try again." }, { status: 429 });
    }

    const vendor = await findSellerVendor(getAdminDb(), user.uid);
    if (vendor.kind !== "ok" || vendor.data.status !== "Approved") {
      return Response.json({ error: "The AI Listing Assistant is available to approved sellers only." }, { status: 403 });
    }

    const body = await request.json().catch(() => null);
    const checked = buildListingInput(body);
    if (!checked.ok) return Response.json({ error: checked.error }, { status: 400 });

    const { output, removedClaims } = await generateListing(checked.input);
    return Response.json({ ...output, removedClaims });
  } catch (error) {
    // The cause server-side only — provider errors can carry internal details.
    const e = (error && typeof error === "object" ? error : {}) as { code?: unknown; status?: unknown; message?: unknown };
    console.error("AI listing assistant failed:", { code: e.code ?? e.status ?? null, message: String(e.message ?? error).slice(0, 300) });
    return Response.json({ error: "Couldn't generate suggestions right now. Please try again." }, { status: 500 });
  }
}
