import { getAdminDb } from "@/lib/firebaseAdmin";
import {
  computeEarningsBreakdownByVendor,
  type VendorEarningsBreakdown,
  PAYABLE_LEGACY_RETURN_STATUSES,
} from "@/lib/vendorPayable";
import { loadVendorPayableBreakdown } from "@/lib/vendorPayableServer";
import { commissionAmount, commissionRateNow, readCommissionTerms } from "@/lib/commissionPolicy";
import { COMMISSION_LEDGER_COLLECTION, COMMISSION_RECONCILIATION_COLLECTION } from "@/lib/commissionSettlement";
import { computeVendorShare } from "@/lib/vendorEarnings";
import type { Firestore } from "firebase-admin/firestore";

/**
 * Commission from the immutable ledger (lib/commissionSettlementServer):
 * settled on successful sales, minus reversals for returns after settlement.
 * This is the only commission YOMICO has actually charged. Optionally limited
 * to entries written since `cutoff` (ms).
 */
async function ledgerCommission(db: Firestore, cutoff?: number) {
  const snap = await db.collection(COMMISSION_LEDGER_COLLECTION).get();
  let settled = 0;
  let reversed = 0;
  let settlements = 0;
  for (const d of snap.docs) {
    const at = (d.get("settledAt") ?? d.get("createdAt"))?.toMillis?.();
    if (cutoff !== undefined && (!at || at < cutoff)) continue;
    const amount = Number(d.get("amount")) || 0;
    if (d.get("kind") === "commission") { settled += amount; settlements += 1; }
    else if (d.get("kind") === "reversal") reversed += amount;
  }
  return { settled, reversed, net: settled - reversed, settlements };
}

/** ESTIMATE only: what pending (not yet successful) orders would carry at their stamped rate. Never charged yet. */
function estimatedPendingCommission(order: Record<string, unknown>): number {
  if (order.commissionStatus !== "pending" || order.status === "Cancelled") return 0;
  const terms = readCommissionTerms(order.commissionTerms);
  if (!terms || terms.rate === 0) return 0;
  const items = Array.isArray(order.items) ? (order.items as { vendorId?: unknown }[]) : [];
  const vendors = [...new Set(items.map((i) => i?.vendorId).filter((v): v is string => typeof v === "string" && !!v))];
  return vendors.reduce((sum, v) => sum + commissionAmount(computeVendorShare(order as never, v)?.vendorNetSubtotal ?? 0, terms.rate), 0);
}
import type { ToolDefinition } from "@/lib/ai/tools/types";

// These tools are only ever registered for a request whose verified
// identity has isAdmin === true (see app/api/ai/admin/chat/route.ts) —
// the context.isAdmin check inside each execute() is a defensive second
// gate, not the primary one.
function requireAdmin(context: { isAdmin: boolean }) {
  if (!context.isAdmin) {
    throw new Error("Not authorized for admin data.");
  }
}

const getAdminSalesSummary: ToolDefinition = {
  name: "getAdminSalesSummary",
  description: "Get a marketplace-wide sales and revenue summary across all vendors.",
  parameters: {
    type: "object",
    properties: {
      days: { type: "number", description: "Limit to orders from the last N days. Omit for all-time (capped at the 500 most recent orders)." },
    },
  },
  execute: async (args, context) => {
    requireAdmin(context);

    const db = getAdminDb();
    const snap = await db.collection("orders").limit(500).get();

    const days = typeof args.days === "number" ? args.days : undefined;
    const cutoff = days ? Date.now() - days * 24 * 60 * 60 * 1000 : undefined;

    let totalOrders = 0;
    let totalRevenue = 0;
    const statusCounts: Record<string, number> = {};

    for (const doc of snap.docs) {
      const data = doc.data();

      if (cutoff !== undefined) {
        const createdAtMs = data.createdAt?.toDate?.()?.getTime?.();
        if (!createdAtMs || createdAtMs < cutoff) continue;
      }

      totalOrders += 1;
      totalRevenue += data.total || 0;

      const status = data.status || "Unknown";
      statusCounts[status] = (statusCounts[status] || 0) + 1;
    }

    // SETTLED commission only (the ledger, net of reversals) — never summed
    // from legacy order fields and never an estimate.
    const ledger = await ledgerCommission(db, cutoff);
    return {
      totalOrders,
      totalRevenue: Math.round(totalRevenue),
      totalCommission: ledger.net,
      totalCommissionNote: "Settled commission only (charged on successful sales, net of return reversals).",
      statusCounts,
    };
  },
};

const getVendorPerformance: ToolDefinition = {
  name: "getVendorPerformance",
  description:
    "Get settled sales performance (delivered + paid orders) for a specific vendor by their ID, or the top vendors marketplace-wide if no vendor ID is given: gross sales, discount share, settled commission (net of return reversals), seller delivery charges, return deductions and net earnings.",
  parameters: {
    type: "object",
    properties: {
      vendorId: { type: "string", description: "Optional — a specific vendor's document/user ID." },
      limit: { type: "number", description: "How many top vendors to return when vendorId is omitted, default 5." },
    },
  },
  execute: async (args, context) => {
    requireAdmin(context);

    const db = getAdminDb();
    const vendorId = args.vendorId ? String(args.vendorId) : undefined;

    // Same shape for every vendor: lib/vendorPayable's shared breakdown
    // (commission ₹0, stored sellerDeliveryCharge, returns). Settled figures —
    // Delivered + Paid orders only.
    const summarize = (b: VendorEarningsBreakdown) => ({
      settledOrders: b.eligibleOrders,
      grossSales: b.grossSales,
      sellerDiscountShare: b.discountShare,
      // H3: YOMICO-funded coupon cost on this seller's items (not deducted).
      yomicoCouponShare: b.yomicoCouponShare,
      commission: b.commission,
      sellerDeliveryCharges: b.sellerDeliveryCharges,
      returnDeductions: b.returnDeductions,
      returnLogisticsCharges: b.returnLogisticsCharges,
      netEarnings: b.adjustedEarnings,
      // ACTUAL settled commission (net of reversals) vs amounts merely HELD:
      // held money is not payable and is not a deduction.
      commissionSettledGross: b.commissionSettledGross,
      commissionReversed: b.commissionReversed,
      heldPayoutWindow: b.heldPayoutWindow,
      heldForIssues: b.heldForIssues,
      heldDeliveryReview: b.heldDeliveryReview,
      eligibleEarnings: b.eligibleEarnings,
      nextPayoutDate: b.nextPayoutDate,
      commissionReconciliationPendingOrders: b.commissionReconciliationPendingOrders,
    });

    if (vendorId) {
      // Exactly the seller's own payable (same read set and calculation as
      // /api/seller/payable).
      const b = await loadVendorPayableBreakdown(db, vendorId);
      return { vendorId, ...summarize(b), payable: b.payable, withdrawableNow: b.available, recoveryOutstandingInternal: b.recoveryOutstanding, negativeEarningsCarriedInternal: b.negativeEarningsCarried };
    }

    const [ordersSnap, sellerOrdersSnap, itemRequestsSnap, refundedReturnsSnap] = await Promise.all([
      db.collection("orders").limit(500).get(),
      db.collection("sellerOrders").get(),
      db.collection("itemRequests").get(),
      db.collection("returns").where("status", "in", PAYABLE_LEGACY_RETURN_STATUSES).get(),
    ]);
    const byVendor = computeEarningsBreakdownByVendor({
      orders: ordersSnap.docs.map((d) => ({ id: d.id, ...d.data() })),
      sellerOrders: sellerOrdersSnap.docs.map((d) => d.data()),
      itemRequests: itemRequestsSnap.docs.map((d) => d.data()),
      legacyReturns: refundedReturnsSnap.docs.map((d) => d.data()),
    });

    const limit = typeof args.limit === "number" ? Math.min(args.limit, 20) : 5;
    const ranked = Object.entries(byVendor)
      .map(([id, b]) => ({ vendorId: id, ...summarize(b) }))
      .sort((a, b) => b.grossSales - a.grossSales)
      .slice(0, limit);

    return { topVendors: ranked };
  },
};

const getCommissionSummary: ToolDefinition = {
  name: "getCommissionSummary",
  description: "Get the commission YOMICO has SETTLED (charged on successful sales, net of reversals for returns after settlement), kept separate from an ESTIMATE of commission on orders not yet successful, plus the rate new orders are stamped with today. Commission excludes GST on commission and TCS.",
  parameters: {
    type: "object",
    properties: {
      days: { type: "number", description: "Limit to orders from the last N days. Omit for all-time (capped at the 500 most recent orders)." },
    },
  },
  execute: async (args, context) => {
    requireAdmin(context);

    const db = getAdminDb();
    const snap = await db.collection("orders").limit(500).get();

    const days = typeof args.days === "number" ? args.days : undefined;
    const cutoff = days ? Date.now() - days * 24 * 60 * 60 * 1000 : undefined;

    let orderCount = 0;
    let estimatedOnPendingOrders = 0;

    for (const doc of snap.docs) {
      const data = doc.data();

      if (cutoff !== undefined) {
        const createdAtMs = data.createdAt?.toDate?.()?.getTime?.();
        if (!createdAtMs || createdAtMs < cutoff) continue;
      }

      orderCount += 1;
      estimatedOnPendingOrders += estimatedPendingCommission(data);
    }

    const ledger = await ledgerCommission(db, cutoff);
    const now = commissionRateNow();
    const pendingCases = (await db.collection(COMMISSION_RECONCILIATION_COLLECTION).where("status", "==", "pending").get()).size;
    return {
      // SETTLED — actually charged (ledger, net of reversals).
      totalCommission: ledger.net,
      settledCommission: ledger.settled,
      reversedCommission: ledger.reversed,
      settledSales: ledger.settlements,
      // ESTIMATE — not charged; only becomes commission if the sale succeeds.
      estimatedOnPendingOrders,
      // The rate an order placed NOW is stamped with (policy, IST).
      commissionRate: now.rate,
      commissionRateBasis: now.basis,
      // Completed refunds not yet attributable to a product/seller: no reversal written for them yet.
      refundReconciliationCasesPending: pendingCases,
      orderCount,
      note: "totalCommission is settled commission. estimatedOnPendingOrders is an estimate only. GST on commission and TCS are not included.",
    };
  },
};

const getLowStockProducts: ToolDefinition = {
  name: "getLowStockProducts",
  description: "Get products across the entire marketplace that are low on stock or out of stock.",
  parameters: {
    type: "object",
    properties: {
      threshold: { type: "number", description: "Stock count at or below which a product counts as low-stock, default 5." },
      limit: { type: "number", description: "Max results, default 20." },
    },
  },
  execute: async (args, context) => {
    requireAdmin(context);

    const threshold = typeof args.threshold === "number" ? args.threshold : 5;
    const limit = typeof args.limit === "number" ? Math.min(args.limit, 50) : 20;

    const db = getAdminDb();
    const snap = await db.collection("products").limit(1000).get();

    const lowStock = snap.docs
      .map((doc) => {
        const data = doc.data();
        return {
          id: doc.id,
          title: data.title || data.name || "",
          vendorName: data.vendorName || "",
          stock: typeof data.stock === "number" ? data.stock : 0,
        };
      })
      .filter((p) => p.stock <= threshold)
      .sort((a, b) => a.stock - b.stock)
      .slice(0, limit);

    return { lowStockProducts: lowStock };
  },
};

export const adminTools: ToolDefinition[] = [
  getAdminSalesSummary,
  getVendorPerformance,
  getCommissionSummary,
  getLowStockProducts,
];
