import { commissionRateNow } from "@/lib/commissionPolicy";

// The commission rate a sale placed NOW would be stamped with
// (lib/commissionPolicy.ts: 0% until 2027-04-01 IST, then 5%). An ESTIMATE for
// displays only: the rate actually charged is the one stamped on the order
// when it is placed, and commission is only charged once the sale succeeds
// (lib/commissionSettlement). No admin setting can change it.
//
// Commission is a seller-side matter: the customer checkout does not show or
// send it.
export async function getEffectiveCommissionRate(): Promise<number> {
  return commissionRateNow().rate;
}
