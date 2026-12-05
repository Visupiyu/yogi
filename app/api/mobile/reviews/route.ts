import { appVersionGate } from "@/lib/customerAppVersion";
import { randomUUID } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { verifyRequestUser } from "@/lib/serverAuth";
import { getAdminBucket, getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { isValidDocId, loadCustomerProfile } from "@/lib/customerAccount/customerGuards";
import { REVIEWS_PRIVATE, reviewKey } from "@/lib/reviews/reviewKey";

// ---------------------------------------------------------------------------
// /api/mobile/reviews — the Customer App's product reviews (reviews/{id}).
//
// The app used to write reviews/{id} itself, carrying the reviewer's uid, the
// order id, the seller uid and the reviewer's e-mail on a PUBLICLY readable
// document, and it found duplicates by querying those fields. Now:
//
// POST { orderId, productId, rating, review, photoPaths? } — the server checks
//   the order is the caller's, Delivered and contains the product, then in ONE
//   transaction creates the public review (name, product, rating, text,
//   photos, date — no identifiers) and the admin-only reviewsPrivate/{key}
//   record (uid, order, product, seller). That record is the duplicate guard:
//   a second review for the same customer + order + product gets 409.
//   Photos uploaded by the app to reviews/{uid}/… are moved to
//   reviewPhotos/{reviewId}/… so the public photo links never contain a uid.
//
// GET ?orderId= — which products of the caller's own order are already
//   reviewed (so the app can say "Already Reviewed" before uploading photos).
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 10;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const MAX_REVIEW_CHARS = 2000;
export const MAX_REVIEW_PHOTOS = 10;
const PHOTO_NAME = /^[A-Za-z0-9._-]{1,100}\.jpg$/;

type Data = Record<string, unknown>;

function orderHasProduct(order: Data, productId: string): Data | null {
  const items = Array.isArray(order.items) ? (order.items as Data[]) : [];
  return items.find((it) => it?.productId === productId || it?.id === productId) || null;
}

const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");

/**
 * A review the Customer App wrote directly before this route existed still
 * carries userId / orderId / productId on the public document and has no
 * reviewsPrivate guard until scripts/ops/clean-public-collection-private-fields
 * migrates it. Equality-only query: served by Firestore's single-field indexes.
 */
function legacyReviewQuery(db: FirebaseFirestore.Firestore, uid: string, orderId: string, productId: string) {
  return db.collection("reviews").where("userId", "==", uid).where("orderId", "==", orderId).where("productId", "==", productId).limit(1);
}

/** The photo upload paths a caller may attach: only their own reviews/{uid}/<name>.jpg. */
export function ownPhotoPath(uid: string, path: unknown): string | null {
  if (typeof path !== "string") return null;
  const prefix = `reviews/${uid}/`;
  if (!path.startsWith(prefix)) return null;
  return PHOTO_NAME.test(path.slice(prefix.length)) ? path : null;
}

function downloadUrl(bucket: string, path: string, token: string): string {
  return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(path)}?alt=media&token=${token}`;
}

export async function GET(request: Request) {
  // Outdated Customer App builds are told to update (lib/customerAppVersion).
  const outdated = appVersionGate(request, { mobileOnly: true });
  if (outdated) return outdated;
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    const orderId = new URL(request.url).searchParams.get("orderId") || "";
    if (!isValidDocId(orderId)) return Response.json({ error: "Order not found." }, { status: 404 });
    const db = getAdminDb();
    const order = await db.collection("orders").doc(orderId).get();
    if (!order.exists || order.get("userId") !== requester.uid) return Response.json({ error: "Order not found." }, { status: 404 });
    const items = Array.isArray(order.get("items")) ? (order.get("items") as Data[]) : [];
    const productIds = [...new Set(items.map((it) => (typeof it?.productId === "string" ? it.productId : typeof it?.id === "string" ? it.id : "")).filter(isValidDocId))];
    if (productIds.length === 0) return Response.json({ reviewedProductIds: [] });
    const snaps = await db.getAll(...productIds.map((p) => db.collection(REVIEWS_PRIVATE).doc(reviewKey(requester.uid, orderId, p))));
    // Legacy (un-migrated) reviews of this order by this customer count too.
    const legacy = await db.collection("reviews").where("orderId", "==", orderId).where("userId", "==", requester.uid).select("productId").get();
    const legacyProducts = new Set(legacy.docs.map((d) => d.get("productId")));
    return Response.json({ reviewedProductIds: productIds.filter((p, i) => snaps[i].exists || legacyProducts.has(p)) });
  } catch (error) {
    console.error("mobile review status failed:", (error as { code?: unknown })?.code ?? "unknown");
    return Response.json({ error: "Could not load review status." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const copied: string[] = [];
  // Outdated Customer App builds are told to update (lib/customerAppVersion).
  const outdated = appVersionGate(request, { mobileOnly: true });
  if (outdated) return outdated;
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!(await isWithinRateLimit("mobile-review-create", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }

    let body: Data;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }
    const orderId = typeof body.orderId === "string" ? body.orderId : "";
    const productId = typeof body.productId === "string" ? body.productId : "";
    if (!isValidDocId(orderId) || !isValidDocId(productId)) return Response.json({ error: "Order or product not found." }, { status: 404 });
    const rating = Number(body.rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) return Response.json({ error: "Choose a rating from 1 to 5 stars." }, { status: 400 });
    const review = typeof body.review === "string" ? body.review.trim() : "";
    if (review.length > MAX_REVIEW_CHARS) return Response.json({ error: `Write a review of up to ${MAX_REVIEW_CHARS} characters.` }, { status: 400 });
    const rawPhotos = body.photoPaths === undefined ? [] : body.photoPaths;
    if (!Array.isArray(rawPhotos) || rawPhotos.length > MAX_REVIEW_PHOTOS) return Response.json({ error: "Too many photos." }, { status: 400 });
    const photoPaths = rawPhotos.map((p) => ownPhotoPath(requester.uid, p));
    if (photoPaths.some((p) => p === null) || new Set(photoPaths).size !== photoPaths.length) {
      return Response.json({ error: "Invalid photo." }, { status: 400 });
    }

    const db = getAdminDb();
    const profile = await loadCustomerProfile(db, requester.uid);
    if (profile.blocked) return Response.json({ error: "Your account can't post reviews. Please contact support." }, { status: 403 });

    const orderRef = db.collection("orders").doc(orderId);
    const keyRef = db.collection(REVIEWS_PRIVATE).doc(reviewKey(requester.uid, orderId, productId));
    const reviewRef = db.collection("reviews").doc();

    // Cheap pre-checks (re-checked inside the transaction) so a duplicate or
    // ineligible review never moves any photo.
    const [orderSnap0, key0, legacy0] = await Promise.all([orderRef.get(), keyRef.get(), legacyReviewQuery(db, requester.uid, orderId, productId).get()]);
    if (!orderSnap0.exists || orderSnap0.get("userId") !== requester.uid) return Response.json({ error: "Order not found." }, { status: 404 });
    if (key0.exists || !legacy0.empty) return Response.json({ error: "You have already reviewed this product.", alreadyReviewed: true }, { status: 409 });

    // Move photos to an opaque path (no uid) before the review exists.
    const photos: string[] = [];
    if (photoPaths.length > 0) {
      const bucket = getAdminBucket();
      for (let i = 0; i < photoPaths.length; i++) {
        const dest = `reviewPhotos/${reviewRef.id}/${i}.jpg`;
        const token = randomUUID();
        const src = bucket.file(photoPaths[i]!);
        const [exists] = await src.exists();
        if (!exists) throw Object.assign(new Error("photo missing"), { status: 400 });
        await src.copy(bucket.file(dest));
        copied.push(dest);
        await bucket.file(dest).setMetadata({ contentType: "image/jpeg", metadata: { firebaseStorageDownloadTokens: token } });
        photos.push(downloadUrl(bucket.name, dest, token));
      }
    }

    type Outcome = { kind: "ok" } | { kind: "error"; status: number; error: string; alreadyReviewed?: boolean };
    const outcome = await db.runTransaction<Outcome>(async (tx) => {
      // The guard, plus any LEGACY review the Customer App wrote directly
      // (before this route) for the same customer + order + product, which
      // has no guard until the cleanup tool migrates it. Both are read inside
      // this transaction, so a concurrent submission cannot slip between the
      // check and the create. Identity comes from the verified token only.
      const [orderSnap, keySnap, legacySnap] = await Promise.all([
        tx.get(orderRef),
        tx.get(keyRef),
        tx.get(legacyReviewQuery(db, requester.uid, orderId, productId)),
      ]);
      if (!orderSnap.exists || orderSnap.get("userId") !== requester.uid) return { kind: "error", status: 404, error: "Order not found." };
      if (keySnap.exists || !legacySnap.empty) return { kind: "error", status: 409, error: "You have already reviewed this product.", alreadyReviewed: true };
      const order = orderSnap.data() as Data;
      if (order.status !== "Delivered") return { kind: "error", status: 403, error: "You can review a product once it has been delivered to you." };
      const item = orderHasProduct(order, productId);
      if (!item) return { kind: "error", status: 404, error: "This product is not in that order." };
      const productSnap = await tx.get(db.collection("products").doc(productId));
      const product = productSnap.exists ? (productSnap.data() as Data) : {};
      if (product.vendorId === requester.uid) return { kind: "error", status: 403, error: "You can't review your own product." };

      const now = Timestamp.now();
      tx.create(reviewRef, {
        productId,
        productName: text(item.name, 300) || text(product.title, 300) || text(product.name, 300),
        vendorName: text(product.vendorName, 200) || text(item.vendorName, 200),
        customerName: text(order.customerName, 100) || profile.displayName,
        rating,
        review,
        photos,
        createdAt: now,
      });
      tx.create(keyRef, {
        reviewId: reviewRef.id,
        userId: requester.uid,
        orderId,
        productId,
        vendorId: typeof product.vendorId === "string" ? product.vendorId : null,
        createdAt: now,
      });
      return { kind: "ok" };
    });

    if (outcome.kind === "error") {
      await removeCopies(copied);
      return Response.json({ error: outcome.error, ...(outcome.alreadyReviewed ? { alreadyReviewed: true } : {}) }, { status: outcome.status });
    }
    // The originals under reviews/{uid}/ are no longer referenced anywhere.
    if (photoPaths.length > 0) {
      const bucket = getAdminBucket();
      await Promise.all(photoPaths.map((p) => bucket.file(p!).delete().catch(() => undefined)));
    }
    return Response.json({ success: true, id: reviewRef.id });
  } catch (error) {
    await removeCopies(copied);
    if ((error as { status?: number })?.status === 400) return Response.json({ error: "Invalid photo." }, { status: 400 });
    console.error("mobile review create failed:", (error as { code?: unknown })?.code ?? "unknown");
    return Response.json({ error: "Couldn't submit your review. Please try again." }, { status: 500 });
  }
}

async function removeCopies(paths: string[]) {
  if (paths.length === 0) return;
  try {
    const bucket = getAdminBucket();
    await Promise.all(paths.map((p) => bucket.file(p).delete().catch(() => undefined)));
  } catch {
    /* best effort */
  }
}
