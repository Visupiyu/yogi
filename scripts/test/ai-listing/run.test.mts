/*
 * Plain-Node test (no network) — AI Listing Assistant rules
 * (lib/ai/seller/listingAssistantShared.ts).
 *
 * Proves: only the listing facts are read from a request (price, MRP, stock,
 * SKU, GST, images, variants, identity, customer data are ignored and never
 * reach the prompt); the prompt states the no-invented-facts rules; the
 * model's answer is cleaned — plain text, the form's lengths, and every
 * sentence / highlight / title claiming a warranty, certification, origin or
 * measurement the seller did not give is removed, while supported ones stay;
 * and applying composes the description from the form's existing fields only.
 *
 * Run: npx tsx scripts/test/ai-listing/run.test.mts
 */
import {
  OUTPUT_LIMITS, SYSTEM_PROMPT, buildListingInput, buildListingPrompt, composeDescription, highlightsBlock,
  sanitizeListingOutput, unsupportedClaims,
} from "../../../lib/ai/seller/listingAssistantShared.ts";

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}

const base = { title: "Steel Water Bottle", brand: "Lumo", model: "SB-1", category: "Kitchen", description: "Keeps drinks cold.", features: ["Leak-proof lid"] };
const input = (over: Record<string, unknown> = {}) => {
  const r = buildListingInput({ ...base, ...over });
  if (!r.ok) throw new Error(r.error);
  return r.input;
};

// ---- request ----
{
  const withSecrets = buildListingInput({
    ...base, price: 799, mrp: 999, sellingPrice: 749, stock: 10, sku: "SECRET-SKU-9", gstRate: 18, hsn: "7323",
    images: ["https://x/secret.jpg"], variants: [{ id: "v1" }], vendorId: "seller_uid_secret", email: "seller@private.example",
    customerPhone: "9898989898", orderId: "ORDER-SECRET",
  });
  const prompt = withSecrets.ok ? buildListingPrompt(withSecrets.input) : "";
  check("Q1 only listing facts are read: the input has exactly title, brand, model, category, description, features",
    withSecrets.ok && Object.keys(withSecrets.input).sort().join() === "brand,category,description,features,model,title");
  check("Q2 price, MRP, stock, SKU, GST, HSN, images, variants, seller id, email, customer phone and order id never reach the prompt",
    ["799", "999", "749", "SECRET-SKU-9", "7323", "secret.jpg", "seller_uid_secret", "seller@private.example", "9898989898", "ORDER-SECRET", "v1"].every((s) => !prompt.includes(s)),
    prompt);
  check("Q3 the prompt carries the seller's facts and marks missing ones", prompt.includes("Steel Water Bottle") && prompt.includes("Leak-proof lid") &&
    buildListingPrompt(input({ model: "" })).includes("Model: Not provided"));
  check("Q4 the product name is required (at least 3 characters)", !buildListingInput({ title: "ab" }).ok && !buildListingInput(null).ok && !buildListingInput([]).ok);
  const big = buildListingInput({ ...base, title: "x".repeat(500), description: "d".repeat(9000), features: Array.from({ length: 30 }, (_, i) => `f${i}`) });
  check("Q5 limits: title 200, description 5000, at most 10 features", big.ok && big.input.title.length === 200 && big.input.description.length === 5000 && big.input.features.length === 10);
  const typed = buildListingInput({ ...base, features: "- Leak-proof lid\n• BPA free\n\n", title: { $ne: "" } });
  check("Q6 features as text lines are split and de-bulleted; non-text values are dropped (an object title is refused)",
    !typed.ok && (() => { const r = buildListingInput({ ...base, features: "- Leak-proof lid\n• BPA free\n" }); return r.ok && r.input.features.join("|") === "Leak-proof lid|BPA free"; })());
  check("Q7 the system prompt forbids invented facts and price / offers / YOMICO", /Use ONLY the facts/.test(SYSTEM_PROMPT) && /warranty/.test(SYSTEM_PROMPT) && /country of origin/.test(SYSTEM_PROMPT) && /price/.test(SYSTEM_PROMPT));
}

// ---- invented facts ----
{
  const i = input();
  check("F1 unsupported warranty, certification, origin and measurement claims are detected",
    unsupportedClaims("Comes with a 1 year warranty.", i).includes("warranty") &&
    unsupportedClaims("ISO certified quality.", i).includes("certification") &&
    unsupportedClaims("Made in India.", i).includes("origin") &&
    unsupportedClaims("Holds 750 ml of water.", i).includes("measurement"));
  check("F2 claims the seller DID provide are kept",
    unsupportedClaims("Holds 750 ml.", input({ features: ["750 ml capacity"] })).length === 0 &&
    unsupportedClaims("Backed by a 1 year warranty.", input({ description: "1 year warranty" })).length === 0 &&
    unsupportedClaims("Made in India.", input({ description: "Made in India" })).length === 0);
  check("F3 ordinary wording is not flagged ('2 in 1', 'original', 'everyday use')",
    ["A handy 2 in 1 design.", "An original design.", "Designed for everyday use."].every((t) => unsupportedClaims(t, i).length === 0));

  const { output, removedClaims } = sanitizeListingOutput({
    title: "Lumo SB-1 Steel Water Bottle 750 ml",
    shortTitle: "Lumo Steel Bottle",
    shortDescription: "A steel bottle for everyday use. Made in India.",
    description: "Keeps your drinks cold.\n\nIt has a leak-proof lid. Comes with a 2 year warranty. BIS certified.",
    highlights: ["Leak-proof lid", "1 litre capacity", "leak-proof lid", "Keeps drinks cold", "ISO certified"],
  }, i);
  check("F4 the cleaned answer: unsupported sentences / highlights removed, supported ones kept",
    output.shortDescription === "A steel bottle for everyday use." &&
    output.description === "Keeps your drinks cold.\n\nIt has a leak-proof lid." &&
    output.highlights.join("|") === "Leak-proof lid|Keeps drinks cold", JSON.stringify(output));
  check("F5 a title with an invented measurement falls back to the seller's own product name", output.title === "Steel Water Bottle" && output.shortTitle === "Lumo Steel Bottle");
  check("F6 the removed claim kinds are reported to the seller", ["warranty", "certification", "origin", "measurement"].every((k) => removedClaims.includes(k)), removedClaims.join());
}

// ---- formatting & limits ----
{
  const i = input();
  const { output } = sanitizeListingOutput({
    title: "<b>**Lumo**</b> Steel Bottle " + "x ".repeat(200),
    shortTitle: "y".repeat(200),
    shortDescription: "## Great bottle",
    description: "<script>alert(1)</script>Keeps drinks cold.",
    highlights: Array.from({ length: 10 }, (_, k) => `- Point ${k}`),
  }, i);
  check("P1 HTML and markdown are stripped", !/[<>*#]/.test(output.title + output.description + output.shortDescription) && output.description.startsWith("alert(1)Keeps") === true);
  check("P2 the form's lengths are enforced (title 150, short title 80, at most 6 highlights, bullets removed)",
    output.title.length <= OUTPUT_LIMITS.title && output.shortTitle.length <= OUTPUT_LIMITS.shortTitle && output.highlights.length === 6 && output.highlights[0] === "Point 0");
  const empty = sanitizeListingOutput(null, i).output;
  check("P3 a missing / malformed answer yields empty suggestions (title = the product name), never a crash",
    empty.title === "Steel Water Bottle" && empty.description === "" && empty.highlights.length === 0);
}

// ---- applying ----
check("A1 highlights become a bullet list; composeDescription = short + detailed + highlights",
  highlightsBlock(["Leak-proof lid", " "]) === "Key highlights:\n• Leak-proof lid" &&
  composeDescription({ shortDescription: "Short.", description: "Long.", highlights: ["A", "B"] }) === "Short.\n\nLong.\n\nKey highlights:\n• A\n• B" &&
  composeDescription({ shortDescription: "", description: "Long.", highlights: [] }) === "Long.");

console.log(`\n${pass}/${pass + fail} ai-listing checks passed`);
process.exit(fail === 0 ? 0 : 1);
