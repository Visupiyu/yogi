// The owner-confirmed SELLER CHARGES policy (2026-12-09), dependency-free so
// the browser, server routes and the payout maths can all import it.
//
// 1. FIXED COURIER CHARGES — all borne by the seller, never by YOMICO:
//      forward delivery ............ ₹49 per SELLER SHIPMENT (one package per
//                                    seller per order — never per product or
//                                    unit; each seller on an order is its own
//                                    shipment). Charged even when the customer
//                                    also paid a delivery fee.
//      customer return pickup ...... ₹49 once the item is picked up
//      replacement delivery ........ ₹49 once handed to the courier
//      replacement pickup .......... ₹49 — a SEPARATE event, charged only
//                                    once collection of the OLD product is
//                                    recorded (pickup.pickedUpAt on the
//                                    request); delivery of the replacement
//                                    alone is not proof of collection
//      complete replacement cycle .. ₹98
//      RTO (undelivered shipment) .. ₹49 IN TOTAL per shipment, recorded by
//                                    an admin (lib/sellerLogisticsServer); it
//                                    replaces the forward ₹49 — never ₹98.
//    Every charge is a function of ONE shipment or ONE request state, so the
//    same activity can never be charged twice. No courier rate card: that
//    arrives with a courier company.
//
// 2. GST TCS — 0.5% of the seller's basic (pre-GST) amount, recorded with the
//    order's commission settlement and reversed on later refunds
//    (lib/commissionSettlementServer). Separate from commission and from GST
//    on commission. Income-tax TDS is deliberately NOT implemented.
//
// APPLIES ONLY TO ORDERS STAMPED WITH THIS POLICY at acceptance (the same
// trusted instant as the commission stamp). Historical orders keep the rules
// they were placed under: their stored delivery shares, settlements and
// payouts are never re-priced.

export const SELLER_CHARGES_POLICY_VERSION = "seller-charges-v1";
/** The fixed courier charge per shipment leg, in rupees. */
export const FIXED_COURIER_CHARGE = 49;
/** GST TCS rate on the seller's basic (pre-GST) amount. */
export const TCS_RATE = 0.005;

export type SellerChargesPolicy = {
  version: string;
  courierChargePerShipment: number;
  tcsRate: number;
};

/** Stamped once on a new order at acceptance; never recalculated. */
export function sellerChargesStamp(): { sellerChargesPolicy: SellerChargesPolicy } {
  return {
    sellerChargesPolicy: {
      version: SELLER_CHARGES_POLICY_VERSION,
      courierChargePerShipment: FIXED_COURIER_CHARGE,
      tcsRate: TCS_RATE,
    },
  };
}

/** The order's stamped policy, or null for an order placed before it (or a malformed stamp). */
export function readSellerChargesPolicy(order: { sellerChargesPolicy?: unknown } | null | undefined): SellerChargesPolicy | null {
  const p = order?.sellerChargesPolicy as Partial<SellerChargesPolicy> | null | undefined;
  if (!p || typeof p !== "object" || p.version !== SELLER_CHARGES_POLICY_VERSION) return null;
  if (p.courierChargePerShipment !== FIXED_COURIER_CHARGE || p.tcsRate !== TCS_RATE) return null;
  return { version: p.version, courierChargePerShipment: p.courierChargePerShipment, tcsRate: p.tcsRate };
}

/** Forward courier charge for ONE seller's shipment on a stamped order (null: not a stamped order). */
export function fixedForwardCharge(order: { sellerChargesPolicy?: unknown } | null | undefined): number | null {
  const p = readSellerChargesPolicy(order);
  return p ? p.courierChargePerShipment : null;
}

const RETURN_PICKED_UP = new Set(["PICKED_UP", "RECEIVED_BY_YOMICO", "SELLER_INSPECTION", "REFUND_PENDING", "REFUNDED"]);
const REPLACEMENT_SHIPPED = new Set(["HANDED_OVER_TO_COURIER", "DELIVERED"]);

/**
 * Reliable evidence that the OLD product of a replacement was actually
 * collected: a recorded pickup time on the request (itemRequests are
 * server-write only — firestore.rules deny every client write). Delivery of
 * the replacement is NOT such evidence. Today no flow records a replacement
 * collection (the delivery engine's return collection refuses replacements),
 * so this second ₹49 is not charged until one does.
 */
function hasCollectionEvidence(request: { pickup?: unknown }): boolean {
  const at = (request.pickup as { pickedUpAt?: unknown } | null | undefined)?.pickedUpAt;
  if (at instanceof Date) return Number.isFinite(at.getTime());
  return !!at && typeof (at as { toMillis?: unknown }).toMillis === "function";
}

export type RequestCourierCharges = { returnPickup: number; replacementDelivery: number; replacementPickup: number; total: number };

/**
 * The courier charges ONE item request has incurred, from its own status —
 * a pure function of state, so retries, refunds and repeated transitions can
 * never add a second charge for the same leg. Zero for an order not stamped
 * with the policy (its historical treatment stands).
 */
export function requestCourierCharges(
  order: { sellerChargesPolicy?: unknown } | null | undefined,
  request: { type?: unknown; status?: unknown; pickup?: unknown } | null | undefined
): RequestCourierCharges {
  const none = { returnPickup: 0, replacementDelivery: 0, replacementPickup: 0, total: 0 };
  const per = fixedForwardCharge(order);
  if (per === null || !request) return none;
  const status = String(request.status ?? "");
  if (request.type === "return") {
    const returnPickup = RETURN_PICKED_UP.has(status) ? per : 0;
    return { ...none, returnPickup, total: returnPickup };
  }
  if (request.type === "replace") {
    const replacementDelivery = REPLACEMENT_SHIPPED.has(status) ? per : 0;
    // Separate event: charged only on recorded collection of the old product.
    const replacementPickup = hasCollectionEvidence(request) ? per : 0;
    return { ...none, replacementDelivery, replacementPickup, total: replacementDelivery + replacementPickup };
  }
  return none;
}

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

type TaxLine = { vendorId?: unknown; grossValue?: unknown; taxableValue?: unknown; qty?: unknown; hsn?: unknown };

/**
 * The share of a seller's GST-inclusive value that is the basic (pre-GST)
 * amount, from the order's own immutable per-line tax snapshot
 * (orders.taxSnapshot, frozen at confirmation): Σ taxableValue / Σ grossValue
 * over the seller's lines — or over just the given lines (with their refunded
 * quantities) for a refund. null when the snapshot cannot answer (no snapshot,
 * line missing, zero value, or a line with NO declared HSN — the snapshot
 * records an undeclared product as 0% GST, which would wrongly make its whole
 * GST-inclusive price "basic"): TCS is then NOT guessed.
 */
export function preGstFactor(
  order: { taxSnapshot?: unknown } | null | undefined,
  vendorId: string,
  lines?: { lineIndex: number; qty: number }[]
): number | null {
  const items = (order?.taxSnapshot as { items?: unknown } | null | undefined)?.items;
  if (!Array.isArray(items)) return null;
  let gross = 0;
  let taxable = 0;
  const pick = lines ?? items.map((_, lineIndex) => ({ lineIndex, qty: NaN }));
  for (const l of pick) {
    const it = items[l.lineIndex] as TaxLine | undefined;
    if (!it) { if (lines) return null; continue; }
    if (it.vendorId !== vendorId) { if (lines) return null; continue; }
    const g = Number(it.grossValue);
    const t = Number(it.taxableValue);
    const q = Number(it.qty);
    if (!Number.isFinite(g) || !Number.isFinite(t) || g <= 0 || t < 0 || t > g) return null;
    if (typeof it.hsn !== "string" || it.hsn.trim() === "") return null;
    const part = lines ? Math.min(1, Math.max(0, l.qty) / (q > 0 ? q : 1)) : 1;
    gross += g * part;
    taxable += t * part;
  }
  return gross > 0 ? taxable / gross : null;
}

export type TcsFigure = { rate: number; basicAmount: number; amount: number };

/** 0.5% TCS on the pre-GST part of a GST-inclusive seller value (paise). */
export function tcsOn(inclusiveValue: number, factor: number): TcsFigure {
  const basicAmount = round2(Math.max(0, inclusiveValue) * factor);
  return { rate: TCS_RATE, basicAmount, amount: round2(basicAmount * TCS_RATE) };
}
