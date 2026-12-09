// GST TCS classification (owner-confirmed, 2026-12-09): which tax heads the
// fixed 0.5% TCS is collected under, decided ONCE at order confirmation from
// two pieces of evidence, and frozen in the order's taxSnapshot:
//
//   1. the seller's ADMIN-APPROVED GST registration — the single GSTIN the
//      seller submitted with their tax profile and an admin verified
//      (vendors.taxProfile + taxVerificationStatus, both server-write only).
//      Its state is the GSTIN's first two digits. No second GSTIN workflow,
//      no multi-state GSTINs, no GST-portal lookup.
//   2. the customer's VALIDATED delivery state — the server-resolved saved
//      address snapshot on the order (orders.deliveryAddress, written only by
//      the order routes from an address the customer owns).
//
//   same state  -> intra-state: CGST 0.25% + SGST 0.25%
//                  (UTGST 0.25% instead of SGST in a union territory without
//                  a legislature)
//   different   -> inter-state: IGST 0.5%
//
// The rate is 0.5% whatever the product's own GST rate. Anything missing,
// unapproved or inconsistent is NEVER guessed: the classification is
// "pending-review" with the reason, and no TCS is deducted for it until it is
// resolved. Pure and dependency-light so tests can exercise it directly.

import { isValidGstin, gstinStateCode } from "@/lib/sellerTax";
import { gstStateCodeFromName, gstStateName, isGstStateCode, leviesUtgst } from "@/lib/tax/gstStateCodes";

export const TCS_TOTAL_RATE = 0.005;
export const TCS_CGST_RATE = 0.0025;
export const TCS_SGST_RATE = 0.0025; // also the UTGST rate
export const TCS_IGST_RATE = 0.005;

export type TcsHead = "cgst" | "sgst" | "utgst" | "igst";
export type TcsComponentRates = Partial<Record<TcsHead, number>>;
export type TcsComponentAmounts = Partial<Record<TcsHead, number>>;

type Doc = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// ---------------------------------------------------------------- seller

export type SellerGstEvidenceStatus =
  | "approved"
  | "missing"
  | "unregistered"
  | "invalid-gstin"
  | "not-approved"
  | "state-mismatch";

export type SellerGstEvidence = {
  status: SellerGstEvidenceStatus;
  /** The admin-approved GSTIN; "" unless status is "approved". */
  gstin: string;
  gstStatus: string;
  taxVerificationStatus: string;
  /** From the GSTIN's first two digits — only for a valid, known code. */
  stateCode: string | null;
  stateName: string | null;
  /** What the seller typed as their registration state (kept as evidence). */
  declaredRegistrationState: string | null;
  /** The admin decision time, when recorded (never the admin's identity). */
  verifiedAt: unknown;
};

/**
 * The seller's GST evidence from their vendor document (server read only —
 * never from a request). A profile edit resets verification to PENDING, so
 * VERIFIED always refers to the profile as it now stands.
 */
export function sellerGstEvidence(vendor: Doc | null | undefined): SellerGstEvidence {
  const profile = (vendor?.taxProfile ?? null) as Doc | null;
  const gstStatus = str(profile?.gstStatus);
  const taxVerificationStatus = str(vendor?.taxVerificationStatus) || "PENDING";
  const rawGstin = str(profile?.gstin).toUpperCase();
  const declared = str(profile?.gstRegistrationState) || null;
  const verifiedAt = vendor?.taxVerifiedAt ?? null;
  const base = {
    gstin: "",
    gstStatus: gstStatus || "UNKNOWN",
    taxVerificationStatus,
    stateCode: null as string | null,
    stateName: null as string | null,
    declaredRegistrationState: declared,
    verifiedAt: taxVerificationStatus === "VERIFIED" ? verifiedAt : null,
  };
  if (!profile || !gstStatus) return { ...base, status: "missing" };
  if (gstStatus === "UNREGISTERED") return { ...base, status: "unregistered" };
  if (gstStatus !== "REGISTERED" && gstStatus !== "COMPOSITION") return { ...base, status: "missing" };
  const code = isValidGstin(rawGstin) ? gstinStateCode(rawGstin) : null;
  if (!code || !isGstStateCode(code)) return { ...base, status: "invalid-gstin" };
  const located = { ...base, stateCode: code, stateName: gstStateName(code) };
  if (taxVerificationStatus !== "VERIFIED") return { ...located, status: "not-approved" };
  // The declared registration state must not contradict the GSTIN. An
  // unrecognised spelling is not a contradiction — the GSTIN is authoritative.
  const declaredCode = gstStateCodeFromName(declared);
  if (declaredCode && declaredCode !== code) return { ...located, status: "state-mismatch" };
  return { ...located, status: "approved", gstin: rawGstin };
}

// ---------------------------------------------------------------- delivery

export type DeliveryStateEvidence = {
  status: "validated" | "missing" | "unrecognised-state";
  stateCode: string | null;
  stateName: string | null;
  /** The state exactly as the customer's saved address has it. */
  typedState: string | null;
  pincode: string | null;
  addressId: string | null;
};

/** The delivery state from the order's server-written address snapshot. */
export function deliveryStateEvidence(order: Doc | null | undefined): DeliveryStateEvidence {
  const a = (order?.deliveryAddress ?? null) as Doc | null;
  const none = { stateCode: null, stateName: null, typedState: null, pincode: null, addressId: null };
  if (!a || a.source !== "saved-address") return { ...none, status: "missing" };
  const typedState = str(a.state) || null;
  const pincode = str(a.pincode) || null;
  const addressId = str(a.addressId) || null;
  // Re-derived, not trusted: the stored code must be what the typed state maps to.
  const code = gstStateCodeFromName(typedState);
  if (!code || (a.stateCode != null && a.stateCode !== code)) {
    return { ...none, typedState, pincode, addressId, status: "unrecognised-state" };
  }
  return { status: "validated", stateCode: code, stateName: gstStateName(code), typedState, pincode, addressId };
}

// ---------------------------------------------------------------- classification

export type TcsReviewReason =
  | "seller-gst-missing"
  | "seller-unregistered"
  | "seller-composition"
  | "seller-gstin-invalid"
  | "seller-gst-not-approved"
  | "seller-state-mismatch"
  | "delivery-state-missing"
  | "delivery-state-unrecognised";

export type TcsClassification = {
  status: "classified" | "pending-review";
  reason: TcsReviewReason | null;
  supplyType: "intra-state" | "inter-state" | null;
  rate: number;
  /** Rates per tax head; they always add up to exactly 0.5%. null under review. */
  components: TcsComponentRates | null;
  sellerStateCode: string | null;
  deliveryStateCode: string | null;
};

const SELLER_REASON: Record<Exclude<SellerGstEvidenceStatus, "approved">, TcsReviewReason> = {
  missing: "seller-gst-missing",
  unregistered: "seller-unregistered",
  "invalid-gstin": "seller-gstin-invalid",
  "not-approved": "seller-gst-not-approved",
  "state-mismatch": "seller-state-mismatch",
};

export function classifyTcs(seller: SellerGstEvidence, delivery: DeliveryStateEvidence): TcsClassification {
  const review = (reason: TcsReviewReason): TcsClassification => ({
    status: "pending-review",
    reason,
    supplyType: null,
    rate: TCS_TOTAL_RATE,
    components: null,
    sellerStateCode: seller.stateCode,
    deliveryStateCode: delivery.stateCode,
  });
  if (seller.status !== "approved") return review(SELLER_REASON[seller.status]);
  // A composition dealer's position on e-commerce supplies is a practitioner
  // question: never classified automatically.
  if (seller.gstStatus === "COMPOSITION") return review("seller-composition");
  if (delivery.status === "missing") return review("delivery-state-missing");
  if (delivery.status !== "validated") return review("delivery-state-unrecognised");
  const sellerCode = seller.stateCode!;
  const deliveryCode = delivery.stateCode!;
  if (sellerCode === deliveryCode) {
    return {
      status: "classified",
      reason: null,
      supplyType: "intra-state",
      rate: TCS_TOTAL_RATE,
      components: leviesUtgst(sellerCode)
        ? { cgst: TCS_CGST_RATE, utgst: TCS_SGST_RATE }
        : { cgst: TCS_CGST_RATE, sgst: TCS_SGST_RATE },
      sellerStateCode: sellerCode,
      deliveryStateCode: deliveryCode,
    };
  }
  return {
    status: "classified",
    reason: null,
    supplyType: "inter-state",
    rate: TCS_TOTAL_RATE,
    components: { igst: TCS_IGST_RATE },
    sellerStateCode: sellerCode,
    deliveryStateCode: deliveryCode,
  };
}

const HEADS: TcsHead[] = ["cgst", "sgst", "utgst", "igst"];
const ALLOWED_SETS = ["cgst+sgst", "cgst+utgst", "igst"];

/**
 * A stored classification, validated — a frozen snapshot is still re-checked
 * before money is computed from it. null when absent or malformed.
 */
export function readTcsClassification(v: unknown): TcsClassification | null {
  if (!v || typeof v !== "object") return null;
  const c = v as Doc;
  if (c.status === "pending-review") {
    return {
      status: "pending-review",
      reason: (typeof c.reason === "string" ? c.reason : "seller-gst-missing") as TcsReviewReason,
      supplyType: null,
      rate: TCS_TOTAL_RATE,
      components: null,
      sellerStateCode: typeof c.sellerStateCode === "string" ? c.sellerStateCode : null,
      deliveryStateCode: typeof c.deliveryStateCode === "string" ? c.deliveryStateCode : null,
    };
  }
  if (c.status !== "classified" || c.rate !== TCS_TOTAL_RATE) return null;
  const comps = c.components as Doc | null | undefined;
  if (!comps || typeof comps !== "object") return null;
  const present = HEADS.filter((h) => comps[h] !== undefined);
  if (!ALLOWED_SETS.includes(present.join("+"))) return null;
  const rates: TcsComponentRates = {};
  for (const h of present) {
    const expected = h === "igst" ? TCS_IGST_RATE : h === "cgst" ? TCS_CGST_RATE : TCS_SGST_RATE;
    if (comps[h] !== expected) return null;
    rates[h] = expected;
  }
  const supplyType = present[0] === "igst" ? "inter-state" : "intra-state";
  if (c.supplyType !== supplyType) return null;
  return {
    status: "classified",
    reason: null,
    supplyType,
    rate: TCS_TOTAL_RATE,
    components: rates,
    sellerStateCode: typeof c.sellerStateCode === "string" ? c.sellerStateCode : null,
    deliveryStateCode: typeof c.deliveryStateCode === "string" ? c.deliveryStateCode : null,
  };
}

/**
 * Component amounts on a basic (pre-GST) amount: each head computed on the
 * base and rounded to the paisa on its own; the combined TCS is their sum, so
 * components and total always reconcile exactly.
 */
export function tcsComponentsOn(basicAmount: number, rates: TcsComponentRates): { components: TcsComponentAmounts; amount: number } {
  const base = Math.max(0, Number.isFinite(basicAmount) ? basicAmount : 0);
  const components: TcsComponentAmounts = {};
  let amount = 0;
  for (const h of HEADS) {
    const r = rates[h];
    if (r === undefined) continue;
    components[h] = round2(base * r);
    amount += components[h]!;
  }
  return { components, amount: round2(amount) };
}
