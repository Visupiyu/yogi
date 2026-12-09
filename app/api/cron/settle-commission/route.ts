import crypto from "crypto";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { reconcileCommissionReversals, settleDueCommissions, sweepTcsRegister } from "@/lib/commissionSettlementServer";
import { snapshotSellerRecoveries } from "@/lib/payoutRecoveryServer";

// ---------------------------------------------------------------------------
// Scheduled sweep: settle the commission of every order whose sale has become
// successful (delivered, paid, return window closed, nothing returned) —
// lib/commissionSettlementServer. Each order is re-verified inside its own
// transaction; the query only narrows candidates. Idempotent: repeating it, or
// two runs overlapping, never settles an order twice.
//
// Auth: `Authorization: Bearer $CRON_SECRET` (what Vercel Cron sends). With no
// CRON_SECRET configured every request is refused.
//
// Also records the GST TCS register (lib/tax/tcsRegister) — TCS accounted in
// the month the customer's payment was collected, separate from settlement.
//
// Then RECONCILES reversals: any return completed after settlement whose
// compensating reversal entry is missing (a refund route's post-commit call
// failed) gets it — idempotent per return.
//
// Scheduled in vercel.json ("crons": /api/cron/settle-commission, daily
// 02:00 UTC = 07:30 IST). REQUIRES the project environment variable
// CRON_SECRET (Production; a long random value, never committed): Vercel Cron
// then sends it as the Bearer token. Until it is set every call is refused
// (401) and nothing is settled.
// ---------------------------------------------------------------------------

function secretMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isAuthorizedCron(request: Request): boolean {
  const expected = process.env.CRON_SECRET;
  if (!expected) return false;
  const match = (request.headers.get("authorization") || "").match(/^Bearer (.+)$/);
  return !!match && secretMatches(match[1], expected);
}

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) {
    return Response.json({ error: "Not authorized." }, { status: 401 });
  }
  try {
    const now = new Date();
    const settlement = await settleDueCommissions(getAdminDb(), now);
    const reversals = await reconcileCommissionReversals(getAdminDb(), now);
    // Internal record of post-payout shortfalls (never a negative seller balance).
    const recoveries = await snapshotSellerRecoveries(getAdminDb(), now);
    // GST TCS register (accounting only, dated by the payment month): records
    // Pay-on-Delivery payments verified since the last run, cancellations and
    // anything a post-commit call missed (lib/tax/tcsRegister).
    const tcsRegister = await sweepTcsRegister(getAdminDb(), now);
    const summary = { ...settlement, reversals, recoveries, tcsRegister };
    console.log("cron/settle-commission:", JSON.stringify(summary));
    return Response.json({ success: true, ...summary });
  } catch (error) {
    console.error("cron/settle-commission failed:", error);
    return Response.json({ error: "Commission settlement sweep failed." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  return GET(request);
}
