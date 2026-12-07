import { FieldPath, Timestamp, type Firestore, type Query } from "firebase-admin/firestore";
import { sellerEmailNotVerified } from "@/lib/sellerEmailVerification";
import { verifyRequestUser } from "@/lib/serverAuth";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { findSellerVendor } from "@/lib/sellerBusinessServer";
import { toSellerQuestion, type SellerQuestion } from "@/lib/reviews/publicReviews";
import {
  decodeCursor,
  encodeCursor,
  newestFirstCompare,
  parsePageLimit,
  sortValue,
  type Cursor,
  type SortValue,
} from "@/lib/reviews/sellerQuestionPage";

// ---------------------------------------------------------------------------
// GET /api/seller/questions?limit=&cursor= — the questions customers asked
// about the calling seller's OWN products, NEWEST FIRST, one page at a time.
//
// productQuestions is publicly readable, so it no longer carries a seller uid
// (lib/publicData/publicFieldPolicy.ts). The seller's questions are found
// through the admin-only productQuestionsPrivate companion (vendorId +
// createdAt, written by app/api/products/[id]/questions, the answer route
// and the cleanup tool), plus — until the cleanup tool has run — legacy
// questions that still carry a public vendorId. Both streams are read with the
// same order and cursor and merged (lib/reviews/sellerQuestionPage.ts).
//
// Bounded: per page at most 2 x (limit + 1) index documents, then `limit`
// question and product documents (getAll). No product list is read, so the
// number of products a seller has does not matter.
//
// Authorization: an APPROVED seller only (the same rule as answering —
// app/api/seller/questions/[id]/answer). The client supplies no product or
// seller ids: only the verified token decides whose questions are listed, and
// every returned question is re-checked against the PRODUCT's current owner.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 120;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

type Entry = { id: string; createdAt: SortValue };

function cursorValue(c: Cursor["c"]): unknown {
  switch (c.t) {
    case "null": return null;
    case "num": return c.v;
    case "str": return c.v;
    case "ts": return new Timestamp(c.s, c.n);
  }
}

async function readStream(db: Firestore, collection: string, uid: string, limit: number, cursor: Cursor | null): Promise<Entry[]> {
  let q: Query = db.collection(collection).where("vendorId", "==", uid)
    .orderBy("createdAt", "desc").orderBy(FieldPath.documentId(), "desc");
  if (cursor) q = q.startAfter(cursorValue(cursor.c), cursor.id);
  const snap = await q.select("createdAt").limit(limit + 1).get();
  return snap.docs.map((d) => ({ id: d.id, createdAt: sortValue(d.get("createdAt")) }));
}

export async function GET(request: Request) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    // Seller routes require a server-verified email (lib/sellerEmailVerification.ts).
    const unverified = sellerEmailNotVerified(requester);
    if (unverified) return unverified;
    if (!(await isWithinRateLimit("seller-questions-list", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }

    const params = new URL(request.url).searchParams;
    const limit = parsePageLimit(params.get("limit"));
    const rawCursor = params.get("cursor");
    const cursor = rawCursor ? decodeCursor(rawCursor) : null;
    if (limit === null || (rawCursor && !cursor)) return Response.json({ error: "Invalid page request." }, { status: 400 });

    const db = getAdminDb();
    const vendor = await findSellerVendor(db, requester.uid);
    if (vendor.kind !== "ok" || vendor.data.status !== "Approved") {
      return Response.json({ error: "Only approved sellers can view customer questions." }, { status: 403 });
    }

    const [indexed, legacy] = await Promise.all([
      readStream(db, "productQuestionsPrivate", requester.uid, limit, cursor),
      readStream(db, "productQuestions", requester.uid, limit, cursor),
    ]);
    // Merge the two identically-ordered streams; a question can appear in
    // both only transiently (it is the same question): keep one.
    const seen = new Set<string>();
    const merged = [...indexed, ...legacy].sort(newestFirstCompare).filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)));
    const page = merged.slice(0, limit);
    const hasMore = merged.length > limit;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? encodeCursor(last.createdAt, last.id) : null;

    const questions: SellerQuestion[] = [];
    if (page.length > 0) {
      const qSnaps = await db.getAll(...page.map((e) => db.collection("productQuestions").doc(e.id)));
      const productIds = [...new Set(qSnaps.map((s) => (s.exists ? s.get("productId") : null)).filter((p): p is string => typeof p === "string" && p.length > 0 && p.length <= 200 && !p.includes("/")))];
      const pSnaps = productIds.length ? await db.getAll(...productIds.map((p) => db.collection("products").doc(p))) : [];
      const owner = new Map(pSnaps.map((s) => [s.id, s.exists ? s.get("vendorId") : null]));
      for (const s of qSnaps) {
        // Listed only while the PRODUCT is still this seller's (the index
        // records the seller at question time; the product is authoritative).
        if (!s.exists || owner.get(s.get("productId")) !== requester.uid) continue;
        questions.push(toSellerQuestion(s.id, s.data() as Record<string, unknown>));
      }
    }
    return Response.json({ questions, hasMore, nextCursor });
  } catch (error) {
    console.error("seller questions list failed:", (error as { code?: unknown })?.code ?? "unknown");
    return Response.json({ error: "Could not load questions." }, { status: 500 });
  }
}
