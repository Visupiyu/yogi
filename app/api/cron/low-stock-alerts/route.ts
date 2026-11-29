import crypto from "crypto";
import { Timestamp } from "firebase-admin/firestore";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { buildLowStockReport } from "@/lib/products/lowStock";
import { diffLowStockAlerts, lowStockDigest, readAlertState } from "@/lib/products/lowStockAlerts";

// ---------------------------------------------------------------------------
// Smart Low-Stock Alerts — daily digest (V1).
//
// For every Approved seller: their products through the existing low-stock
// rule (lib/products/lowStock.ts — per-variant stock, the product's alert
// level, archived excluded), compared with what they were last told
// (lowStockAlertState/{uid}, server-only; lib/products/lowStockAlerts.ts).
// Newly low / out-of-stock items -> ONE in-app notification for that seller
// (the existing seller `notifications` feed), pointing to Inventory -> Low
// Stock Alerts. Nothing new -> nothing sent. Read-only for products: stock,
// orders and checkout are never touched.
//
// Protected exactly like app/api/cron/credit-reward-points: Vercel Cron sends
// `Authorization: Bearer $CRON_SECRET`; with no CRON_SECRET configured every
// request is refused. Safe to repeat: each seller's check and its
// notification + state are one transaction, so a second (or overlapping) run
// finds nothing new.
//
// Not scheduled here: add it to vercel.json's "crons" once CRON_SECRET is set.
// ---------------------------------------------------------------------------

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/** Stop starting new sellers after this, leaving room to return the summary. */
const TIME_BUDGET_MS = 45_000;
const MAX_SELLERS_PER_RUN = 1000;
const STATE = "lowStockAlertState";

/** Constant-time comparison (same as app/api/cron/credit-reward-points). */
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

async function runDigest() {
  const db = getAdminDb();
  const startedAt = Date.now();

  const vendorSnap = await db.collection("vendors").where("status", "==", "Approved").get();
  const sellerUids = [...new Set(vendorSnap.docs.map((d) => d.get("uid")).filter((u): u is string => typeof u === "string" && u.length > 0))];

  // Least recently checked first, so a run that hits its time budget never
  // starves the same sellers every day.
  const stateSnap = await db.collection(STATE).get();
  const checkedAt = new Map(stateSnap.docs.map((d) => [d.id, (d.get("checkedAt") as Timestamp | undefined)?.toMillis?.() ?? 0]));
  sellerUids.sort((a, b) => (checkedAt.get(a) ?? 0) - (checkedAt.get(b) ?? 0) || a.localeCompare(b));

  let checked = 0, notified = 0, newAlerts = 0, failed = 0;
  let exhausted = false;
  for (const uid of sellerUids.slice(0, MAX_SELLERS_PER_RUN)) {
    if (Date.now() - startedAt > TIME_BUDGET_MS) { exhausted = true; break; }
    try {
      const products = await db.collection("products").where("vendorId", "==", uid).get();
      const report = buildLowStockReport(products.docs.map((d) => ({ id: d.id, data: d.data() })));
      const stateRef = db.collection(STATE).doc(uid);
      const sent = await db.runTransaction(async (tx) => {
        const previous = readAlertState((await tx.get(stateRef)).data());
        const diff = diffLowStockAlerts(previous, report.items);
        const now = Timestamp.now();
        if (diff.newAlerts.length) {
          tx.set(db.collection("notifications").doc(), { ...lowStockDigest(uid, diff.newAlerts), createdAt: now });
        }
        // Always stamped (fair ordering); items rewritten to exactly what is low now.
        tx.set(stateRef, { items: diff.nextState, checkedAt: now, ...(diff.changed ? { updatedAt: now } : {}) }, { merge: false });
        return diff.newAlerts.length;
      });
      checked++;
      if (sent) { notified++; newAlerts += sent; }
    } catch (error) {
      failed++;
      const e = (error && typeof error === "object" ? error : {}) as { name?: unknown; code?: unknown };
      // No product, stock or seller data in the log.
      console.error("cron/low-stock-alerts: seller check failed", { name: e.name ?? "Error", code: e.code ?? null });
    }
  }
  if (sellerUids.length > MAX_SELLERS_PER_RUN) exhausted = true;
  return { sellers: sellerUids.length, checked, notified, newAlerts, failed, exhausted, durationMs: Date.now() - startedAt };
}

export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) {
    return Response.json({ error: "Not authorized." }, { status: 401 });
  }
  try {
    const summary = await runDigest();
    // Counts only.
    console.log("cron/low-stock-alerts:", JSON.stringify(summary));
    return Response.json({ success: true, ...summary });
  } catch (error) {
    const e = (error && typeof error === "object" ? error : {}) as { name?: unknown; code?: unknown };
    console.error("cron/low-stock-alerts failed", { name: e.name ?? "Error", code: e.code ?? null });
    return Response.json({ error: "Low-stock digest failed." }, { status: 500 });
  }
}

// Same handler under POST, for a manual run with the identical secret. Safe to repeat.
export async function POST(request: Request) {
  return GET(request);
}
