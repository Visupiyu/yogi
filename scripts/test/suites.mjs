/*
 * The list of automated test suites run by `npm test` and CI.
 *
 * Each entry:
 *   name       unique id, used with `npm test -- <name>`
 *   file       the suite entry point
 *   emulators  Firebase emulators it needs ("" = plain Node, no emulator)
 *   project    demo-* project id (demo-* ids never reach a real Firebase project)
 *   harness    true = run with the Razorpay-fake tsconfig (scripts/test/mobile-variant)
 *   knownBaselineFailure
 *              true = already failing on the clean baseline e88d1aa, before
 *              the Phase 6 medium batch (see KNOWN_BASELINE_FAILURES below).
 *              Not run by `npm test` / CI; `npm test -- --known` runs them.
 *
 * `excluded` lists suites that are NOT run, each with the reason. Nothing is
 * skipped silently: the runner prints every exclusion on every run.
 */

const fs = (emulators, project = "demo-yomico-test") => ({ emulators, project });

export const suites = [
  { name: "config", file: "scripts/test/config/preview-isolation.test.mts", emulators: "" },
  { name: "firebase-admin-emulator-config", file: "scripts/test/config/firebase-admin-emulator-config.test.mts", emulators: "" },
  { name: "admin-login-gate", file: "scripts/test/admin-login-gate/run.test.mts", emulators: "" },
  { name: "seller-dashboard-gate", file: "scripts/test/seller-dashboard-gate/run.test.mts", emulators: "" },
  { name: "seller-email-guard-helper", file: "scripts/test/seller-email-guard/helper.test.mts", emulators: "" },
  { name: "seller-email-guard-routes", file: "scripts/test/seller-email-guard/routes.mts", ...fs("firestore"), harness: true },
  { name: "observability", file: "scripts/test/observability/run.test.mts", emulators: "" },
  { name: "product-approval-surfaces", file: "scripts/test/product-approval/surfaces.test.mts", ...fs("firestore") },
  { name: "product-specifications", file: "scripts/test/product-specifications/run.test.mts", emulators: "" },
  { name: "phase6-storefront", file: "scripts/test/phase6/storefront.test.mts", emulators: "" },
  { name: "preview-test-catalogue", file: "scripts/test/preview-test-catalogue/run.mts", ...fs("firestore", "demo-yomico-catalogue") },

  { name: "admin-access-rules", file: "scripts/test/admin-access/rules.test.mts", ...fs("firestore,storage") },
  { name: "admin-access", file: "scripts/test/admin-access/run.mts", ...fs("firestore"), harness: true },
  { name: "verification-email", file: "scripts/test/verification-email/run.mts", ...fs("firestore"), harness: true },
  { name: "admin-seller-verification", file: "scripts/test/admin-seller-verification/run.mts", ...fs("firestore"), harness: true },
  { name: "seller-verification-flow", file: "scripts/test/seller-verification-flow/run.mts", ...fs("firestore,auth"), harness: true },
  { name: "cod-duplicate", file: "scripts/test/cod-duplicate/run.mts", ...fs("firestore"), harness: true },
  { name: "contact-form", file: "scripts/test/contact-form/run.mts", ...fs("firestore") },
  { name: "coupons-rules", file: "scripts/test/coupons/rules.test.mts", ...fs("firestore", "demo-yomico-coupon-rules") },
  { name: "coupons", file: "scripts/test/coupons/run.mts", ...fs("firestore"), harness: true },
  { name: "customer-account-p3", file: "scripts/test/customer-account-p3/run.mts", ...fs("firestore"), harness: true },
  { name: "customer-account-views", file: "scripts/test/customer-account-views/run.mts", ...fs("firestore"), harness: true },
  { name: "customer-account-rules", file: "scripts/test/customer-account/rules.test.mts", ...fs("firestore") },
  { name: "customer-account", file: "scripts/test/customer-account/run.mts", ...fs("firestore"), harness: true },
  { name: "delivery-otp", file: "scripts/test/delivery-otp/run.mts", ...fs("firestore"), harness: true },
  { name: "delivery-proof-rules", file: "scripts/test/delivery-proof/rules.test.mts", ...fs("firestore", "demo-yomico-delivery") },
  { name: "kyc-rules", file: "scripts/test/kyc/rules.test.mts", ...fs("firestore,storage", "demo-yomico-kyc") },
  { name: "kyc-flow", file: "scripts/test/kyc/flow.mts", ...fs("firestore,storage"), harness: true },
  { name: "mobile-blocked-orders", file: "scripts/test/mobile-blocked-orders/run.mts", ...fs("firestore"), harness: true },
  { name: "seller-blocked-orders", file: "scripts/test/seller-blocked-orders/run.mts", ...fs("firestore"), harness: true },
  { name: "mobile-variant", file: "scripts/test/mobile-variant/run.mts", ...fs("firestore"), harness: true },
  { name: "money-integrity-rules", file: "scripts/test/money-integrity/rules.test.mts", ...fs("firestore") },
  { name: "money-integrity", file: "scripts/test/money-integrity/run.mts", ...fs("firestore"), harness: true },
  { name: "order-containment-rules", file: "scripts/test/order-containment/rules.test.mts", ...fs("firestore") },
  { name: "order-containment", file: "scripts/test/order-containment/run.mts", ...fs("firestore"), harness: true },
  { name: "order-emails", file: "scripts/test/order-emails/run.mts", ...fs("firestore"), harness: true },
  { name: "order-refund", file: "scripts/test/order-refund/run.mts", ...fs("firestore"), harness: true },
  { name: "order-cancel-inventory", file: "scripts/test/order-cancel-inventory/run.mts", ...fs("firestore"), harness: true },
  { name: "payment-intent", file: "scripts/test/payment-intent/run.mts", ...fs("firestore"), harness: true },
  { name: "razorpay-finalize-webhook", file: "scripts/test/razorpay-finalize-webhook/run.mts", ...fs("firestore"), harness: true },
  { name: "points-ledger-rules", file: "scripts/test/points-ledger/rules.test.mts", ...fs("firestore") },
  { name: "points-ledger", file: "scripts/test/points-ledger/run.mts", ...fs("firestore"), harness: true },
  { name: "pricing", file: "scripts/test/pricing/run.mts", ...fs("firestore"), harness: true },
  // GST-0: one shared GST rate definition (lib/tax/gstRates.ts), no behaviour change.
  { name: "gst-rates-helper", file: "scripts/test/gst-rates/helper.test.mts", emulators: "" },
  { name: "seller-charges-helper", file: "scripts/test/seller-charges/helper.test.mts", emulators: "" },
  // PR #24: seller GST evidence, validated delivery state, GST TCS heads.
  { name: "tcs-classification-helper", file: "scripts/test/tcs-classification/helper.test.mts", emulators: "" },
  { name: "invoice-seller-helper", file: "scripts/test/invoice-seller/helper.test.mts", emulators: "" },
  { name: "tcs-register-helper", file: "scripts/test/tcs-register/helper.test.mts", emulators: "" },
  { name: "product-approval-rules", file: "scripts/test/product-approval/rules.test.mts", ...fs("firestore") },
  { name: "product-approval", file: "scripts/test/product-approval/run.mts", ...fs("firestore"), harness: true },
  { name: "reconciliation", file: "scripts/test/reconciliation/run.mts", ...fs("firestore") },
  { name: "return-window", file: "scripts/test/return-window/run.mts", ...fs("firestore"), harness: true },
  { name: "reward-redemption", file: "scripts/test/reward-redemption/run.mts", ...fs("firestore"), harness: true },
  { name: "rewards-eligibility", file: "scripts/test/rewards-eligibility/run.mts", ...fs("firestore"), harness: true },
  { name: "seller-analytics", file: "scripts/test/seller-analytics/run.mts", ...fs("firestore"), harness: true },
  { name: "seller-business-rules", file: "scripts/test/seller-business/rules.test.mts", ...fs("firestore") },
  // H1 privacy: public seller profiles hold only public storefront fields.
  { name: "vendor-public-profile-rules", file: "scripts/test/vendor-public-profile/rules.test.mts", ...fs("firestore") },
  { name: "seller-business", file: "scripts/test/seller-business/run.mts", ...fs("firestore,storage"), harness: true },
  { name: "seller-order-view-rules", file: "scripts/test/seller-order-view/rules.test.mts", ...fs("firestore") },
  { name: "seller-order-view", file: "scripts/test/seller-order-view/run.mts", ...fs("firestore"), harness: true },
  { name: "seller-orders-rules", file: "scripts/test/seller-orders/rules.test.mts", ...fs("firestore") },
  { name: "seller-orders", file: "scripts/test/seller-orders/run.mts", ...fs("firestore"), harness: true },
  { name: "seller-products-rules", file: "scripts/test/seller-products/rules.test.mts", ...fs("firestore") },
  { name: "seller-products", file: "scripts/test/seller-products/run.mts", ...fs("firestore"), harness: true },
  { name: "bulk-upload-rules", file: "scripts/test/bulk-upload/run.test.mts", emulators: "" },
  { name: "bulk-upload", file: "scripts/test/bulk-upload/route.mts", ...fs("firestore"), harness: true },
  { name: "bulk-edit-rules", file: "scripts/test/bulk-edit/run.test.mts", emulators: "" },
  { name: "bulk-edit", file: "scripts/test/bulk-edit/route.mts", ...fs("firestore"), harness: true },
  { name: "integration-bulk", file: "scripts/test/integration-bulk/route.mts", ...fs("firestore"), harness: true },
  { name: "low-stock-rules", file: "scripts/test/low-stock/run.test.mts", emulators: "" },
  { name: "low-stock", file: "scripts/test/low-stock/route.mts", ...fs("firestore"), harness: true },
  { name: "low-stock-alerts-rules", file: "scripts/test/low-stock-alerts/run.test.mts", emulators: "" },
  { name: "low-stock-alerts", file: "scripts/test/low-stock-alerts/route.mts", ...fs("firestore"), harness: true },
  { name: "seller-price-calculator", file: "scripts/test/seller-price-calculator/run.test.mts", emulators: "" },
  { name: "bulk-orders-rules", file: "scripts/test/bulk-orders/run.test.mts", emulators: "" },
  { name: "bulk-orders", file: "scripts/test/bulk-orders/route.mts", ...fs("firestore"), harness: true },
  { name: "ai-client", file: "scripts/test/ai-client/run.test.mts", emulators: "" },
  { name: "ai-listing-rules", file: "scripts/test/ai-listing/run.test.mts", emulators: "" },
  { name: "ai-listing", file: "scripts/test/ai-listing/route.mts", ...fs("firestore"), harness: true },
  { name: "set-products-rules", file: "scripts/test/set-products/rules.test.mts", ...fs("firestore") },
  { name: "set-products", file: "scripts/test/set-products/run.mts", ...fs("firestore"), harness: true },
  { name: "set-order-snapshots-helper", file: "scripts/test/set-order-snapshots/helper.test.mts", emulators: "" },
  { name: "set-order-snapshots", file: "scripts/test/set-order-snapshots/run.mts", ...fs("firestore"), harness: true },
  { name: "set-purchase-gate", file: "scripts/test/set-purchase-gate/run.mts", ...fs("firestore"), harness: true },
  { name: "set-products-ui-helper", file: "scripts/test/set-products-ui/helper.test.mts", emulators: "" },
  { name: "set-products-p3", file: "scripts/test/set-products-p3/run.mts", ...fs("firestore"), harness: true },
  { name: "set-storefront-helper", file: "scripts/test/set-storefront/helper.test.mts", emulators: "" },
  { name: "set-storefront", file: "scripts/test/set-storefront/run.mts", ...fs("firestore"), harness: true },
  { name: "set-storefront-display-helper", file: "scripts/test/set-storefront-display/helper.test.mts", emulators: "" },
  { name: "set-storefront-display", file: "scripts/test/set-storefront-display/run.mts", ...fs("firestore") },
  { name: "set-cart-helper", file: "scripts/test/set-cart/helper.test.mts", emulators: "" },
  { name: "set-orders-stage4", file: "scripts/test/set-orders-stage4/run.mts", ...fs("firestore"), harness: true },
  // Stage 5A: Combo item GST metadata (informational only).
  { name: "set-tax-5a-helper", file: "scripts/test/set-tax-5a/helper.test.mts", emulators: "" },
  { name: "set-tax-5a-rules", file: "scripts/test/set-tax-5a/rules.test.mts", ...fs("firestore") },
  { name: "set-tax-5a", file: "scripts/test/set-tax-5a/run.mts", ...fs("firestore"), harness: true },
  // Combo private tax record integrity for seller edits (absent / valid / malformed).
  { name: "combo-tax-integrity-helper", file: "scripts/test/combo-tax-integrity/helper.test.mts", emulators: "" },
  { name: "combo-tax-integrity", file: "scripts/test/combo-tax-integrity/route.mts", ...fs("firestore"), harness: true },
  // PR #23 F1: an unavailable seller read omits the Combo's tax fields; the save keeps the stored declaration.
  { name: "combo-tax-integrity-omission", file: "scripts/test/combo-tax-integrity/omission.mts", ...fs("firestore"), harness: true },
  // Combo-level HSN: the shared 4 / 6 / 8 digit rule through create, edit, admin approval and confirm-order.
  { name: "combo-tax-integrity-hsn", file: "scripts/test/combo-tax-integrity/hsn.mts", ...fs("firestore"), harness: true },
  // Combo invoice tax integrity at confirm-order (strict resolution, refusal before any write).
  { name: "combo-invoice-tax-helper", file: "scripts/test/combo-invoice-tax/helper.test.mts", emulators: "" },
  { name: "combo-invoice-tax", file: "scripts/test/combo-invoice-tax/confirm.mts", ...fs("firestore"), harness: true },
  // PR #23 R2: a deleted Combo (stored line listingType "set", product missing) is refused, never 0%.
  { name: "combo-invoice-tax-deleted", file: "scripts/test/combo-invoice-tax/deleted.mts", ...fs("firestore"), harness: true },
  // R1: mobile Combo lines (line id = cart document) are invoiced at the Combo's resolved rate, agreeing with orderTaxPrivate.
  { name: "combo-invoice-tax-mobile", file: "scripts/test/combo-invoice-tax/mobile.mts", ...fs("firestore"), harness: true },
  // R3: orders refused at confirmation for a Combo reason — read-only diagnosis, tracked hold, existing cancel / refund.
  { name: "combo-confirmation-hold", file: "scripts/test/combo-confirmation-hold/run.mts", ...fs("firestore"), harness: true },
  // E2E matrix F: a Combo's seller money (seller order, payable, return basis) equals a same-priced single product's.
  { name: "combo-earnings", file: "scripts/test/combo-earnings/run.mts", ...fs("firestore"), harness: true },
  // Commission policy: 0% introductory / 5% after a configured end, charged once on successful sales only.
  { name: "commission-policy-helper", file: "scripts/test/commission-policy/helper.test.mts", emulators: "", harness: true },
  { name: "commission-policy", file: "scripts/test/commission-policy/run.mts", ...fs("firestore"), harness: true },
  { name: "commission-policy-rules", file: "scripts/test/commission-policy/rules.test.mts", ...fs("firestore") },
  { name: "payout-eligibility-helper", file: "scripts/test/payout-eligibility/helper.test.mts", emulators: "", harness: true },
  { name: "payout-commission", file: "scripts/test/payout-commission/run.mts", ...fs("firestore"), harness: true },
  { name: "order-tax-snapshot", file: "scripts/test/order-tax-snapshot/run.mts", ...fs("firestore"), harness: true },
  { name: "tcs-register", file: "scripts/test/tcs-register/run.mts", ...fs("firestore"), harness: true },
  // Stage 6A: moderation safeguards (approval / unblock requirements, P2, admin-browser lock).
  { name: "stage6a-moderation-helper", file: "scripts/test/stage6a-moderation/helper.test.mts", emulators: "" },
  { name: "stage6a-moderation-rules", file: "scripts/test/stage6a-moderation/rules.test.mts", ...fs("firestore") },
  { name: "integration-rules", file: "scripts/test/integration-rules/rules.test.mts", ...fs("firestore") },
  { name: "stage6a-moderation", file: "scripts/test/stage6a-moderation/run.mts", ...fs("firestore"), harness: true },
  { name: "product-mrp-rules", file: "scripts/test/product-mrp/rules.test.mts", ...fs("firestore") },
  { name: "product-mrp", file: "scripts/test/product-mrp/run.mts", ...fs("firestore"), harness: true },
  { name: "seller-settlement-rules", file: "scripts/test/seller-settlement/rules.test.mts", ...fs("firestore") },
  { name: "seller-settlement", file: "scripts/test/seller-settlement/run.mts", ...fs("firestore"), harness: true },
  { name: "seller-statement", file: "scripts/test/seller-statement/run.mts", ...fs("firestore"), harness: true },
  { name: "storage-rules", file: "scripts/test/storage/rules.test.mts", ...fs("firestore,storage", "demo-yomico-storage") },
  { name: "storefront", file: "scripts/test/storefront/run.mts", ...fs("firestore"), harness: true },
  // H1 / M-1: the /store directory is server-rendered from allow-listed fields of Approved stores only.
  { name: "store-directory", file: "scripts/test/store-directory/run.mts", ...fs("firestore"), harness: true },
  { name: "vendor-payout-rules", file: "scripts/test/vendor-payout/rules.test.mts", ...fs("firestore") },
  { name: "vendor-payout", file: "scripts/test/vendor-payout/run.mts", ...fs("firestore"), harness: true },
  { name: "withdrawals-rules", file: "scripts/test/withdrawals/rules.test.mts", ...fs("firestore") },
  { name: "withdrawals", file: "scripts/test/withdrawals/run.mts", ...fs("firestore"), harness: true },
  { name: "security-audit", file: "scripts/test/security-audit/run.mts", ...fs("firestore") },
  { name: "ops-suppress-profile", file: "scripts/test/ops-suppress-profile/run.mts", ...fs("firestore") },
  // H1 cleanup: remove seller personal fields from existing public profiles.
  { name: "ops-public-profile-cleanup", file: "scripts/test/ops-public-profile-cleanup/run.mts", ...fs("firestore") },
  // Public-data privacy: private fields out of the five publicly readable collections.
  { name: "ops-public-collection-cleanup", file: "scripts/test/ops-public-collection-cleanup/run.mts", ...fs("firestore") },
  { name: "public-data-privacy-rules", file: "scripts/test/public-data-privacy/rules.test.mts", ...fs("firestore") },
  { name: "seller-questions", file: "scripts/test/seller-questions/run.mts", ...fs("firestore"), harness: true },
  { name: "mobile-reviews", file: "scripts/test/mobile-reviews/run.mts", ...fs("firestore,storage"), harness: true },
  { name: "moderation-notice", file: "scripts/test/moderation-notice/run.mts", ...fs("firestore") },
];

/** Suites deliberately not run. Each must say why. */
export const excluded = [
  {
    name: "reconciliation/orphan-orders-report",
    file: "scripts/test/reconciliation/orphan-orders-report.ts",
    reason: "Operator tool, not a test: a read-only report against a real project (ALLOW_PRODUCTION=yes). Never run in CI.",
  },
  {
    name: "security-audit/data-health-report",
    file: "scripts/test/security-audit/data-health-report.ts",
    reason: "Operator tool, not a test: the read-only D1–D7 data-health audit (ALLOW_PRODUCTION=yes + a Datastore Viewer key). Never run in CI; tested by security-audit.",
  },
  {
    name: "ops/suppress-orphan-public-profile",
    file: "scripts/ops/suppress-orphan-public-profile.ts",
    reason: "Operator tool, not a test: suppresses ONE orphan vendors_public profile (emulator-only in this build; production disabled). Never run in CI; tested by ops-suppress-profile.",
  },
  {
    name: "ops/clean-public-profile-personal-fields",
    file: "scripts/ops/clean-public-profile-personal-fields.ts",
    reason: "Operator tool, not a test: removes fullName / email / businessPhone from existing vendors_public profiles (emulator-only in this build; production disabled). Never run in CI; tested by ops-public-profile-cleanup.",
  },
  {
    name: "ops/clean-public-collection-private-fields",
    file: "scripts/ops/clean-public-collection-private-fields.ts",
    reason: "Operator tool, not a test: removes private fields from productQuestions / reviews / settings / vendors_public / products (dry run by default; emulator-only in this build; production disabled). Never run in CI; tested by ops-public-collection-cleanup.",
  },
];

/**
 * Suites known to fail on the clean baseline and therefore not run by default
 * (`npm test -- --known` runs them). EMPTY: the four legacy failures from
 * e88d1aa (product-approval-surfaces, money-integrity, pricing,
 * product-approval) were stale tests and have been fixed. Only add a suite
 * here with a baseline run showing the same failure, and fix it soon.
 */
export const KNOWN_BASELINE_FAILURES = {};
