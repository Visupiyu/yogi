// SERVER-ONLY (Admin SDK). The INTERNAL record of post-payout shortfalls.
//
// A seller's payable is never negative (lib/vendorPayable). When refunds
// completed after a payout leave a seller's total earnings below what was
// already paid or reserved, that shortfall is YOMICO's to recover from the
// seller's FUTURE eligible earnings — never by debiting the seller, never as
// a negative balance. This snapshots it per seller into
// sellerPayoutRecoveries/{vendorUid} (admin-read, server-written), with an
// append-only history entry whenever the figure changes, so the obligation is
// visible and auditable and is never silently erased. The figure itself is
// always re-derived from the immutable ledger, payouts and withdrawals.

import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { loadVendorPayableBreakdown } from "@/lib/vendorPayableServer";

export const SELLER_RECOVERY_COLLECTION = "sellerPayoutRecoveries";

export async function snapshotSellerRecoveries(db: Firestore, now: Date = new Date(), opts: { maxVendors?: number } = {}) {
  const max = opts.maxVendors ?? 500;
  const [vendorSnap, existingSnap] = await Promise.all([
    db.collection("vendors").limit(max).get(),
    db.collection(SELLER_RECOVERY_COLLECTION).get(),
  ]);
  const existing = new Map(existingSnap.docs.map((d) => [d.id, d.data()]));
  const at = Timestamp.fromDate(now);
  let open = 0;
  let changed = 0;
  let failed = 0;
  for (const v of vendorSnap.docs) {
    const uid = typeof v.get("uid") === "string" ? (v.get("uid") as string) : "";
    if (!uid) continue;
    try {
      const b = await loadVendorPayableBreakdown(db, uid);
      // Two separate figures: money already PAID that earnings no longer cover
      // (recoveryOutstanding), and net earnings below zero that are carried
      // forward (negativeEarningsCarried — e.g. a delivery share on a fully
      // refunded order, where nothing was paid). Neither is debited.
      const outstanding = Math.round(b.recoveryOutstanding * 100) / 100;
      const carried = Math.round((b.negativeEarningsCarried || 0) * 100) / 100;
      const prior = existing.get(uid);
      const before = Number(prior?.recoveryOutstanding) || 0;
      const carriedBefore = Number(prior?.negativeEarningsCarried) || 0;
      if (outstanding > 0) open++;
      if (!prior && outstanding <= 0 && carried <= 0) continue;
      if (prior && before === outstanding && carriedBefore === carried) continue;
      const ref = db.collection(SELLER_RECOVERY_COLLECTION).doc(uid);
      const batch = db.batch();
      batch.set(ref, {
        vendorId: uid,
        recoveryOutstanding: outstanding,
        negativeEarningsCarried: carried,
        status: outstanding > 0 ? "open" : carried > 0 ? "carried-forward" : "recovered",
        committed: b.committed,
        totalEarnings: b.adjustedEarnings,
        updatedAt: at,
        ...(prior ? {} : { openedAt: at }),
      }, { merge: true });
      batch.set(ref.collection("history").doc(), { from: before, to: outstanding, carriedFrom: carriedBefore, carriedTo: carried, at, source: "cron-snapshot" });
      await batch.commit();
      changed++;
    } catch (error) {
      failed++;
      console.error("seller recovery snapshot failed:", uid, error);
    }
  }
  return { open, changed, failed };
}
