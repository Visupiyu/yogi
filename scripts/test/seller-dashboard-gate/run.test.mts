/*
 * Plain-Node test (no emulator, no network): the seller-DASHBOARD access gate
 * (lib/sellerDashboardGate.ts, wired into app/seller/layout.js).
 *
 * Proves a signed-in account whose email is NOT verified never reaches the
 * dashboard — whatever its approval or KYC state — and is signed out, its
 * local vendor session cleared and sent to /vendor-login; that the existing
 * signed-out / no-vendor / KYC / Pending / Rejected / Blocked / Approved
 * behaviour is unchanged for verified accounts; and that the public seller
 * storefront (/seller/{vendorUid}) is never gated.
 *
 * Run: npx tsx scripts/test/seller-dashboard-gate/run.test.mts
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// No network at all: the gate must not call anything (and never sends email).
const refused: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  refused.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  throw new Error("TEST: network refused");
}) as typeof fetch;

const {
  decideSellerDashboardAccess,
  applySellerGateRedirect,
  isSellerPublicStorefrontPath,
  SELLER_EMAIL_UNVERIFIED_MESSAGE,
  SELLER_EMAIL_UNVERIFIED_SIGN_OUT_FAILED_MESSAGE,
  SELLER_SIGN_OUT_FAILED_MESSAGE,
} = await import("../../../lib/sellerDashboardGate.ts");

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}

const VERIFIED = { emailVerified: true };
const UNVERIFIED = { emailVerified: false };
const vendorRec = { docId: "v1", uid: "u1" };
const base = { loading: false, error: null as string | null };

type Effects = { log: string[]; removeVendor: () => void; signOut: () => Promise<void>; notify: (m: string) => void; replace: (to: string) => void };
function effects(signOutThrows = false): Effects {
  const log: string[] = [];
  return {
    log,
    removeVendor: () => { log.push("removeVendor"); },
    signOut: async () => { log.push("signOut"); if (signOutThrows) throw new Error("sign-out failed"); },
    notify: (m) => { log.push(`notify:${m}`); },
    replace: (to) => { log.push(`replace:${to}`); },
  };
}

// The real dashboard segment list, read from the layout (the single owner).
const layout = fs.readFileSync(path.join(REPO, "app/seller/layout.js"), "utf8");
const segBlock = layout.slice(layout.indexOf("SELLER_ROUTE_SEGMENTS = new Set(["), layout.indexOf("]);", layout.indexOf("SELLER_ROUTE_SEGMENTS = new Set([")));
const SEGMENTS = new Set([...segBlock.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]));

// 1. Verified + Approved → allowed.
{
  const d = decideSellerDashboardAccess({ ...base, user: VERIFIED, vendor: vendorRec, status: "Approved", kycStatus: "Approved" });
  check("1 verified + Approved (KYC Approved) seller → dashboard allowed", d.action === "allow", JSON.stringify(d));
}

// 2. Unverified + Approved → denied, signed out, local session cleared, redirected.
{
  const d = decideSellerDashboardAccess({ ...base, user: UNVERIFIED, vendor: vendorRec, status: "Approved", kycStatus: "Approved" });
  const ok = d.action === "redirect" && d.reason === "email-unverified" && d.to === "/vendor-login" && d.signOut && d.clearVendor;
  check("2a unverified + Approved seller → denied: redirect to /vendor-login with sign-out and local-session clear", ok, JSON.stringify(d));
  if (d.action === "redirect") {
    const fx = effects();
    const r = await applySellerGateRedirect(d, fx);
    check("2b the redirect clears the local vendor session, signs out (before redirecting), shows the verify message, then redirects",
      JSON.stringify(fx.log) === JSON.stringify(["removeVendor", "signOut", `notify:${SELLER_EMAIL_UNVERIFIED_MESSAGE}`, "replace:/vendor-login"]) && r.signedOut === true,
      JSON.stringify(fx.log.map((x) => x.startsWith("notify:") ? "notify" : x)));
    const fx2 = effects(true);
    const r2 = await applySellerGateRedirect(d, fx2);
    check("2c even if sign-out throws, the session is cleared and the redirect still happens (never left on the dashboard)",
      r2.signedOut === false && fx2.log[0] === "removeVendor" && fx2.log.at(-1) === "replace:/vendor-login");

    // Sign-out REJECTION: exact sequence and message.
    check("2d sign-out rejected → signOutFailed reported; local vendor session cleared before AND after the failed attempt; ONE alert that says sign-out did not complete (not \"you have been signed out\"); then /vendor-login",
      r2.signOutFailed === true && r2.skipped === false
        && JSON.stringify(fx2.log) === JSON.stringify(["removeVendor", "signOut", "removeVendor", `notify:${SELLER_EMAIL_UNVERIFIED_SIGN_OUT_FAILED_MESSAGE}`, "replace:/vendor-login"])
        && !/you have been signed out/i.test(SELLER_EMAIL_UNVERIFIED_SIGN_OUT_FAILED_MESSAGE)
        && /close this browser tab or window/i.test(SELLER_EMAIL_UNVERIFIED_SIGN_OUT_FAILED_MESSAGE)
        && /log in again/i.test(SELLER_EMAIL_UNVERIFIED_SIGN_OUT_FAILED_MESSAGE),
      JSON.stringify(fx2.log.map((x) => x.startsWith("notify:") ? "notify" : x)));
    check("2e a successful sign-out reports signOutFailed=false (normal message unchanged)", r.signOutFailed === false && r.skipped === false);
  }
}

// 2f. Sign-out rejection for a decision without its own failure text (Blocked):
//     the normal message is kept and the sign-out-failed notice appended.
{
  const d = decideSellerDashboardAccess({ ...base, user: VERIFIED, vendor: vendorRec, status: "Blocked", kycStatus: "Approved" });
  if (d.action === "redirect") {
    const fx = effects(true);
    const r = await applySellerGateRedirect(d, fx);
    const notes = fx.log.filter((x) => x.startsWith("notify:"));
    check("2f Blocked + sign-out rejected → one alert: the blocked message followed by the sign-out-failed notice; vendor session cleared; redirected",
      r.signOutFailed === true && notes.length === 1
        && notes[0] === `notify:Your vendor account has been blocked. Please contact support.\n\n${SELLER_SIGN_OUT_FAILED_MESSAGE}`
        && fx.log.filter((x) => x === "removeVendor").length === 2 && fx.log.at(-1) === "replace:/vendor-login");
  } else check("2f Blocked + sign-out rejected", false, "no redirect decision");
}

// 2g. No repeated alerts / competing redirects: while one redirect is still
//     awaiting sign-out, a second (e.g. the fetch handler firing at the same
//     time as the gate) is skipped entirely; after it finishes, a new one runs.
{
  const d = decideSellerDashboardAccess({ ...base, user: UNVERIFIED, vendor: vendorRec, status: "Approved", kycStatus: "Approved" });
  if (d.action === "redirect") {
    let release: () => void = () => {};
    const log: string[] = [];
    const slow = {
      removeVendor: () => { log.push("removeVendor"); },
      signOut: () => new Promise<void>((_, reject) => { release = () => reject(new Error("sign-out failed")); log.push("signOut"); }),
      notify: () => { log.push("notify"); },
      replace: (to: string) => { log.push(`replace:${to}`); },
    };
    const first = applySellerGateRedirect(d, slow);
    const second = await applySellerGateRedirect(d, slow);
    release();
    const firstResult = await first;
    check("2g a second redirect while the first is still signing out is skipped: one sign-out attempt, ONE alert, ONE redirect (even when sign-out is rejected)",
      second.skipped === true && firstResult.signOutFailed === true
        && log.filter((x) => x === "signOut").length === 1 && log.filter((x) => x === "notify").length === 1
        && log.filter((x) => x.startsWith("replace:")).length === 1, JSON.stringify(log));
    const fx = effects();
    const third = await applySellerGateRedirect(d, fx);
    check("2h once the first redirect has finished (even after a failure), the guard is released — a later redirect runs normally",
      third.skipped === false && third.signedOut === true && fx.log.at(-1) === "replace:/vendor-login");
  } else check("2g concurrency", false, "no redirect decision");
}

// 3. Unverified + Pending (approval and/or KYC pending) → denied (not parked on /seller-kyc while signed in).
{
  const a = decideSellerDashboardAccess({ ...base, user: UNVERIFIED, vendor: vendorRec, status: "Pending", kycStatus: "Pending" });
  const b = decideSellerDashboardAccess({ ...base, user: UNVERIFIED, vendor: vendorRec, status: "Pending", kycStatus: "Approved" });
  check("3 unverified + Pending seller (KYC Pending, and KYC Approved) → denied: signed out to /vendor-login, not sent to /seller-kyc",
    [a, b].every((d) => d.action === "redirect" && d.reason === "email-unverified" && d.to === "/vendor-login" && d.signOut),
    JSON.stringify([a, b].map((d) => d.action === "redirect" ? d.reason : d.action)));
}

// 4. Unverified + Blocked → denied.
{
  const d = decideSellerDashboardAccess({ ...base, user: UNVERIFIED, vendor: vendorRec, status: "Blocked", kycStatus: "Approved" });
  check("4 unverified + Blocked seller → denied (email-unverified, signed out, /vendor-login)",
    d.action === "redirect" && d.reason === "email-unverified" && d.to === "/vendor-login" && d.signOut, JSON.stringify(d));
}

// 4b. Unverified + Rejected, and unverified without a vendor record → denied by the email check first.
{
  const r = decideSellerDashboardAccess({ ...base, user: UNVERIFIED, vendor: vendorRec, status: "Rejected", kycStatus: "Rejected" });
  const n = decideSellerDashboardAccess({ ...base, user: UNVERIFIED, vendor: null, status: null, error: "no-vendor", kycStatus: null });
  check("4b unverified + Rejected, and unverified with no seller record → denied by the email check (runs before the record/KYC/approval checks)",
    [r, n].every((d) => d.action === "redirect" && d.reason === "email-unverified" && d.signOut));
}

// 4c. An account whose emailVerified is anything but strictly true is treated as unverified.
{
  const d = decideSellerDashboardAccess({ ...base, user: { emailVerified: undefined as unknown as boolean }, vendor: vendorRec, status: "Approved", kycStatus: "Approved" });
  check("4c emailVerified missing/undefined → treated as unverified (only === true passes)", d.action === "redirect" && d.reason === "email-unverified");
}

// 5. No authenticated user → existing redirect, unchanged (no sign-out, no message, no session clear).
{
  const d = decideSellerDashboardAccess({ ...base, user: null, vendor: null, status: null, kycStatus: null });
  check("5a no signed-in user → /vendor-login exactly as before (no sign-out call, no message, local session untouched)",
    d.action === "redirect" && d.reason === "signed-out" && d.to === "/vendor-login" && !d.signOut && !d.clearVendor && d.message === null, JSON.stringify(d));
  const w = decideSellerDashboardAccess({ ...base, loading: true, user: null, vendor: null, status: null, kycStatus: null });
  const w2 = decideSellerDashboardAccess({ ...base, loading: true, user: UNVERIFIED, vendor: vendorRec, status: "Approved", kycStatus: "Approved" });
  check("5b while loading → wait (no redirect, nothing private rendered)", w.action === "wait" && w2.action === "wait");
}

// Verified accounts: existing KYC / Pending / Rejected / Blocked / no-vendor behaviour preserved.
{
  const kyc = decideSellerDashboardAccess({ ...base, user: VERIFIED, vendor: vendorRec, status: "Pending", kycStatus: "Pending" });
  check("P1 verified, KYC not Approved (not Blocked) → /seller-kyc, still signed in, local session cleared (unchanged)",
    kyc.action === "redirect" && kyc.reason === "kyc-not-approved" && kyc.to === "/seller-kyc" && !kyc.signOut && kyc.clearVendor && kyc.message === null);
  const kycRej = decideSellerDashboardAccess({ ...base, user: VERIFIED, vendor: vendorRec, status: "Approved", kycStatus: "Rejected" });
  check("P2 verified, Approved status but KYC Rejected → /seller-kyc (unchanged)", kycRej.action === "redirect" && kycRej.to === "/seller-kyc");
  const expect = { Pending: "Vendor Approval Pending", Rejected: "Vendor Account Rejected", Blocked: "Your vendor account has been blocked. Please contact support." } as const;
  const results = (Object.keys(expect) as (keyof typeof expect)[]).map((status) => {
    const d = decideSellerDashboardAccess({ ...base, user: VERIFIED, vendor: vendorRec, status, kycStatus: "Approved" });
    return d.action === "redirect" && d.reason === "not-approved" && d.to === "/vendor-login" && d.signOut && d.clearVendor && d.message === expect[status];
  });
  check("P3 verified, KYC Approved, status Pending / Rejected / Blocked → signed out to /vendor-login with the SAME messages as before", results.every(Boolean), JSON.stringify(results));
  const blockedKycPending = decideSellerDashboardAccess({ ...base, user: VERIFIED, vendor: vendorRec, status: "Blocked", kycStatus: "Pending" });
  check("P4 verified, Blocked with KYC Pending → blocked message (Blocked skips the KYC page, unchanged)",
    blockedKycPending.action === "redirect" && blockedKycPending.reason === "not-approved" && blockedKycPending.message === expect.Blocked);
  const unknown = decideSellerDashboardAccess({ ...base, user: VERIFIED, vendor: vendorRec, status: "Suspended", kycStatus: "Approved" });
  check("P5 verified, unknown status → 'Vendor account is not active.' (unchanged)", unknown.action === "redirect" && unknown.message === "Vendor account is not active.");
  const noVendor = decideSellerDashboardAccess({ ...base, user: VERIFIED, vendor: null, status: null, error: "no-vendor", kycStatus: null });
  const loadFailed = decideSellerDashboardAccess({ ...base, user: VERIFIED, vendor: null, status: null, error: "load-failed", kycStatus: null });
  check("P6 verified, no seller record (or record load failed) → signed out to /vendor-login, no message (unchanged)",
    [noVendor, loadFailed].every((d) => d.action === "redirect" && d.reason === "no-vendor" && d.to === "/vendor-login" && d.signOut && d.message === null));
}

// 6. Public storefront: never gated.
{
  check("6a segment list read from the layout (22 dashboard segments, includes store/settings/orders/pricing-calculator)",
    SEGMENTS.size === 22 && ["store", "settings", "orders", "pricing-calculator"].every((s) => SEGMENTS.has(s)), String(SEGMENTS.size));
  const publicPaths = ["/seller/abc123VendorUid", "/seller/AbCdEf0123456789", "/seller/abc123VendorUid/anything"];
  const dashPaths = ["/seller", "/seller/", "/seller/orders", "/seller/store", "/seller/settings", "/seller/inventory/low-stock", "/seller/pricing-calculator"];
  check("6b /seller/{vendorUid} is the public storefront (not gated); /seller and every dashboard route are gated",
    publicPaths.every((p) => isSellerPublicStorefrontPath(p, SEGMENTS)) && dashPaths.every((p) => !isSellerPublicStorefrontPath(p, SEGMENTS)));
  const src = layout.replace(/\r\n/g, "\n");
  const effectGuard = src.indexOf('useEffect(() => {\n    if (isPublicStorefront) return;\n    if (gate.action !== "redirect") return;');
  const render = src.indexOf("if (isPublicStorefront) {\n    return <>{children}</>;\n  }");
  const gateRender = src.indexOf('if (gate.action !== "allow") {');
  check("6c the layout skips the gate effect for the storefront and renders it standalone before any gate check",
    effectGuard > 0 && render > effectGuard && gateRender > render, JSON.stringify({ effectGuard, render, gateRender }));
}

// Layout wiring: one gate decides both redirect and render; the old inline checks are gone.
{
  const src = layout.replace(/\r\n/g, "\n");
  check("W1 the layout uses lib/sellerDashboardGate (decide + apply + storefront path)",
    /from "@\/lib\/sellerDashboardGate"/.test(src) && src.includes("decideSellerDashboardAccess(") && src.includes("applySellerGateRedirect(gate,") && src.includes("isSellerPublicStorefrontPath(pathname, SELLER_ROUTE_SEGMENTS)"));
  check("W2 the layout passes the Firebase user's emailVerified (strict true) into the gate",
    src.includes("user.emailVerified === true") && src.includes("emailVerified: emailVerified === true"));
  check("W3 dashboard content renders only when the gate says allow (no separate status-only check left)",
    src.includes('if (gate.action !== "allow") {') && !src.includes('status !== "Approved") {') && !src.includes("BLOCKED_MESSAGES"));
  check("W4 the layout itself sends no verification email and calls no API", !/fetch\(|send-verification-email|requestVerificationEmail/.test(src));
}

check("N1 no network call was made (no email sent, no Firebase or other request)", refused.length === 0, refused.join(","));

console.log(`\n${pass}/${pass + fail} seller-dashboard-gate checks passed`);
process.exit(fail === 0 ? 0 : 1);
