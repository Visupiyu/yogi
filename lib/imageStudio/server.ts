// SERVER-ONLY (Admin SDK). Product Image Studio, Stage 1A (TEST ONLY): access,
// limits and processing for app/api/seller/image-studio/cutout.
//
// Checks, in order. Each one must pass, and anything missing, malformed or
// unreadable refuses the request:
//    1. a local emulator test (cutoutProvider.ts). Anywhere else, including
//       every Vercel deployment, the answer is "off" before anything is read;
//    2. the caller's verified sign-in, then a request rate limit;
//    3. exactly one seller record, with Approved status AND Approved KYC;
//    4. the control document: switched on, with this seller on its trial list;
//    5. the request ID, then the photo itself, which is rebuilt as a clean copy;
//    6. one transaction that repeats 3 and 4, then checks the request ID, the
//       seller's lock and all three limits, and reserves a cutout;
//    7. ONE provider call, never retried. Its mask is checked before use.
//
// Nothing here touches Storage or product data. Photos and masks stay in
// memory for one request. The only Firestore writes are the existing rate
// limiter's and:
//   imageStudioUsage/seller_{uid}            counts and the seller's lock
//   imageStudioUsage/total                   the count for all sellers
//   imageStudioRequests/{uid}_{requestId}    one record per request ID
// Those, and imageStudioControl/stage1a (which is only read here), have no
// Firestore rule, so browsers can't read or write them.
//
// Logs hold the request ID, a fixed code and the time taken: never a photo,
// mask, file name, token, seller detail or caught error.

import { createHash } from "node:crypto";
import type { DocumentReference, DocumentSnapshot, Firestore, Transaction } from "firebase-admin/firestore";
import sharp from "sharp";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { findSellerVendor } from "@/lib/sellerBusinessServer";
import { verifyRequestUser } from "@/lib/serverAuth";
import {
  CutoutNotStartedError,
  fakeCutoutProvider,
  isLocalTestEnvironment,
  type CutoutInput,
  type CutoutProvider,
  type CutoutResult,
} from "@/lib/imageStudio/cutoutProvider";
import {
  MAX_MASK_BYTES,
  MAX_SELLER_CUTOUTS_PER_DAY,
  MAX_SELLER_CUTOUTS_PER_MONTH,
  MAX_TOTAL_CUTOUTS_PER_MONTH,
  MAX_WORKING_BYTES,
  MAX_WORKING_SIDE,
  REQUEST_ID_HEADER,
  SOURCE_DIGEST_HEADER,
  STUDIO_ERRORS,
  StudioError,
  checkMaskFile,
  checkMaskPixels,
  checkWorkingCopy,
  isRequestId,
  type StudioErrorCode,
} from "@/lib/imageStudio/shared";

export const PROVIDER_TIMEOUT_MS = 20_000;
/** Much longer than the timeout, so a lock can't expire during normal processing. */
export const LOCK_MS = 120_000;

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const CUTOUT_RATE_LIMIT = 20;
const STATUS_RATE_LIMIT = 60;

// Don't keep decoded photos in the image library's cache.
sharp.cache(false);

/** Replaced only by tests, which call the handlers directly. The route passes nothing. */
export type StudioDeps = {
  provider: CutoutProvider;
  now: () => number;
  timeoutMs: number;
};
const DEFAULT_DEPS: StudioDeps = {
  provider: fakeCutoutProvider,
  now: Date.now,
  timeoutMs: PROVIDER_TIMEOUT_MS,
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

const NO_STORE = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

function log(requestId: string | null, code: StudioErrorCode | "OK", startedAt: number): void {
  console.info("image-studio", JSON.stringify({ requestId, code, ms: Date.now() - startedAt }));
}

function refusal(code: StudioErrorCode): Response {
  const { status, message } = STUDIO_ERRORS[code];
  return Response.json({ code, error: message }, { status, headers: NO_STORE });
}

/** Only our own codes get out. Any other failure is the same general refusal. */
const codeOf = (error: unknown): StudioErrorCode => (error instanceof StudioError ? error.code : "UNAVAILABLE");

// ------------------------------------------
// Access
// ------------------------------------------

const controlRef = (db: Firestore) => db.collection("imageStudioControl").doc("stage1a");

/** The trial list, or null unless the document is complete, valid and switched on. */
export function trialSellers(data: unknown): string[] | null {
  if (!data || typeof data !== "object") return null;
  const { enabled, mode, allowedSellerUids: list } = data as Record<string, unknown>;
  if (enabled !== true || mode !== "fake-test" || !Array.isArray(list)) return null;
  if (list.length < 1 || list.length > 50) return null;
  return list.every((uid) => typeof uid === "string" && uid.length > 0 && uid.trim() === uid) ? list : null;
}

/**
 * KYC must be recorded as Approved. kycStatusOf() (lib/sellerKyc.ts) uses the
 * account status when the KYC value is missing or unknown; that isn't proof of
 * approved KYC, so here it is refused. Both spellings are in use. If both are
 * present, both must say Approved.
 */
export function hasApprovedKyc(vendor: Record<string, unknown>): boolean {
  const recorded = [vendor.kycStatus, vendor.kycstatus].filter((value) => value !== undefined && value !== null);
  return recorded.length > 0 && recorded.every((value) => value === "Approved");
}

/** Reads only, so it can also run inside a transaction, before its writes. */
async function checkSellerAccess(db: Firestore, uid: string, tx?: Transaction): Promise<void> {
  const vendor = await findSellerVendor(db, uid, tx);
  if (vendor.kind !== "ok") throw new StudioError("SELLER_REQUIRED");
  if (vendor.data.status !== "Approved") throw new StudioError("SELLER_NOT_APPROVED");
  if (!hasApprovedKyc(vendor.data)) throw new StudioError("KYC_NOT_APPROVED");
  const control = tx ? await tx.get(controlRef(db)) : await controlRef(db).get();
  const allowed = trialSellers(control.data());
  if (!allowed) throw new StudioError("FEATURE_OFF");
  if (!allowed.includes(uid)) throw new StudioError("NOT_IN_TRIAL");
}

/** Checks 1 to 4. */
async function authorize(request: Request, limitName: string, limit: number): Promise<{ db: Firestore; uid: string }> {
  if (!isLocalTestEnvironment()) throw new StudioError("FEATURE_OFF");
  const user = await verifyRequestUser(request);
  if (!user) throw new StudioError("SIGN_IN");
  const db = getAdminDb();
  if (!(await isWithinRateLimit(limitName, user.uid, limit, RATE_LIMIT_WINDOW_MS))) {
    throw new StudioError("TOO_MANY_REQUESTS");
  }
  await checkSellerAccess(db, user.uid);
  return { db, uid: user.uid };
}

// ------------------------------------------
// Limits, the seller's lock and request IDs
// ------------------------------------------

/** The day and month in India (UTC+5:30, no daylight saving). */
export function periodsAt(now: number): { day: string; month: string } {
  const day = new Date(now + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return { day, month: day.slice(0, 7) };
}

type Count = { period: string; count: number };
type SellerUsage = { day: Count; month: Count; lock: { requestId: string; expiresAt: number } | null };
type RequestStatus = "reserved" | "succeeded" | "failed" | "ambiguous" | "not-started";

/** A saved count. A missing or malformed one is an error, never treated as 0. */
function readCount(value: unknown, format: RegExp): Count {
  const { period, count } = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  if (typeof period !== "string" || !format.test(period) || !Number.isSafeInteger(count) || (count as number) < 0) {
    throw new StudioError("UNAVAILABLE");
  }
  return { period, count: count as number };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-\d{2}$/;

/**
 * The saved count while its period lasts, then 0 for a new one. A saved period
 * AHEAD of this server's clock is kept: going back would reset the limit.
 */
const currentCount = (saved: Count, period: string): Count => (saved.period >= period ? saved : { period, count: 0 });

/** No document at all means nothing has been used yet. */
function readSellerUsage(snap: DocumentSnapshot, now: number): SellerUsage {
  const { day, month } = periodsAt(now);
  const data = snap.data();
  if (!data) return { day: { period: day, count: 0 }, month: { period: month, count: 0 }, lock: null };
  let lock: SellerUsage["lock"] = null;
  if (data.lock !== null) {
    const { requestId, expiresAt } = (data.lock ?? {}) as Record<string, unknown>;
    if (!isRequestId(requestId) || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
      throw new StudioError("UNAVAILABLE");
    }
    lock = { requestId, expiresAt };
  }
  return {
    day: currentCount(readCount(data.day, DAY), day),
    month: currentCount(readCount(data.month, MONTH), month),
    lock,
  };
}

function readTotalUsage(snap: DocumentSnapshot, now: number): Count {
  const { month } = periodsAt(now);
  const data = snap.data();
  return data ? currentCount(readCount(data.month, MONTH), month) : { period: month, count: 0 };
}

/** The first limit that's used up, if any. */
function limitReached(seller: SellerUsage, total: Count): StudioErrorCode | null {
  if (seller.day.count >= MAX_SELLER_CUTOUTS_PER_DAY) return "DAILY_LIMIT";
  if (seller.month.count >= MAX_SELLER_CUTOUTS_PER_MONTH) return "MONTHLY_LIMIT";
  return total.count >= MAX_TOTAL_CUTOUTS_PER_MONTH ? "TOTAL_LIMIT" : null;
}

const sellerUsageRef = (db: Firestore, uid: string) => db.collection("imageStudioUsage").doc(`seller_${uid}`);
const totalUsageRef = (db: Firestore) => db.collection("imageStudioUsage").doc("total");
const requestRef = (db: Firestore, uid: string, requestId: string): DocumentReference =>
  db.collection("imageStudioRequests").doc(`${uid}_${requestId}`);

/**
 * Check 6. Everything is read and written in ONE transaction, so simultaneous
 * requests can't share the last cutout, both hold the seller's lock or reuse a
 * request ID. The cutout is counted here, BEFORE any processing.
 *
 * An expired lock (say, from a crash) can be replaced. Its request might have
 * been processed, so it is marked ambiguous and stays counted.
 */
export async function reserveCutout(db: Firestore, uid: string, requestId: string, now: number): Promise<void> {
  await db.runTransaction(async (tx) => {
    await checkSellerAccess(db, uid, tx);
    const thisRequest = requestRef(db, uid, requestId);
    const requestSnap = await tx.get(thisRequest);
    const seller = readSellerUsage(await tx.get(sellerUsageRef(db, uid)), now);
    const total = readTotalUsage(await tx.get(totalUsageRef(db)), now);

    if (requestSnap.exists) throw new StudioError("DUPLICATE_REQUEST");
    if (seller.lock && seller.lock.expiresAt > now) throw new StudioError("ACTIVE_REQUEST");
    const limit = limitReached(seller, total);
    if (limit) throw new StudioError(limit);

    const abandoned = seller.lock ? requestRef(db, uid, seller.lock.requestId) : null;
    const abandonedSnap = abandoned ? await tx.get(abandoned) : null;

    // All reads are done; only writes from here.
    if (abandoned && abandonedSnap?.data()?.status === "reserved") {
      tx.update(abandoned, { status: "ambiguous" satisfies RequestStatus, code: "LOCK_EXPIRED", updatedAt: now });
    }
    const day = { period: seller.day.period, count: seller.day.count + 1 };
    const month = { period: seller.month.period, count: seller.month.count + 1 };
    const totalMonth = { period: total.period, count: total.count + 1 };
    tx.set(sellerUsageRef(db, uid), { day, month, lock: { requestId, expiresAt: now + LOCK_MS } });
    tx.set(totalUsageRef(db), { month: totalMonth });
    tx.set(thisRequest, {
      uid,
      status: "reserved" satisfies RequestStatus,
      code: null,
      // Where this cutout was counted, in case it has to be given back.
      day: day.period,
      month: month.period,
      totalMonth: totalMonth.period,
      createdAt: now,
      updatedAt: now,
    });
  });
}

/**
 * Records how a reserved request ended. Returns false, and changes nothing, if
 * it is no longer this seller's active request: its lock expired and another
 * request replaced it. Its result must then not be used.
 *
 *   succeeded, failed   counted, lock released
 *   ambiguous           counted, and the lock is LEFT to expire: the provider
 *                       may still be working, and only one may run at a time
 *   not-started         the ONLY one that gives the cutout back; lock released
 */
export async function finishCutout(
  db: Firestore,
  uid: string,
  requestId: string,
  status: Exclude<RequestStatus, "reserved">,
  code: StudioErrorCode | null,
  now: number
): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const thisRequest = requestRef(db, uid, requestId);
    const saved = (await tx.get(thisRequest)).data();
    const sellerSnap = await tx.get(sellerUsageRef(db, uid));
    const totalSnap = await tx.get(totalUsageRef(db));
    if (saved?.status !== "reserved" || !sellerSnap.exists || !totalSnap.exists) return false;
    const seller = readSellerUsage(sellerSnap, now);
    if (seller.lock?.requestId !== requestId) return false;

    tx.update(thisRequest, { status, code, updatedAt: now });
    if (status === "ambiguous") return true;
    if (status === "not-started") {
      // Only in the period it was counted in: never from a newer one.
      const giveBack = (count: Count, countedIn: unknown): Count =>
        count.period === countedIn ? { ...count, count: Math.max(0, count.count - 1) } : count;
      tx.set(sellerUsageRef(db, uid), {
        day: giveBack(seller.day, saved.day),
        month: giveBack(seller.month, saved.month),
        lock: null,
      });
      tx.set(totalUsageRef(db), { month: giveBack(readTotalUsage(totalSnap, now), saved.totalMonth) });
    } else {
      tx.update(sellerUsageRef(db, uid), { lock: null });
    }
    return true;
  });
}

// ------------------------------------------
// The photo and its mask
// ------------------------------------------

/** Reads the body, stopping as soon as it is too large, whatever Content-Length says. */
async function readBody(request: Request): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > MAX_WORKING_BYTES) throw new StudioError("WORKING_TOO_LARGE");
  const reader = request.body?.getReader();
  if (!reader) throw new StudioError("IMAGE_TYPE");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Uint8Array(Buffer.concat(chunks));
    size += value.byteLength;
    if (size > MAX_WORKING_BYTES) {
      await reader.cancel().catch(() => {});
      throw new StudioError("WORKING_TOO_LARGE");
    }
    chunks.push(value);
  }
}

/**
 * Checks the working copy, decodes it fully and rebuilds it as a new JPEG with
 * no metadata. The provider only ever gets this copy, never what was sent.
 */
export async function makeCleanCopy(bytes: Uint8Array): Promise<CutoutInput> {
  const { width, height } = checkWorkingCopy(bytes);
  let result: { data: Buffer; info: { width: number; height: number } };
  try {
    result = await sharp(bytes, { failOn: "warning", limitInputPixels: MAX_WORKING_SIDE * MAX_WORKING_SIDE })
      .jpeg({ quality: 95, chromaSubsampling: "4:4:4" })
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw new StudioError("IMAGE_DAMAGED");
  }
  if (result.info.width !== width || result.info.height !== height) throw new StudioError("WORKING_INVALID");
  const jpeg = new Uint8Array(result.data);
  return { jpeg, width, height, digest: sha256(jpeg) };
}

/**
 * Accepts a mask only for exactly this photo, whole and upright. Then checks
 * the file and its pixels, and rebuilds it, so nothing else from the
 * provider's file is passed on.
 */
export async function checkCutoutResult(result: CutoutResult, input: CutoutInput): Promise<Uint8Array<ArrayBuffer>> {
  const { width, height, digest } = input;
  const { frame, placement } = result;
  if (!(result.maskPng instanceof Uint8Array) || !frame || !placement) throw new StudioError("MASK_FORMAT");
  if (
    result.sourceDigest !== digest ||
    result.orientation !== 1 ||
    frame.width !== width ||
    frame.height !== height ||
    placement.left !== 0 ||
    placement.top !== 0 ||
    placement.width !== width ||
    placement.height !== height
  ) {
    throw new StudioError("MASK_MISALIGNED");
  }
  checkMaskFile(result.maskPng, width, height);

  let mask: { data: Buffer; info: { width: number; height: number; channels: number } };
  try {
    mask = await sharp(result.maskPng, { failOn: "warning", limitInputPixels: MAX_WORKING_SIDE * MAX_WORKING_SIDE })
      .toColourspace("b-w")
      .raw()
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw new StudioError("MASK_FORMAT");
  }
  if (mask.info.channels !== 1) throw new StudioError("MASK_FORMAT");
  if (mask.info.width !== width || mask.info.height !== height) throw new StudioError("MASK_SIZE");
  checkMaskPixels(mask.data, width, height);

  const png = await sharp(mask.data, { raw: { width, height, channels: 1 } }).toColourspace("b-w").png().toBuffer();
  if (png.length > MAX_MASK_BYTES) throw new StudioError("MASK_FORMAT");
  return new Uint8Array(png);
}

/** Calls the provider ONCE. If it runs out of time, we can't know what happened. */
async function callProvider(provider: CutoutProvider, input: CutoutInput, timeoutMs: number): Promise<CutoutResult> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new StudioError("TIMED_OUT"));
      controller.abort();
    }, timeoutMs);
  });
  try {
    return await Promise.race([provider.cutout(input, controller.signal), timeout]);
  } catch (error) {
    if (error instanceof CutoutNotStartedError) throw new StudioError("NOT_STARTED");
    if (error instanceof StudioError && error.code === "TIMED_OUT") throw error;
    // The provider's own error is dropped here: never logged, never returned.
    throw new StudioError("OUTCOME_UNKNOWN");
  } finally {
    clearTimeout(timer);
  }
}

function statusFor(code: StudioErrorCode): "failed" | "ambiguous" | "not-started" {
  if (code === "NOT_STARTED") return "not-started";
  return code === "TIMED_OUT" || code === "OUTCOME_UNKNOWN" ? "ambiguous" : "failed";
}

// ------------------------------------------
// Handlers
// ------------------------------------------

/** GET: whether this seller may use the studio, and what they have left. */
export async function handleStatus(request: Request, deps: Partial<StudioDeps> = {}): Promise<Response> {
  const { now } = { ...DEFAULT_DEPS, ...deps };
  const startedAt = Date.now();
  try {
    const { db, uid } = await authorize(request, "image-studio-status", STATUS_RATE_LIMIT);
    const time = now();
    const [sellerSnap, totalSnap] = await Promise.all([sellerUsageRef(db, uid).get(), totalUsageRef(db).get()]);
    const seller = readSellerUsage(sellerSnap, time);
    const total = readTotalUsage(totalSnap, time);
    return Response.json(
      {
        available: true,
        testOnly: true,
        remainingToday: Math.max(0, MAX_SELLER_CUTOUTS_PER_DAY - seller.day.count),
        remainingThisMonth: Math.max(0, MAX_SELLER_CUTOUTS_PER_MONTH - seller.month.count),
        // The total itself isn't the seller's to see.
        limitReached: limitReached(seller, total),
      },
      { headers: NO_STORE }
    );
  } catch (error) {
    const code = codeOf(error);
    log(null, code, startedAt);
    return refusal(code);
  }
}

/** POST: a working copy in, its checked mask out. */
export async function handleCutout(request: Request, deps: Partial<StudioDeps> = {}): Promise<Response> {
  const { provider, now, timeoutMs } = { ...DEFAULT_DEPS, ...deps };
  const startedAt = Date.now();
  let requestId: string | null = null;
  try {
    const { db, uid } = await authorize(request, "image-studio-cutout", CUTOUT_RATE_LIMIT);

    const id = request.headers.get(REQUEST_ID_HEADER);
    if (!isRequestId(id)) throw new StudioError("REQUEST_ID");
    requestId = id; // only a valid ID is ever logged
    if (request.headers.get("content-type") !== "image/jpeg") throw new StudioError("IMAGE_TYPE");
    const sent = await readBody(request);
    const input = await makeCleanCopy(sent);

    await reserveCutout(db, uid, id, now());

    let mask: Uint8Array<ArrayBuffer>;
    try {
      mask = await checkCutoutResult(await callProvider(provider, input, timeoutMs), input);
    } catch (error) {
      // The provider answered unless callProvider says otherwise, so an
      // unexpected error while checking its answer still counts as used.
      const code = error instanceof StudioError ? error.code : "MASK_FORMAT";
      // If this can't be saved, the cutout stays counted and the lock expires.
      const saved = await finishCutout(db, uid, id, statusFor(code), code, now());
      // Don't say it wasn't counted unless giving it back really worked.
      throw new StudioError(code === "NOT_STARTED" && !saved ? "OUTCOME_UNKNOWN" : code);
    }
    if (!(await finishCutout(db, uid, id, "succeeded", null, now()))) throw new StudioError("OUTCOME_UNKNOWN");

    log(requestId, "OK", startedAt);
    return new Response(mask, {
      headers: {
        ...NO_STORE,
        "Content-Type": "image/png",
        "Content-Length": String(mask.byteLength),
        // Ties the mask to the exact bytes the browser sent.
        [SOURCE_DIGEST_HEADER]: sha256(sent),
      },
    });
  } catch (error) {
    const code = codeOf(error);
    log(requestId, code, startedAt);
    return refusal(code);
  }
}
