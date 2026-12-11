/*
 * YOMICO — remove PRIVATE fields from the five publicly readable collections
 * (operator tool). Field policy: lib/publicData/publicFieldPolicy.ts.
 *
 *   productQuestions  delete customerEmail; MOVE userId, vendorId -> productQuestionsPrivate/{id},
 *                     which also indexes the question for the seller list (vendorId +
 *                     createdAt; the product's seller when the question has none)
 *   reviews           delete customerEmail, userEmail; MOVE userId, orderId, vendorId ->
 *                     reviewsPrivate/legacy_{reviewId} (one record PER review), and add the
 *                     review id to the duplicate guard reviewsPrivate/{reviewKey(uid, order,
 *                     product)} (legacyReviewIds, arrayUnion) checked by app/api/mobile/reviews.
 *                     Several historical reviews for one customer + order + product are ALL
 *                     kept: no review is deleted, merged, hidden or altered beyond the
 *                     private fields.
 *   settings          only settings/global: MOVE commissionEnabled, commissionRate ->
 *                     (and delete upiVpa when UPI is disabled; refuse a malformed enabled VPA)
 *                     adminSettings/global (values unchanged); delete updatedBy
 *   vendors_public    delete pre-H1 legacy fields outside the H1 allow-list; MOVE the
 *                     suppression metadata (statusBeforeSuppression, suppressedReason,
 *                     suppressedAt, suppressedBy) -> vendorPublicSuppressions/{uid}
 *                     (values unchanged; status "Blocked" stays public; metadata on a
 *                     profile that is not Blocked or lacks its prior status is refused)
 *   products          MOVE costPrice -> productPrivate/{id} (with the product's vendorId),
 *                     moderatedBy -> productModerationPrivate/{id}
 *
 * Field-level only: never deletes a document, never changes an id, never
 * touches a customer name, question, answer, review text, rating or any other
 * field. Every changed document is re-read and re-validated inside its own
 * transaction; a MOVE copies the value to the companion in the same
 * transaction that removes it, so a value is never lost.
 *
 * Safety:
 *   - DRY RUN by default; --apply is required to write.
 *   - --project is required and must match the expected project exactly.
 *   - PRODUCTION_ENABLED = false: this build runs against the local emulator
 *     only (FIRESTORE_EMULATOR_HOST on localhost, demo-* project).
 *   - Collections: exactly the five above (--collections picks a subset).
 *   - Bounded: --page-size (<= 200) and --max-docs per collection (<= 20000).
 *   - --apply first runs a complete preflight over every selected collection;
 *     ANY refusal (unexpected field, unexpected settings document, ambiguous
 *     ownership, conflicting companion value, a question companion whose
 *     productId / createdAt does not match its question or that has no
 *     productId at all (companion-missing-product), inconsistent
 *     suppression metadata, malformed value) stops the run before a single
 *     write. A dry run reports the SAME verdict: a refused document or a scan
 *     cut off at --max-docs is never reported as success.
 *   - A question companion naming a seller other than the product's current
 *     seller is NOT a refusal: it is left untouched and counted in
 *     `sellerMismatch` (dry run, apply and audit totals) for a human to review.
 *   - Idempotent: a re-run finds nothing to do. A partial failure stops the
 *     run; re-running continues safely.
 *   - Output and the audit entry hold COUNTS and FIELD NAMES only — no
 *     document ids, uids, names, e-mails or values.
 *   - No credentials are read from the repo; nothing runs automatically.
 *
 * Usage (emulator):
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npx tsx scripts/ops/clean-public-collection-private-fields.ts \
 *     --project demo-yomico-test --operator <name> [--collections reviews,settings] [--apply]
 *
 * Tested by scripts/test/ops-public-collection-cleanup/run.mts (emulator).
 */

import type { DocumentReference, Firestore, Transaction } from "firebase-admin/firestore";
import { PUBLIC_PROFILE_FIELDS } from "../../lib/sellerPublicProfile";
import {
  QUESTION_PUBLIC_FIELDS,
  REVIEW_PRIVATE_FIELDS,
  REVIEW_PUBLIC_FIELDS,
  SETTINGS_MOVE_TO_ADMIN,
  SETTINGS_PUBLIC_FIELDS,
  SETTINGS_REMOVE,
  VENDOR_PUBLIC_LEGACY_FIELDS,
  VENDOR_PUBLIC_SUPPRESSION_COMPANION,
  VENDOR_PUBLIC_SUPPRESSION_FIELDS,
} from "../../lib/publicData/publicFieldPolicy";
import { REVIEWS_PRIVATE, legacyIdentityId, reviewKey } from "../../lib/reviews/reviewKey";
import { isValidUpiVpa } from "../../lib/upiVpa";
import { isLocalEmulatorHost, isValidOperator, safeErrorCode } from "./suppress-orphan-public-profile";

export const OPERATION = "clean-public-collection-private-fields";
export const AUDIT_ACTION = "public_collection_private_fields_removed";
export const EXPECTED_PROJECT_ID = "demo-yomico-test";
/** Production stays off until a separate, reviewed change enables it. */
export const PRODUCTION_ENABLED = false;

export const ALLOWED_COLLECTIONS = ["productQuestions", "reviews", "settings", "vendors_public", "products"] as const;
export type CleanCollection = (typeof ALLOWED_COLLECTIONS)[number];

export const PAGE_SIZE_MAX = 200;
export const MAX_DOCS_LIMIT = 20000;

type Data = Record<string, unknown>;
const has = (d: Data, k: string) => Object.prototype.hasOwnProperty.call(d, k);
const isNonEmptyString = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;

/**
 * A field copied to an admin-only companion document before it is removed.
 * `fields` must equal any value the companion already holds (else conflict);
 * `union` values are added to an array field (arrayUnion) — never replacing.
 */
export type Move = { companion: string; companionId: string; fields: Record<string, unknown>; union?: Record<string, string> };

/**
 * sellerMismatch (productQuestions only): the question's existing
 * productQuestionsPrivate companion names a seller other than the product's
 * CURRENT seller (e.g. after an ownership transfer). Non-blocking and
 * reported: the companion is left exactly as it is (no re-pin, no index
 * fields), and only public fields whose values it already holds are removed.
 */
export type Plan =
  | { kind: "clean"; sellerMismatch?: boolean }
  | { kind: "change"; remove: string[]; moves: Move[]; sellerMismatch?: boolean }
  | { kind: "refuse"; reason: string };

// Fields a productQuestions document may legitimately hold (public + legacy private).
const QUESTION_KNOWN = new Set<string>([...QUESTION_PUBLIC_FIELDS, "customerEmail", "userId", "vendorId", "vendorName"]);
const SETTINGS_KNOWN = new Set<string>([...SETTINGS_PUBLIC_FIELDS, ...SETTINGS_MOVE_TO_ADMIN, ...SETTINGS_REMOVE]);
// verifiedPurchase / updatedAt: harmless public fields some legacy reviews may carry.
const REVIEW_KNOWN = new Set<string>([...REVIEW_PUBLIC_FIELDS, ...REVIEW_PRIVATE_FIELDS, "verifiedPurchase", "updatedAt"]);
const VENDOR_PUBLIC_KNOWN = new Set<string>([...PUBLIC_PROFILE_FIELDS, ...VENDOR_PUBLIC_LEGACY_FIELDS, ...VENDOR_PUBLIC_SUPPRESSION_FIELDS]);

function unexpected(data: Data, known: Set<string>): boolean {
  return Object.keys(data).some((k) => !known.has(k));
}

/** Pure: what to do with one document. Companion contents are checked separately. */
export function planDocument(collection: CleanCollection, id: string, data: Data): Plan {
  switch (collection) {
    case "productQuestions": {
      if (unexpected(data, QUESTION_KNOWN)) return { kind: "refuse", reason: "unexpected-field" };
      if (!isNonEmptyString(data.productId)) return { kind: "refuse", reason: "missing-product" };
      const move: Record<string, unknown> = {};
      for (const f of ["userId", "vendorId"]) {
        if (!has(data, f)) continue;
        if (!isNonEmptyString(data[f])) return { kind: "refuse", reason: "malformed-owner" };
        move[f] = data[f];
      }
      const remove = ["customerEmail", "userId", "vendorId"].filter((f) => has(data, f));
      if (remove.length === 0) return { kind: "clean" };
      return {
        kind: "change", remove,
        // createdAt (public, unchanged) is copied too: the seller question list
        // pages newest-first over this companion (app/api/seller/questions).
        // A legacy question without one is indexed with null (listed last).
        moves: Object.keys(move).length
          ? [{ companion: "productQuestionsPrivate", companionId: id, fields: { ...move, productId: data.productId, createdAt: has(data, "createdAt") ? data.createdAt : null } }]
          : [],
      };
    }
    case "reviews": {
      if (unexpected(data, REVIEW_KNOWN)) return { kind: "refuse", reason: "unexpected-field" };
      if (!isNonEmptyString(data.productId)) return { kind: "refuse", reason: "missing-product" };
      const remove = REVIEW_PRIVATE_FIELDS.filter((f) => has(data, f));
      if (remove.length === 0) return { kind: "clean" };
      for (const f of ["userId", "orderId", "vendorId"]) {
        if (has(data, f) && data[f] !== "" && data[f] !== null && !isNonEmptyString(data[f])) return { kind: "refuse", reason: "malformed-owner" };
      }
      const uid = isNonEmptyString(data.userId) ? data.userId : null;
      const orderId = isNonEmptyString(data.orderId) ? data.orderId : null;
      const vendorId = isNonEmptyString(data.vendorId) ? data.vendorId : null;
      const moves: Move[] = [];
      // Every review keeps its OWN private identity record, keyed by the
      // review id — so two (or more) historical reviews by one customer for
      // one order + product never compete for a single slot, and none is
      // merged, hidden or dropped (lib/reviews/reviewKey.ts LEGACY_IDENTITY_PREFIX).
      if (uid || orderId || vendorId) {
        moves.push({ companion: REVIEWS_PRIVATE, companionId: legacyIdentityId(id), fields: { reviewId: id, userId: uid, orderId, productId: data.productId, vendorId } });
      }
      if (uid && orderId) {
        // The duplicate guard app/api/mobile/reviews checks. Its identity
        // fields are the hash inputs (equal for every review that maps here);
        // the review ids are ADDED to legacyReviewIds, never replaced, so a
        // guard the API already created (reviewId) or several historical
        // duplicates are all recorded without overwriting anything.
        moves.push({
          companion: REVIEWS_PRIVATE, companionId: reviewKey(uid, orderId, data.productId),
          fields: { userId: uid, orderId, productId: data.productId }, union: { legacyReviewIds: id },
        });
      }
      return { kind: "change", remove: [...remove], moves };
    }
    case "settings": {
      if (id !== "global") return { kind: "refuse", reason: "unexpected-settings-document" };
      if (unexpected(data, SETTINGS_KNOWN)) return { kind: "refuse", reason: "unexpected-field" };
      const move: Record<string, unknown> = {};
      for (const f of SETTINGS_MOVE_TO_ADMIN) if (has(data, f)) move[f] = data[f];
      if (has(data, "commissionRate") && typeof data.commissionRate !== "number") return { kind: "refuse", reason: "malformed-value" };
      if (has(data, "commissionEnabled") && typeof data.commissionEnabled !== "boolean") return { kind: "refuse", reason: "malformed-value" };
      // UPI VPA (lib/upiVpa.ts): published only while UPI is ON. A VPA left on
      // a disabled document is removed (not moved: it is the payee address,
      // re-entered when UPI is switched on again). An enabled document with a
      // malformed VPA is refused for a human to fix — never silently changed.
      if (data.upiEnabled === true && has(data, "upiVpa") && !isValidUpiVpa(data.upiVpa)) return { kind: "refuse", reason: "malformed-value" };
      const staleVpa = data.upiEnabled !== true && has(data, "upiVpa");
      const remove: string[] = [...SETTINGS_MOVE_TO_ADMIN, ...SETTINGS_REMOVE].filter((f) => has(data, f));
      if (staleVpa) remove.push("upiVpa");
      if (remove.length === 0) return { kind: "clean" };
      return { kind: "change", remove, moves: Object.keys(move).length ? [{ companion: "adminSettings", companionId: "global", fields: move }] : [] };
    }
    case "vendors_public": {
      if (unexpected(data, VENDOR_PUBLIC_KNOWN)) return { kind: "refuse", reason: "unexpected-field" };
      if (has(data, "uid") && data.uid !== id) return { kind: "refuse", reason: "ambiguous-owner" };
      const remove: string[] = VENDOR_PUBLIC_LEGACY_FIELDS.filter((f) => has(data, f));
      // Suppression metadata (operator identity, internal reason, time, prior
      // status) MOVES, values unchanged, to the admin-only
      // vendorPublicSuppressions/{id}; status "Blocked" stays public. Metadata
      // on a profile that is not Blocked, or without the prior status a
      // restore needs, is inconsistent: refused for a human, never guessed.
      const suppression = VENDOR_PUBLIC_SUPPRESSION_FIELDS.filter((f) => has(data, f));
      const moves: Move[] = [];
      if (suppression.length > 0) {
        if (data.status !== "Blocked" || !isNonEmptyString(data.statusBeforeSuppression)) return { kind: "refuse", reason: "inconsistent-suppression" };
        moves.push({ companion: VENDOR_PUBLIC_SUPPRESSION_COMPANION, companionId: id, fields: Object.fromEntries(suppression.map((f) => [f, data[f]])) });
        remove.push(...suppression);
      }
      return remove.length ? { kind: "change", remove, moves } : { kind: "clean" };
    }
    case "products": {
      const moves: Move[] = [];
      const remove: string[] = [];
      if (has(data, "costPrice")) {
        if (!isNonEmptyString(data.vendorId)) return { kind: "refuse", reason: "ambiguous-owner" };
        const c = data.costPrice;
        if (c !== null && !(typeof c === "number" && Number.isFinite(c) && c >= 0)) return { kind: "refuse", reason: "malformed-value" };
        remove.push("costPrice");
        if (c !== null) moves.push({ companion: "productPrivate", companionId: id, fields: { costPrice: c, vendorId: data.vendorId } });
      }
      if (has(data, "moderatedBy")) {
        if (data.moderatedBy !== null && !isNonEmptyString(data.moderatedBy)) return { kind: "refuse", reason: "malformed-value" };
        remove.push("moderatedBy");
        if (data.moderatedBy !== null) moves.push({ companion: "productModerationPrivate", companionId: id, fields: { moderatedBy: data.moderatedBy } });
      }
      return remove.length ? { kind: "change", remove, moves } : { kind: "clean" };
    }
  }
}

/** Value equality for companion checks (Firestore Timestamps compare by value). */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const eq = (a as { isEqual?: (o: unknown) => boolean } | null)?.isEqual;
  return typeof eq === "function" && b !== null && typeof b === "object" && eq.call(a, b);
}

/** A companion that already holds a DIFFERENT value for a moved field is a conflict. */
export function companionConflict(existing: Data | undefined, fields: Record<string, unknown>): boolean {
  if (!existing) return false;
  return Object.entries(fields).some(([k, v]) => has(existing, k) && !sameValue(existing[k], v));
}

export type FieldOps = { deleteField: () => unknown; serverTimestamp: () => unknown; arrayUnion: (...values: unknown[]) => unknown };

export type CollectionReport = {
  scanned: number;
  clean: number;
  wouldChange: number;
  changed: number;
  refused: number;
  refusedReasons: Record<string, number>;
  fieldCounts: Record<string, number>;
  truncated: boolean;
  /**
   * productQuestions: questions whose existing companion names a seller other
   * than the product's current seller. Left untouched (NOT migrated or
   * re-indexed); reported in dry run and apply. Counts only.
   */
  sellerMismatch: number;
};

export type RunResult = {
  ok: boolean;
  mode: "dry-run" | "apply";
  status: "complete" | "refused-preflight" | "stopped";
  stopCode?: string;
  collections: Partial<Record<CleanCollection, CollectionReport>>;
};

function emptyReport(): CollectionReport {
  return { scanned: 0, clean: 0, wouldChange: 0, changed: 0, refused: 0, refusedReasons: {}, fieldCounts: {}, truncated: false, sellerMismatch: 0 };
}

export type RunOptions = {
  collections: CleanCollection[];
  apply: boolean;
  operator: string;
  pageSize: number;
  maxDocs: number;
};

export type RunHooks = {
  /** After the complete preflight, before the first write (tests simulate concurrent edits). */
  afterPreflight?(): Promise<void> | void;
  /** Inside the transaction, after the document was read (tests inject failures/races). */
  afterRead?(collection: CleanCollection, ref: DocumentReference, attempt: number): Promise<void> | void;
};

async function* pages(db: Firestore, collection: CleanCollection, pageSize: number, maxDocs: number) {
  let last: string | undefined;
  let seen = 0;
  while (seen < maxDocs) {
    const want = Math.min(pageSize, maxDocs - seen);
    let q = db.collection(collection).orderBy("__name__").limit(want);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    if (snap.empty) return;
    seen += snap.size;
    last = snap.docs[snap.docs.length - 1].id;
    yield snap.docs;
    if (snap.size < want) return; // end of collection
  }
  // Reached maxDocs: is there more?
  const more = await db.collection(collection).orderBy("__name__").startAfter(last ?? "").limit(1).select().get();
  if (!more.empty) yield "truncated" as const;
}

/** Plan + companion checks for one document (reads only). */
/**
 * productQuestions only: make sure productQuestionsPrivate/{id} indexes the
 * question for the seller question list (vendorId + createdAt; app/api/
 * seller/questions pages newest-first over it). The seller is the public
 * vendorId being moved, else one the companion already holds, else the
 * PRODUCT's current vendorId (questions from before vendorId was stored).
 * Adds companion fields only — nothing on the public question changes beyond
 * the planned removal. A question whose product has no seller stays unindexed.
 *
 * An EXISTING companion is checked first, whether or not it already looks
 * indexed, and is never overwritten: a companion with NO productId refuses
 * (companion-missing-product; never filled in); a productId or createdAt that
 * differs from the question's refuses (companion-conflict); a missing
 * createdAt is the normal not-yet-indexed state. A vendorId that is not the
 * product's CURRENT seller (e.g. after an ownership transfer — the seller
 * list already treats the product as authoritative) is NON-BLOCKING and
 * reported (sellerMismatch): the companion is left exactly as it is — no
 * re-pin, no createdAt, no movedAt — and the public private fields are still
 * removed, but only when no value would be lost: every public userId /
 * vendorId must already be held, identically, by the companion (a different
 * value refuses as companion-conflict; a missing one refuses as
 * seller-mismatch-unpreserved, since the companion may not be modified).
 * A product that no longer exists cannot be checked for its seller.
 */
async function withQuestionIndex(db: Firestore, read: (r: DocumentReference) => Promise<Data | undefined>, id: string, data: Data, plan: Plan): Promise<Plan> {
  if (plan.kind === "refuse") return plan;
  if (!isNonEmptyString(data.productId) || data.productId.includes("/")) return plan;
  const companion = await read(db.collection("productQuestionsPrivate").doc(id));
  const moves = plan.kind === "change" ? [...plan.moves] : [];
  const i = moves.findIndex((m) => m.companion === "productQuestionsPrivate");
  const planned = i >= 0 ? moves[i].fields : {};
  const createdAt = has(data, "createdAt") ? data.createdAt : null;
  // The product's current seller: needed to check an existing companion, or
  // to index a question that carries no seller of its own.
  const productOwner = companion !== undefined || !isNonEmptyString(planned.vendorId)
    ? await (async () => { const p = await read(db.collection("products").doc(data.productId as string)); return isNonEmptyString(p?.vendorId) ? p!.vendorId : null; })()
    : null;
  if (companion !== undefined) {
    // Every current writer (app/api/products/[id]/questions, .../answer)
    // stores productId, so an existing companion WITHOUT one is old or
    // hand-edited data the tool cannot vouch for: refused (blocking), never
    // filled in — checked before every other companion rule, so neither the
    // index path nor the seller-mismatch exception can adopt it.
    if (!has(companion, "productId")) return { kind: "refuse", reason: "companion-missing-product" };
    if (!sameValue(companion.productId, data.productId)) return { kind: "refuse", reason: "companion-conflict" };
    if (has(companion, "createdAt") && !sameValue(companion.createdAt, createdAt)) return { kind: "refuse", reason: "companion-conflict" };
    if (productOwner && has(companion, "vendorId") && companion.vendorId !== productOwner) {
      // Values the planned MOVE would copy from the public question: they may
      // only be removed if the (untouchable) companion already holds them.
      for (const f of ["userId", "vendorId"]) {
        if (!has(planned, f)) continue;
        if (!has(companion, f)) return { kind: "refuse", reason: "seller-mismatch-unpreserved" };
        if (!sameValue(companion[f], planned[f])) return { kind: "refuse", reason: "companion-conflict" };
      }
      const otherMoves = moves.filter((m) => m.companion !== "productQuestionsPrivate");
      return plan.kind === "change"
        ? { kind: "change", remove: plan.remove, moves: otherMoves, sellerMismatch: true }
        : { kind: "clean", sellerMismatch: true };
    }
  }
  const vendorId = isNonEmptyString(planned.vendorId) ? planned.vendorId
    : isNonEmptyString(companion?.vendorId) ? companion!.vendorId
    : productOwner;
  if (!vendorId) return plan;
  const indexed = companion && isNonEmptyString(companion.vendorId) && has(companion, "createdAt") && i < 0;
  if (indexed) return plan;
  const fields = { ...planned, vendorId, productId: data.productId, createdAt };
  if (i >= 0) moves[i] = { ...moves[i], fields }; else moves.push({ companion: "productQuestionsPrivate", companionId: id, fields });
  return { kind: "change", remove: plan.kind === "change" ? plan.remove : [], moves };
}

async function evaluate(db: Firestore, read: (r: DocumentReference) => Promise<Data | undefined>, collection: CleanCollection, id: string, data: Data): Promise<Plan> {
  let plan = planDocument(collection, id, data);
  if (collection === "productQuestions") plan = await withQuestionIndex(db, read, id, data, plan);
  if (plan.kind !== "change") return plan;
  for (const m of plan.moves) {
    const existing = await read(db.collection(m.companion).doc(m.companionId));
    if (companionConflict(existing, m.fields)) return { kind: "refuse", reason: "companion-conflict" };
  }
  return plan;
}

const sameRemoval = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

export async function runCleanup(db: Firestore, opts: RunOptions, ops: FieldOps, hooks: RunHooks = {}): Promise<RunResult> {
  const result: RunResult = { ok: true, mode: opts.apply ? "apply" : "dry-run", status: "complete", collections: {} };
  const plainRead = async (r: DocumentReference) => { const s = await r.get(); return s.exists ? (s.data() as Data) : undefined; };

  // ---- Pass 1: preflight (reads only), every selected collection. ----
  const planned: { collection: CleanCollection; ref: DocumentReference; remove: string[]; sellerMismatch: boolean }[] = [];
  const companionClaims = new Map<string, string>();
  for (const collection of opts.collections) {
    const rep = emptyReport();
    result.collections[collection] = rep;
    for await (const page of pages(db, collection, opts.pageSize, opts.maxDocs)) {
      if (page === "truncated") { rep.truncated = true; break; }
      for (const doc of page) {
        rep.scanned++;
        let plan = await evaluate(db, plainRead, collection, doc.id, doc.data() as Data);
        // Two documents in this run moving DIFFERENT values to the same
        // companion is ambiguous: refuse rather than let one overwrite the
        // other. (Duplicate historical reviews share a guard with EQUAL
        // identity fields and only add their ids to it, so they pass.)
        if (plan.kind === "change") {
          for (const m of plan.moves) {
            const k = `${m.companion}/${m.companionId}`;
            const prev = companionClaims.get(k);
            if (prev !== undefined && prev !== JSON.stringify(m.fields)) { plan = { kind: "refuse", reason: "duplicate-companion" }; break; }
            companionClaims.set(k, JSON.stringify(m.fields));
          }
        }
        if (plan.kind !== "refuse" && plan.sellerMismatch) rep.sellerMismatch++;
        if (plan.kind === "clean") rep.clean++;
        else if (plan.kind === "refuse") { rep.refused++; rep.refusedReasons[plan.reason] = (rep.refusedReasons[plan.reason] || 0) + 1; }
        else {
          rep.wouldChange++;
          for (const f of plan.remove) rep.fieldCounts[f] = (rep.fieldCounts[f] || 0) + 1;
          if (plan.remove.length === 0) rep.fieldCounts["(seller-index-only)"] = (rep.fieldCounts["(seller-index-only)"] || 0) + 1;
          planned.push({ collection, ref: doc.ref, remove: plan.remove, sellerMismatch: plan.sellerMismatch === true });
        }
      }
    }
  }
  const anyRefused = Object.values(result.collections).some((r) => r!.refused > 0);
  const anyTruncated = Object.values(result.collections).some((r) => r!.truncated);
  // The same preflight verdict in BOTH modes: a dry run that refused a
  // document or stopped at --max-docs did not inspect (or cannot clean) every
  // document, so it must not report success.
  if (anyRefused || anyTruncated) {
    result.ok = false;
    result.status = "refused-preflight";
    result.stopCode = anyRefused ? "preflight-refusal" : "max-docs-reached";
    return result; // NOTHING written
  }
  if (!opts.apply) return result; // complete, clean dry run

  // ---- Pass 2: apply, one transaction per document, re-validated. ----
  if (hooks.afterPreflight) await hooks.afterPreflight();
  for (const item of planned) {
    const rep = result.collections[item.collection]!;
    let attempt = 0;
    try {
      const outcome = await db.runTransaction(async (tx: Transaction) => {
        attempt++;
        const snap = await tx.get(item.ref);
        if (hooks.afterRead) await hooks.afterRead(item.collection, item.ref, attempt);
        if (!snap.exists) return "vanished" as const;
        const txRead = async (r: DocumentReference) => { const s = await tx.get(r); return s.exists ? (s.data() as Data) : undefined; };
        const plan = await evaluate(db, txRead, item.collection, snap.id, snap.data() as Data);
        if (plan.kind === "clean") return "already-clean" as const;
        if (plan.kind === "refuse") return "refused" as const;
        if (!sameRemoval(plan.remove, item.remove)) return "changed-during-run" as const;
        // The seller-mismatch verdict (re-validated here) must match the
        // preflight's: the reported count always describes what was written.
        if ((plan.sellerMismatch === true) !== item.sellerMismatch) return "changed-during-run" as const;
        const now = ops.serverTimestamp();
        for (const m of plan.moves) {
          const unions = Object.fromEntries(Object.entries(m.union || {}).map(([k, v]) => [k, ops.arrayUnion(v)]));
          tx.set(db.collection(m.companion).doc(m.companionId), { ...m.fields, ...unions, movedAt: now, movedBy: OPERATION }, { merge: true });
        }
        const removal: Data = {};
        for (const f of plan.remove) removal[f] = ops.deleteField();
        // update(): never creates, never touches other fields. An index-only
        // plan (productQuestions) removes nothing and leaves the document alone.
        if (plan.remove.length > 0) tx.update(item.ref, removal);
        return "changed" as const;
      }, { maxAttempts: 5 });
      if (outcome === "changed") rep.changed++;
      else if (outcome === "already-clean" || outcome === "vanished") { /* nothing to do */ }
      else {
        result.ok = false;
        result.status = "stopped";
        result.stopCode = outcome;
        break;
      }
    } catch (error) {
      result.ok = false;
      result.status = "stopped";
      result.stopCode = `write-failed:${safeErrorCode(error)}`;
      break;
    }
  }

  // One audit entry per apply run: counts and field names only.
  const totals = Object.fromEntries(Object.entries(result.collections).map(([c, r]) => [c, { changed: r!.changed, fieldCounts: r!.fieldCounts, sellerMismatch: r!.sellerMismatch }]));
  try {
    await db.collection("audit_logs").add({
      action: AUDIT_ACTION, operation: OPERATION, operator: opts.operator,
      status: result.status, ...(result.stopCode ? { stopCode: result.stopCode } : {}),
      totals, createdAt: ops.serverTimestamp(),
    });
  } catch (error) {
    result.ok = false;
    result.stopCode = result.stopCode || `audit-failed:${safeErrorCode(error)}`;
  }
  return result;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

export type Cli =
  | { ok: true; project: string; apply: boolean; operator: string; collections: CleanCollection[]; pageSize: number; maxDocs: number }
  | { ok: false; error: string };

export function parseCli(argv: string[]): Cli {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") { out.apply = true; continue; }
    if (["--project", "--operator", "--collections", "--page-size", "--max-docs"].includes(a)) {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) return { ok: false, error: `missing-value:${a}` };
      out[a.slice(2)] = v;
      continue;
    }
    return { ok: false, error: "unknown-argument" };
  }
  if (typeof out.project !== "string") return { ok: false, error: "missing-project" };
  if (typeof out.operator !== "string" || !isValidOperator(out.operator)) return { ok: false, error: "invalid-operator" };
  const collections = typeof out.collections === "string" ? out.collections.split(",").map((s) => s.trim()) : [...ALLOWED_COLLECTIONS];
  if (collections.length === 0 || collections.some((c) => !(ALLOWED_COLLECTIONS as readonly string[]).includes(c)) || new Set(collections).size !== collections.length) {
    return { ok: false, error: "collection-not-allowed" };
  }
  const num = (v: unknown, def: number, max: number) => {
    if (v === undefined) return def;
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 && n <= max ? n : NaN;
  };
  const pageSize = num(out["page-size"], 100, PAGE_SIZE_MAX);
  const maxDocs = num(out["max-docs"], 5000, MAX_DOCS_LIMIT);
  if (Number.isNaN(pageSize) || Number.isNaN(maxDocs)) return { ok: false, error: "invalid-bound" };
  return { ok: true, project: out.project, apply: out.apply === true, operator: out.operator, collections: collections as CleanCollection[], pageSize, maxDocs };
}

/** Environment gate: emulator + expected demo project only in this build. */
export function checkEnvironment(project: string, env: NodeJS.ProcessEnv): { ok: true } | { ok: false; error: string } {
  if (project !== EXPECTED_PROJECT_ID) return { ok: false, error: "unexpected-project" };
  const host = env.FIRESTORE_EMULATOR_HOST;
  if (!host) return { ok: false, error: PRODUCTION_ENABLED ? "production-not-implemented" : "production-disabled" };
  if (!isLocalEmulatorHost(host)) return { ok: false, error: "emulator-host-not-local" };
  if (env.GCLOUD_PROJECT && env.GCLOUD_PROJECT !== project) return { ok: false, error: "project-mismatch" };
  return { ok: true };
}

async function main() {
  const cli = parseCli(process.argv.slice(2));
  if (!cli.ok) { console.error(`REFUSED: ${cli.error}. Nothing was changed.`); process.exit(2); }
  const gate = checkEnvironment(cli.project, process.env);
  if (!gate.ok) { console.error(`REFUSED: ${gate.error}. Nothing was changed.`); process.exit(2); }
  const { initializeApp } = await import("firebase-admin/app");
  const { getFirestore, FieldValue } = await import("firebase-admin/firestore");
  const db = getFirestore(initializeApp({ projectId: cli.project }));
  const result = await runCleanup(db, cli, {
    deleteField: () => FieldValue.delete(), serverTimestamp: () => FieldValue.serverTimestamp(), arrayUnion: (...v) => FieldValue.arrayUnion(...v),
  });
  console.log(JSON.stringify(result, null, 1));
  if (!result.ok) {
    console.error(result.status === "refused-preflight" ? "STOPPED at preflight. Nothing was changed." : `INCOMPLETE (${result.stopCode}). Re-run is safe.`);
    process.exit(1);
  }
}

const invokedDirectly = (() => {
  try { return process.argv[1] && /clean-public-collection-private-fields\.ts$/.test(process.argv[1].replace(/\\/g, "/")); } catch { return false; }
})();
if (invokedDirectly) main().catch((e) => { console.error(`FAILED: ${safeErrorCode(e)}`); process.exit(1); });
