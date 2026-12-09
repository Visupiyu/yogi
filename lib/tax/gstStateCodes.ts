// GST state / union-territory codes (the first two digits of a GSTIN), as
// listed by the GST system for registration and place of supply.
//
// Dependency-free: used by the browser, the order routes and the settlement
// server alike. A code or name that is NOT in this table is never guessed —
// callers treat it as "unavailable" and send the order's TCS to review.
//
// Deliberately excluded:
//   25  Daman and Diu, and 28  Andhra Pradesh (pre-bifurcation): superseded
//       codes (merged into 26 in 2020 / replaced by 37 before GST began).
//   97  Other Territory and 99  Centre Jurisdiction: not a state of
//       registration or delivery for an online sale.
// A GSTIN carrying one of these is reported as invalid / for review.

export type GstStateCode = string; // two digits, e.g. "24"

type StateRow = {
  code: GstStateCode;
  name: string;
  /**
   * Union territory WITHOUT its own legislature: the state-level tax there is
   * UTGST (not SGST). Delhi, Puducherry and Jammu and Kashmir have
   * legislatures and levy SGST.
   */
  utgst: boolean;
  aliases?: string[];
};

const ROWS: StateRow[] = [
  { code: "01", name: "Jammu and Kashmir", utgst: false, aliases: ["jammu kashmir", "j&k", "j & k", "jk"] },
  { code: "02", name: "Himachal Pradesh", utgst: false, aliases: ["hp"] },
  { code: "03", name: "Punjab", utgst: false },
  { code: "04", name: "Chandigarh", utgst: true },
  { code: "05", name: "Uttarakhand", utgst: false, aliases: ["uttaranchal"] },
  { code: "06", name: "Haryana", utgst: false },
  { code: "07", name: "Delhi", utgst: false, aliases: ["new delhi", "nct of delhi", "national capital territory of delhi"] },
  { code: "08", name: "Rajasthan", utgst: false },
  { code: "09", name: "Uttar Pradesh", utgst: false, aliases: ["up"] },
  { code: "10", name: "Bihar", utgst: false },
  { code: "11", name: "Sikkim", utgst: false },
  { code: "12", name: "Arunachal Pradesh", utgst: false },
  { code: "13", name: "Nagaland", utgst: false },
  { code: "14", name: "Manipur", utgst: false },
  { code: "15", name: "Mizoram", utgst: false },
  { code: "16", name: "Tripura", utgst: false },
  { code: "17", name: "Meghalaya", utgst: false },
  { code: "18", name: "Assam", utgst: false },
  { code: "19", name: "West Bengal", utgst: false, aliases: ["wb"] },
  { code: "20", name: "Jharkhand", utgst: false },
  { code: "21", name: "Odisha", utgst: false, aliases: ["orissa"] },
  { code: "22", name: "Chhattisgarh", utgst: false, aliases: ["chattisgarh"] },
  { code: "23", name: "Madhya Pradesh", utgst: false, aliases: ["mp"] },
  { code: "24", name: "Gujarat", utgst: false },
  {
    code: "26",
    name: "Dadra and Nagar Haveli and Daman and Diu",
    utgst: true,
    aliases: ["dadra and nagar haveli", "daman and diu", "dnh and dd", "dnhdd"],
  },
  { code: "27", name: "Maharashtra", utgst: false },
  { code: "29", name: "Karnataka", utgst: false },
  { code: "30", name: "Goa", utgst: false },
  { code: "31", name: "Lakshadweep", utgst: true },
  { code: "32", name: "Kerala", utgst: false },
  { code: "33", name: "Tamil Nadu", utgst: false, aliases: ["tn"] },
  { code: "34", name: "Puducherry", utgst: false, aliases: ["pondicherry"] },
  { code: "35", name: "Andaman and Nicobar Islands", utgst: true, aliases: ["andaman and nicobar", "andaman & nicobar islands"] },
  { code: "36", name: "Telangana", utgst: false },
  { code: "37", name: "Andhra Pradesh", utgst: false, aliases: ["ap"] },
  { code: "38", name: "Ladakh", utgst: true },
];

const BY_CODE = new Map(ROWS.map((r) => [r.code, r]));

/** Lower-case, "&" -> "and", punctuation and repeated spaces collapsed. */
function normalizeName(s: string): string {
  return s
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const BY_NAME = new Map<string, StateRow>();
for (const r of ROWS) {
  BY_NAME.set(normalizeName(r.name), r);
  for (const a of r.aliases ?? []) BY_NAME.set(normalizeName(a), r);
}

/** True for a code in the table above. */
export function isGstStateCode(code: unknown): code is GstStateCode {
  return typeof code === "string" && BY_CODE.has(code);
}

/** The official name for a GST state code, or null. */
export function gstStateName(code: unknown): string | null {
  return typeof code === "string" ? BY_CODE.get(code)?.name ?? null : null;
}

/**
 * The GST state code for a typed state / UT name (case, spacing, "&" and the
 * common old names are tolerated: "Orissa", "Pondicherry", "NCT of Delhi").
 * null for anything not recognised exactly — never a nearest match.
 */
export function gstStateCodeFromName(name: unknown): GstStateCode | null {
  if (typeof name !== "string") return null;
  const n = normalizeName(name);
  if (!n) return null;
  return BY_NAME.get(n)?.code ?? null;
}

/** Whether the state-level tax in this state / UT is UTGST rather than SGST. */
export function leviesUtgst(code: unknown): boolean {
  return typeof code === "string" ? BY_CODE.get(code)?.utgst === true : false;
}
