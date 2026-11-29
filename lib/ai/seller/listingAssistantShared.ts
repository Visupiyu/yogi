// ==========================================
// YOMICO AI Engine — Seller AI: Product Listing Assistant (shared)
// ==========================================
//
// Browser-safe half of the AI Listing Assistant: the request the product
// form may send, the prompt, and the clean-up applied to whatever the model
// returns. The model call itself is server-only (listingAssistant.ts ->
// lib/ai/client.ts, the existing Gemini client).
//
// What the assistant may use: ONLY the listing facts the seller entered —
// product name, brand, model, category name, their own description and the
// features they type. Never price, MRP, stock, SKU, GST, images, variants,
// identity or any customer / order data: those are not part of the request
// shape at all, so they can never reach the model.
//
// What it may produce: copy for title, short title, short description,
// detailed description and highlights — text only. The page applies a
// field only when the seller chooses to, into the form; nothing is saved
// or submitted by the assistant.
//
// Invented facts: the prompt forbids them, and sanitizeListingOutput drops
// any sentence / highlight claiming a warranty, certification, country of
// origin or a measurement (with units) that the seller's input does not
// mention — a deterministic backstop to the model's instructions.

export const LISTING_LIMITS = {
  title: 200,
  brand: 100,
  model: 100,
  category: 200,
  description: 5000,
  features: 10,
  feature: 200,
} as const;

/** Output limits — the product form's own (lib/products/bulkUpload.ts row rules). */
export const OUTPUT_LIMITS = {
  title: 150,
  shortTitle: 80,
  shortDescription: 300,
  description: 3000,
  highlights: 6,
  highlight: 150,
} as const;

export type ListingInput = {
  title: string;
  brand: string;
  model: string;
  category: string;
  description: string;
  features: string[];
};

export type ListingOutput = {
  title: string;
  shortTitle: string;
  shortDescription: string;
  description: string;
  highlights: string[];
};

const text = (v: unknown, max: number) =>
  typeof v === "string" ? v.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max) : "";

/**
 * The request body, reduced to the listing facts the assistant may use.
 * Any other key (price, stock, sku, images, vendorId, …) is ignored — it is
 * never read, so it can never be sent to the model.
 */
export function buildListingInput(body: unknown): { ok: true; input: ListingInput } | { ok: false; error: string } {
  const b = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
  const rawFeatures = Array.isArray(b.features) ? b.features : typeof b.features === "string" ? b.features.split("\n") : [];
  const input: ListingInput = {
    title: text(b.title, LISTING_LIMITS.title),
    brand: text(b.brand, LISTING_LIMITS.brand),
    model: text(b.model, LISTING_LIMITS.model),
    category: text(b.category, LISTING_LIMITS.category),
    description: text(b.description, LISTING_LIMITS.description),
    features: rawFeatures
      .map((f) => text(f, LISTING_LIMITS.feature).replace(/^[-•*\s]+/, ""))
      .filter(Boolean)
      .slice(0, LISTING_LIMITS.features),
  };
  if (input.title.length < 3) return { ok: false, error: "Enter the product name first (at least 3 characters)." };
  return { ok: true, input };
}

/** Everything the seller provided, as one lower-case string (for the fact check). */
function sourceText(input: ListingInput): string {
  return [input.title, input.brand, input.model, input.category, input.description, ...input.features].join("\n").toLowerCase();
}

export const SYSTEM_PROMPT = `You write product listing copy for sellers on YOMICO, an Indian online marketplace.
Rules — follow every one:
- Use ONLY the facts in the product details you are given. Do not add specifications, materials, dimensions, sizes, weights, capacities, quantities, ingredients, certifications, awards, warranty or guarantee terms, country of origin, compatibility, or any other factual attribute that is not stated.
- If a detail is missing, leave it out or use general, non-factual wording (for example "designed for everyday use"). Never guess.
- Do not mention price, discounts, offers, delivery, stock or YOMICO itself.
- Plain text only: no HTML, no markdown, no emojis, no ALL-CAPS words.
- Write clear, friendly, professional English for Indian shoppers.`;

/** The user prompt: the seller's facts, nothing else. */
export function buildListingPrompt(input: ListingInput): string {
  const line = (label: string, value: string) => `${label}: ${value || "Not provided"}`;
  return [
    "Write listing copy for this product, using only these details:",
    line("Product name", input.title),
    line("Brand", input.brand),
    line("Model", input.model),
    line("Category", input.category),
    line("Seller's description", input.description),
    `Seller-provided features: ${input.features.length ? "\n- " + input.features.join("\n- ") : "Not provided"}`,
  ].join("\n");
}

/** Gemini response schema (subset of OpenAPI) for the five fields. */
export const LISTING_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    title: { type: "string", description: `A clear product title, at most ${OUTPUT_LIMITS.title} characters, built from the product name, brand and model given.` },
    shortTitle: { type: "string", description: `A short title for product cards, at most ${OUTPUT_LIMITS.shortTitle} characters.` },
    shortDescription: { type: "string", description: "One or two sentences summarising the product, using only the details given." },
    description: { type: "string", description: "A detailed description of 2-4 short paragraphs, using only the details given." },
    highlights: { type: "array", items: { type: "string" }, description: "3 to 6 short highlight bullet points, each based on a detail given; fewer if few details were given." },
  },
  required: ["title", "shortTitle", "shortDescription", "description", "highlights"],
};

// ------------------------------------------
// Output clean-up (deterministic)
// ------------------------------------------

type ClaimRule = { label: string; pattern: RegExp; supported: (source: string) => boolean };

// "in" is deliberately not a unit here: "2 in 1" is a common product phrase.
const UNIT = String.raw`(?:mm|cm|m|metres?|meters?|inch(?:es)?|ft|feet|kg|g|grams?|mg|lbs?|ml|l|litres?|liters?|mah|wh|w|watts?|kw|v|volts?|gb|tb|mb|hz|ghz|mp|pcs|pieces?|years?|months?)`;
const MEASUREMENT = new RegExp(String.raw`\b\d+(?:[.,]\d+)?\s*(?:x\s*\d+(?:[.,]\d+)?\s*)*${UNIT}\b`, "gi");

const CLAIM_RULES: ClaimRule[] = [
  {
    label: "warranty",
    pattern: /\b(warrant(y|ies|ied)|guarantee(d|s)?)\b/i,
    supported: (s) => /\b(warrant|guarantee)/.test(s),
  },
  {
    label: "certification",
    pattern: /\b(certifi(ed|cation|cate)s?|iso\s?\d*|bis|fssai|ce\s?marked|isi\s?mark(ed)?|bee\s?star|fda[-\s]?approved|dermatologically tested|clinically (tested|proven))\b/i,
    supported: (s) => /(certif|iso|\bbis\b|fssai|\bce\b|\bisi\b|bee|fda|dermatolog|clinical)/.test(s),
  },
  {
    label: "origin",
    pattern: /\b(made|manufactured|produced|crafted|sourced)\s+in\s+[a-z]+|\b(imported from|origin)\b/i,
    supported: (s) => /(made in|manufactured in|produced in|crafted in|sourced in|imported|origin)/.test(s),
  },
];

/** Each measurement (number + unit) in `t` that the seller did not state. */
function unsupportedMeasurements(t: string, source: string): string[] {
  const compact = source.replace(/\s+/g, "");
  return (t.match(MEASUREMENT) || []).filter((m) => !compact.includes(m.toLowerCase().replace(/\s+/g, "")));
}

/** Why `t` is not supported by the seller's input ([] when it is). */
export function unsupportedClaims(t: string, input: ListingInput): string[] {
  const source = sourceText(input);
  const reasons = CLAIM_RULES.filter((r) => r.pattern.test(t) && !r.supported(source)).map((r) => r.label);
  if (unsupportedMeasurements(t, source).length) reasons.push("measurement");
  return reasons;
}

const plain = (v: unknown) =>
  typeof v === "string"
    ? v
        .replace(/<[^>]*>/g, "")                         // no HTML
        .replace(/\*\*|__|`|^#+\s*/gm, "")               // no markdown emphasis / headings
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
    : "";

/** Cut to `max` characters at a word boundary. */
function clip(t: string, max: number): string {
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const at = cut.lastIndexOf(" ");
  return (at > max * 0.6 ? cut.slice(0, at) : cut).replace(/[\s,;:-]+$/, "");
}

/** Drops each sentence making a claim the seller did not provide. */
function keepSupportedSentences(t: string, input: ListingInput, removed: string[]): string {
  return t
    .split(/\n/)
    .map((para) =>
      (para.match(/[^.!?]+[.!?]*\s*/g) || [])
        .filter((sentence) => {
          const why = unsupportedClaims(sentence, input);
          if (why.length) removed.push(...why);
          return why.length === 0;
        })
        .join("")
        .trim()
    )
    .filter((para, i, all) => para || (i > 0 && all[i - 1]))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export type CleanListing = { output: ListingOutput; removedClaims: string[] };

/**
 * The model's answer, made safe to show: plain text, the form's length
 * limits, and every sentence / highlight / title with a claim the seller did
 * not provide removed (a title falls back to the seller's own product name).
 */
export function sanitizeListingOutput(raw: unknown, input: ListingInput): CleanListing {
  const r = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const removed: string[] = [];
  const safeLine = (v: unknown, max: number, fallback: string) => {
    const t = clip(plain(v).replace(/\n+/g, " "), max);
    const why = unsupportedClaims(t, input);
    if (why.length) { removed.push(...why); return clip(fallback, max); }
    return t || clip(fallback, max);
  };
  const highlights = (Array.isArray(r.highlights) ? r.highlights : [])
    // Strip a list marker only ("- ", "• ", "1. ", "2) ") — never a leading
    // number that is part of the text ("1 litre capacity").
    .map((h) => clip(plain(h).replace(/^\s*(?:[-•*]|\d+[.)])\s+/, "").replace(/\n+/g, " "), OUTPUT_LIMITS.highlight))
    .filter((h) => {
      if (!h) return false;
      const why = unsupportedClaims(h, input);
      if (why.length) removed.push(...why);
      return why.length === 0;
    })
    .filter((h, i, all) => all.findIndex((x) => x.toLowerCase() === h.toLowerCase()) === i)
    .slice(0, OUTPUT_LIMITS.highlights);
  return {
    output: {
      title: safeLine(r.title, OUTPUT_LIMITS.title, input.title),
      shortTitle: safeLine(r.shortTitle, OUTPUT_LIMITS.shortTitle, ""),
      shortDescription: clip(keepSupportedSentences(plain(r.shortDescription), input, removed), OUTPUT_LIMITS.shortDescription),
      description: clip(keepSupportedSentences(plain(r.description), input, removed), OUTPUT_LIMITS.description),
      highlights,
    },
    removedClaims: [...new Set(removed)],
  };
}

// ------------------------------------------
// Applying to the form's existing fields
// ------------------------------------------
//
// The product has title, shortTitle and description fields (no separate
// short-description or highlights field), so the short description becomes
// the description's opening paragraph and the highlights a bullet list
// after it.

export function highlightsBlock(highlights: string[]): string {
  const items = highlights.map((h) => h.trim()).filter(Boolean);
  return items.length ? `Key highlights:\n${items.map((h) => `• ${h}`).join("\n")}` : "";
}

/** The full description from the generated parts. */
export function composeDescription(parts: Pick<ListingOutput, "shortDescription" | "description" | "highlights">): string {
  return [parts.shortDescription.trim(), parts.description.trim(), highlightsBlock(parts.highlights)].filter(Boolean).join("\n\n");
}
