import { verifyRequestUser } from "@/lib/serverAuth";
import { isWithinRateLimit } from "@/lib/rateLimit";
import { getAdminDb } from "@/lib/firebaseAdmin";
import { FieldValue, Timestamp, type Firestore, type Transaction } from "firebase-admin/firestore";
import { planModeration, type ModerationAction } from "@/lib/products/moderation";
import { productModerationStatus } from "@/lib/products/visibility";
import { findUnapprovedSellers, readSellerApproval, sellerIdOf } from "@/lib/sellerApproval";
import { rejectionNoticeFor } from "@/lib/products/rejectionNotice";
import {
  APPROVAL_REQUIREMENTS_CODE,
  actionNeedsApprovalRequirements,
  approvalRequirementsMessage,
  SELLER_NOT_APPROVED_CODE,
  actionNeedsApprovedSeller,
  sellerNotApprovedMessage,
  checkApprovalRequirements,
} from "@/lib/products/approvalRequirements";
import { PRODUCT_TAX_PRIVATE_COLLECTION, comboHsnApprovalError } from "@/lib/products/comboTax";
import { listingTypeOf } from "@/lib/products/setContents";

// ---------------------------------------------------------------------------
// ADMIN product moderation: approve / reject / block / unblock.
//
// Server-authoritative and ADMIN-ONLY (same check as the other admin routes:
// requester.isAdmin, which matches firestore.rules' isAdmin()). The client
// sends only the action and, for reject, a reason — never field values. The
// allowed transitions and the exact fields each one writes come from
// lib/products/moderation.ts, so this route cannot be used to make arbitrary
// product writes, and e.g. "block"/"unblock" can never publish a product that
// was never approved.
//
// Writes only: approvalStatus, approved, active, rejectionReason,
// moderatedAt (the moderating uid goes to the admin-only
// productModerationPrivate/{id}) (and archived:false when an admin rejects or
// blocks a product the seller had archived). Inside a transaction, so the
// transition is validated against the product's current state. The same
// transaction appends an audit_logs entry and notifies the seller. A
// rejection notice offers "edit and resubmit" only to a seller who can
// actually resubmit (sellerCanResubmit below); everyone else is told the
// listing is hidden pending seller verification.
//
// A product the seller resubmitted after rejection (app/api/seller/
// product-status) is simply "pending" again, so approve/reject apply to it
// exactly as to a new product.
//
// P2 (clear, no log): a SUCCESSFUL approve clears the seller-edit re-review
// markers (reReviewFields, reReviewRequestedAt) — the approval covers that
// edit — and keeps their previous values in this approval's audit entry
// (details.previousReReviewFields / previousReReviewRequestedAt). A REFUSED
// approval (any 4xx) writes nothing at all: no product change, no audit entry,
// no notification. Reject, block and unblock leave the markers as they are.
//
// Stage 6A (P1 / P1B / P3): approve and unblock — the two actions that put a
// product on sale — first check the product AS READ IN THIS TRANSACTION
// against the existing listing rules (lib/products/approvalRequirements.ts:
// the ₹499 minimum on every chargeable price, for every product; and for a
// Combo the Grocery restriction and orderable contents). A product that
// fails is refused with 409 APPROVAL_REQUIREMENTS_NOT_MET and the list of
// problems, and NOTHING is written (no product change, audit entry or
// notice): a pending / rejected product stays so, a blocked one stays
// blocked. This route is the only server path that approves or unblocks a
// product; admin browsers cannot write these fields (firestore.rules).
// ---------------------------------------------------------------------------

const RATE_LIMIT_MAX = 120;
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;

type Outcome =
  | { kind: "ok"; from: string; to: string }
  | { kind: "error"; status: number; error: string; code?: string; errors?: string[] };

/**
 * Whether the rejected product's seller can actually resubmit it — i.e. passes
 * the shared seller-approval model (lib/sellerApproval) AND has the uid-keyed
 * vendors record with status "Approved" that app/api/seller/product-status
 * requires. Read inside the moderation transaction, before any write. Any
 * failure or ambiguity answers false, so the notice never promises a
 * resubmission the seller cannot make.
 */
async function sellerCanResubmit(db: Firestore, tx: Transaction, vendorId: unknown): Promise<boolean> {
  if (typeof vendorId !== "string" || !vendorId) return false;
  try {
    const [unapproved, byUid] = await Promise.all([
      findUnapprovedSellers(db, [vendorId], tx),
      tx.get(db.collection("vendors").where("uid", "==", vendorId).limit(1)),
    ]);
    return unapproved.length === 0 && !byUid.empty && byUid.docs[0].data()?.status === "Approved";
  } catch {
    return false;
  }
}

function sellerNotice(action: ModerationAction, title: string, reason: string | null, canResubmit: boolean) {
  switch (action) {
    case "approve":
      return { title: "Product approved", message: `"${title}" was approved and is now live.` };
    case "reject":
      return rejectionNoticeFor({ title, reason, sellerCanResubmit: canResubmit });
    case "block":
      return { title: "Product blocked", message: `"${title}" has been taken off sale by YOMICO.` };
    case "unblock":
      return { title: "Product unblocked", message: `"${title}" is back on sale.` };
  }
}

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const requester = await verifyRequestUser(request);
    if (!requester) {
      return Response.json({ error: "Please sign in." }, { status: 401 });
    }
    if (!requester.isAdmin) {
      return Response.json({ error: "Not authorized." }, { status: 403 });
    }

    if (
      !(await isWithinRateLimit(
        "admin-product-moderation",
        requester.uid,
        RATE_LIMIT_MAX,
        RATE_LIMIT_WINDOW_MS
      ))
    ) {
      return Response.json(
        { error: "Too many requests. Please try again shortly." },
        { status: 429 }
      );
    }

    const { id } = await ctx.params;
    const productId = typeof id === "string" ? id : "";
    if (!productId || productId.includes("/") || productId.length > 200) {
      return Response.json({ error: "Missing product id." }, { status: 400 });
    }

    let body: { action?: unknown; reason?: unknown };
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request body." }, { status: 400 });
    }

    const db = getAdminDb();
    const ref = db.collection("products").doc(productId);

    const outcome = await db.runTransaction<Outcome>(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) {
        return { kind: "error", status: 404, error: "Product not found." };
      }

      const product = snap.data() as {
        active?: unknown;
        approvalStatus?: unknown;
        archived?: unknown;
        vendorId?: unknown;
        title?: unknown;
        name?: unknown;
        reReviewFields?: unknown;
        reReviewRequestedAt?: unknown;
      };
      const plan = planModeration(product, body?.action, body?.reason);
      if (!plan.ok) {
        return { kind: "error", status: plan.status, error: plan.error };
      }
      const action = body.action as ModerationAction;
      // P1 / P1B / P3: still a READ-ONLY check on the transactional snapshot,
      // before any write, so a refusal leaves everything untouched.
      if (actionNeedsApprovalRequirements(action)) {
        const requirements = checkApprovalRequirements(snap.data());
        if (!requirements.ok) {
          return {
            kind: "error",
            status: 409,
            error: approvalRequirementsMessage(action as "approve" | "unblock", requirements.errors),
            code: APPROVAL_REQUIREMENTS_CODE,
            errors: requirements.errors,
          };
        }
        // A Combo goes on sale only with a valid Combo-level HSN (4, 6 or 8
        // digits — the shared rule), from its admin-only private tax record
        // when one exists (a malformed record is refused, never replaced by
        // the legacy copy), else its legacy public copy. Read in this
        // transaction, before any write: a refusal writes nothing. The HSN
        // stays the seller's declaration — this checks its format only.
        if (listingTypeOf(snap.data()) === "set") {
          const taxSnap = await tx.get(db.collection(PRODUCT_TAX_PRIVATE_COLLECTION).doc(productId));
          const hsnError = comboHsnApprovalError(snap.data(), taxSnap.exists, taxSnap.data());
          if (hsnError) {
            return {
              kind: "error",
              status: 409,
              error: approvalRequirementsMessage(action as "approve" | "unblock", [hsnError]),
              code: APPROVAL_REQUIREMENTS_CODE,
              errors: [hsnError],
            };
          }
        }
      }
      // Stage 6A closure (P3) / final (B): approve and unblock also need the
      // seller approved NOW, by the authoritative model, read in THIS
      // transaction (a concurrent seller block either lands first and refuses
      // this, or makes it retry). Still a read before any write: a refusal
      // writes nothing. Reject and block never need it.
      if (actionNeedsApprovedSeller(action)) {
        const seller = await readSellerApproval(db, sellerIdOf(product), tx);
        if (!seller.approved) {
          const message = sellerNotApprovedMessage(action, seller.reason);
          return { kind: "error", status: 409, error: message, code: SELLER_NOT_APPROVED_CODE, errors: [message] };
        }
      }
      // Notification wording only (reject): still a READ, still before any write.
      const canResubmit = action === "reject" ? await sellerCanResubmit(db, tx, product.vendorId) : false;
      const now = Timestamp.now();

      // The moderating admin's uid is internal: products are publicly
      // readable, so it is kept in the admin-only productModerationPrivate/{id}
      // companion (and in the audit entry below), not on the product. A
      // legacy copy on the product is removed in the same write (PR #20).
      //
      // P2 (Stage 5A/6A): an approval clears the re-review markers it resolves.
      const hasOwn = (k: string) => Object.prototype.hasOwnProperty.call(product, k);
      const clearsReReview = action === "approve" && (hasOwn("reReviewFields") || hasOwn("reReviewRequestedAt"));
      tx.update(ref, {
        ...plan.changes,
        ...(clearsReReview
          ? { reReviewFields: FieldValue.delete(), reReviewRequestedAt: FieldValue.delete() }
          : {}),
        moderatedAt: now,
        ...("moderatedBy" in (product as Record<string, unknown>) ? { moderatedBy: FieldValue.delete() } : {}),
      });
      tx.set(db.collection("productModerationPrivate").doc(productId), { moderatedBy: requester.uid, moderatedAt: now }, { merge: true });

      const title =
        typeof product.title === "string" && product.title
          ? product.title
          : typeof product.name === "string" && product.name
          ? product.name
          : "Your product";
      tx.set(db.collection("audit_logs").doc(), {
        actorUid: requester.uid,
        actorEmail: requester.email || "",
        action: `product_${action}`,
        targetId: productId,
        details: {
          from: plan.from,
          to: productModerationStatus(plan.changes),
          vendorId: typeof product.vendorId === "string" ? product.vendorId : "",
          ...(plan.changes.rejectionReason ? { reason: plan.changes.rejectionReason } : {}),
          ...(clearsReReview
            ? {
                previousReReviewFields: Array.isArray(product.reReviewFields) ? product.reReviewFields : null,
                previousReReviewRequestedAt: product.reReviewRequestedAt ?? null,
              }
            : {}),
        },
        createdAt: now,
      });
      // The seller's own notification feed (userId + role "seller" is what
      // app/seller/notifications and NotificationsPanel query).
      if (typeof product.vendorId === "string" && product.vendorId) {
        tx.set(db.collection("notifications").doc(), {
          ...sellerNotice(action, title, plan.changes.rejectionReason, canResubmit),
          userId: product.vendorId,
          role: "seller",
          type: "vendor",
          read: false,
          createdAt: now,
        });
      }

      return {
        kind: "ok",
        from: plan.from,
        to: productModerationStatus(plan.changes),
      };
    });

    if (outcome.kind === "error") {
      return Response.json(
        {
          error: outcome.error,
          ...(outcome.code ? { code: outcome.code } : {}),
          ...(outcome.errors ? { errors: outcome.errors } : {}),
        },
        { status: outcome.status }
      );
    }

    return Response.json({ success: true, productId, from: outcome.from, status: outcome.to });
  } catch (error) {
    console.error("admin product moderation failed:", error);
    return Response.json(
      { error: "Could not update the product. Please try again." },
      { status: 500 }
    );
  }
}
