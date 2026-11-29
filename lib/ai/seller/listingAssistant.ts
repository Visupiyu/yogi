// ==========================================
// YOMICO AI Engine — Seller AI: Product Listing Assistant (server)
// ==========================================
//
// One structured-JSON call to the existing Gemini client (lib/ai/client.ts —
// same model and key as the other YOMICO AI features) for all five fields,
// then the deterministic clean-up in listingAssistantShared.ts. Server-only:
// imported from app/api/ai/listing-assistant only.

import { generateJSON } from "@/lib/ai/client";
import {
  LISTING_RESPONSE_SCHEMA,
  SYSTEM_PROMPT,
  buildListingPrompt,
  sanitizeListingOutput,
  type CleanListing,
  type ListingInput,
} from "@/lib/ai/seller/listingAssistantShared";

export async function generateListing(input: ListingInput): Promise<CleanListing> {
  const raw = await generateJSON<unknown>({
    systemPrompt: SYSTEM_PROMPT,
    userPrompt: buildListingPrompt(input),
    responseSchema: LISTING_RESPONSE_SCHEMA,
  });
  return sanitizeListingOutput(raw, input);
}
