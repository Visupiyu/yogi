import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { verifyRequestUser } from "@/lib/serverAuth";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { isValidDocId } from "@/lib/customerAccount/customerGuards";
import { ADMIN_QUESTION_ACTIONS } from "@/lib/reviews/adminQuestionActions";

// ---------------------------------------------------------------------------
// POST /api/admin/questions/[id] { action: "clear-answer" } — admin moderation
// of a product question's SELLER ANSWER.
//
// productQuestions has no browser write path at all (firestore.rules): asking
// goes through app/api/products/[id]/questions, answering through
// app/api/seller/questions/[id]/answer (the product's own approved seller),
// and the one admin action is here: take down an inappropriate seller answer.
//
// Allowed transition: Answered -> Pending, with answer "" and answeredAt
// removed. The customer's question, name, product and date are never changed,
// and the question stays publicly visible (it was the answer that was
// removed). The seller may answer again. A question that is not Answered is
// refused (409). Admin only (requester.isAdmin, the same custom claim
// firestore.rules' isAdmin() checks). Audited.
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 60;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) return Response.json({ error: "Please sign in." }, { status: 401 });
    if (!requester.isAdmin) return Response.json({ error: "Admins only." }, { status: 403 });
    if (!(await isWithinRateLimit("admin-question-moderation", requester.uid, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS))) {
      return Response.json({ error: "Too many requests. Please try again shortly." }, { status: 429 });
    }

    const { id } = await params;
    if (!isValidDocId(id)) return Response.json({ error: "Question not found." }, { status: 404 });
    let body: { action?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }
    if (!(ADMIN_QUESTION_ACTIONS as readonly unknown[]).includes(body?.action)) {
      return Response.json({ error: "Unknown action." }, { status: 400 });
    }

    const db = getAdminDb();
    const ref = db.collection("productQuestions").doc(id);
    const outcome = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return { status: 404, error: "Question not found." } as const;
      if (snap.get("status") !== "Answered") return { status: 409, error: "This question has no answer to remove." } as const;
      const now = Timestamp.now();
      // update(): only these three fields change; nothing else is touched.
      tx.update(ref, { answer: "", status: "Pending", answeredAt: FieldValue.delete() });
      tx.set(db.collection("audit_logs").doc(), {
        actorUid: requester.uid,
        actorEmail: requester.email || "",
        action: "question_answer_cleared",
        targetId: id,
        details: { productId: typeof snap.get("productId") === "string" ? snap.get("productId") : "" },
        createdAt: now,
      });
      return { status: 200 } as const;
    });
    if (outcome.status !== 200) return Response.json({ error: outcome.error }, { status: outcome.status });
    return Response.json({ success: true });
  } catch (error) {
    console.error("admin question moderation failed:", (error as { code?: unknown })?.code ?? "unknown");
    return Response.json({ error: "Couldn't update the question. Please try again." }, { status: 500 });
  }
}
