// ==========================================
// YOMICO Marketplace
// lib/storefront/storeDirectory.ts
// ==========================================
//
// The public stores directory (/store), built on the SERVER (Admin SDK).
//
// H1 / M-1: the directory used to read the whole vendors_public collection in
// the visitor's browser and filter it there, so every raw profile — Pending,
// Rejected, Blocked or suppressed sellers, and any field a profile happened to
// carry — reached every browser. Now:
//   - only profiles whose status is exactly "Approved" are queried;
//   - only the directory's own fields are fetched (select()), and each entry is
//     built field by field below — never a spread of a stored document;
//   - entries carry ONLY: uid (the link to /store/<uid>, which redirects to the
//     seller-number URL), businessName, storeLogo, city, state, rating — all
//     in the public profile allow-list (lib/sellerPublicProfile.ts).
// Never: the owner's name, email or phone, suppression metadata (operator ids,
// reasons), counters, moderation or any other field.

import "server-only";
import type { Firestore } from "firebase-admin/firestore";
import { safeStoreImageUrl } from "./publicStorefront";

export type StoreDirectoryEntry = {
  uid: string;
  businessName: string;
  storeLogo: string | null;
  city: string;
  state: string;
  rating: number;
};

/** The ONLY fields the directory reads from a profile (all public-allow-listed). */
export const STORE_DIRECTORY_FIELDS = ["uid", "businessName", "storeLogo", "city", "state", "rating", "status"] as const;

/** Upper bound on stores listed (the page never had pagination). */
export const STORE_DIRECTORY_LIMIT = 500;

const UID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/** Why a profile returned by the query was not listed (fixed categories only). */
export type StoreDirectorySkipReason = "not-approved" | "missing-uid" | "mismatched-uid" | "malformed-uid";

/** Classify one stored profile: an entry, or a fixed skip reason. Built field by field. */
export function classifyStoreDirectoryProfile(
  docId: string,
  data: Record<string, unknown>
): { entry: StoreDirectoryEntry } | { skip: StoreDirectorySkipReason } {
  if (data.status !== "Approved") return { skip: "not-approved" };
  const uid = typeof data.uid === "string" ? data.uid : "";
  if (!uid) return { skip: "missing-uid" };
  if (uid !== docId) return { skip: "mismatched-uid" };
  if (!UID_PATTERN.test(uid)) return { skip: "malformed-uid" };
  const rating = typeof data.rating === "number" && Number.isFinite(data.rating) && data.rating >= 0 && data.rating <= 5 ? data.rating : 0;
  return { entry: buildEntry(uid, data, rating) };
}

/**
 * One directory entry from a stored profile, or null when it must not be
 * listed (not exactly Approved, or no usable uid). Built field by field.
 */
export function toStoreDirectoryEntry(docId: string, data: Record<string, unknown>): StoreDirectoryEntry | null {
  const r = classifyStoreDirectoryProfile(docId, data);
  return "entry" in r ? r.entry : null;
}

function buildEntry(uid: string, data: Record<string, unknown>, rating: number): StoreDirectoryEntry {
  return {
    uid,
    businessName: text(data.businessName, 200) || "YOMICO Seller",
    storeLogo: safeStoreImageUrl(data.storeLogo),
    city: text(data.city, 100),
    state: text(data.state, 100),
    rating,
  };
}

export type StoreDirectory = {
  /** At most STORE_DIRECTORY_LIMIT entries, in businessName then document-id order. */
  stores: StoreDirectoryEntry[];
  /** True when more Approved profiles exist beyond the first STORE_DIRECTORY_LIMIT. */
  hasMore: boolean;
  /** Profiles among the first STORE_DIRECTORY_LIMIT that were not listed, by fixed reason. */
  skipped: Partial<Record<StoreDirectorySkipReason, number>>;
};

/** Server log sink. Receives ONLY fixed category strings and integer counts. */
export type StoreDirectoryLog = (event: string, details: Record<string, string | number>) => void;
export const defaultStoreDirectoryLog: StoreDirectoryLog = (event, details) => {
  console.warn(`[store-directory] ${event}`, details);
};

/** A safe error code: a short [A-Za-z0-9_-] token or a number; never the message. */
export function safeStoreDirectoryErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "number" && Number.isInteger(code)) return String(code);
  if (typeof code === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(code)) return code;
  return "unknown";
}

/** Log a directory-load failure: the fixed event name and a safe code only. */
export function logStoreDirectoryFailure(error: unknown, log: StoreDirectoryLog = defaultStoreDirectoryLog): void {
  log("load-failed", { code: safeStoreDirectoryErrorCode(error) });
}

/** The count text shown to visitors: exact when complete, "N+" when capped. */
export function storeDirectoryCountLabel(dir: Pick<StoreDirectory, "stores" | "hasMore">): string {
  return dir.hasMore ? `${dir.stores.length}+` : String(dir.stores.length);
}

/**
 * Approved stores only, allow-listed fields only, in a stable order
 * (businessName, then document id). Reads ONE record beyond the limit only to
 * learn whether more exist; that record is never classified or returned.
 * Needs the composite index vendors_public (status, businessName, __name__).
 */
export async function loadStoreDirectory(db: Firestore, log: StoreDirectoryLog = defaultStoreDirectoryLog): Promise<StoreDirectory> {
  const snap = await db
    .collection("vendors_public")
    .where("status", "==", "Approved")
    .orderBy("businessName")
    .orderBy("__name__")
    .select(...STORE_DIRECTORY_FIELDS)
    .limit(STORE_DIRECTORY_LIMIT + 1)
    .get();
  const hasMore = snap.docs.length > STORE_DIRECTORY_LIMIT;
  const stores: StoreDirectoryEntry[] = [];
  const skipped: StoreDirectory["skipped"] = {};
  for (const d of snap.docs.slice(0, STORE_DIRECTORY_LIMIT)) {
    const r = classifyStoreDirectoryProfile(d.id, d.data() as Record<string, unknown>);
    if ("entry" in r) stores.push(r.entry);
    else skipped[r.skip] = (skipped[r.skip] ?? 0) + 1;
  }
  const skippedTotal = Object.values(skipped).reduce((a, b) => a + (b ?? 0), 0);
  if (skippedTotal > 0) log("skipped-profiles", { total: skippedTotal, ...skipped });
  return { stores, hasMore, skipped };
}
