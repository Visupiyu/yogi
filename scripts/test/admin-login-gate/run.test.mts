/*
 * Plain-Node test (no emulator, no network) — the admin-login
 * email-verification gate (lib/adminLoginGate.ts, app/admin-login/page.tsx).
 *
 * Proves an UNVERIFIED sign-in is always signed out (even when sign-out
 * itself fails), never triggers a verification email, and that the page is
 * wired to the gate with no automatic send left in it. The verified-admin
 * path (server whoami check) is asserted unchanged by source checks.
 *
 * Run: npx tsx scripts/test/admin-login-gate/run.test.mts
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// No network at all: any fetch is a failure (the gate must not call the
// verification-email route or anything else).
const refused: string[] = [];
globalThis.fetch = (async (input: any) => {
  refused.push(typeof input === "string" ? input : input?.url ?? String(input));
  throw new Error("TEST: network refused");
}) as typeof fetch;

const { gateUnverifiedAdmin, signOutSafely, ADMIN_VERIFY_PENDING_MESSAGE } = await import("../../../lib/adminLoginGate.ts");

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  ok ? pass++ : fail++;
}

const OWNER = "owner@example.test";

// 1. Owner, unverified → VERIFY_PENDING, signed out exactly once, nothing sent.
{
  let signOuts = 0;
  const r = await gateUnverifiedAdmin({ email: OWNER, ownerEmail: OWNER, signOut: async () => { signOuts++; } });
  check("1 unverified owner → VERIFY_PENDING, signed out once, no network call (no verification email sent)",
    r.outcome === "VERIFY_PENDING" && r.signedOut === true && signOuts === 1 && refused.length === 0, JSON.stringify(r));
}

// 2. Anyone else, unverified → NOT_ADMIN, still signed out.
{
  let signOuts = 0;
  const r = await gateUnverifiedAdmin({ email: "someone@example.test", ownerEmail: OWNER, signOut: async () => { signOuts++; } });
  check("2 unverified non-owner → NOT_ADMIN, signed out once",
    r.outcome === "NOT_ADMIN" && r.signedOut === true && signOuts === 1, JSON.stringify(r));
}

// 3. Case/whitespace of the address does not change the decision.
{
  const r = await gateUnverifiedAdmin({ email: "  OWNER@Example.TEST ", ownerEmail: OWNER, signOut: async () => {} });
  check("3 owner match ignores case and surrounding whitespace", r.outcome === "VERIFY_PENDING");
}

// 4. A failing sign-out is still attempted, never throws, and is reported.
{
  let attempts = 0;
  let threw = false;
  let r: Awaited<ReturnType<typeof gateUnverifiedAdmin>> | null = null;
  try {
    r = await gateUnverifiedAdmin({
      email: OWNER, ownerEmail: OWNER,
      signOut: async () => { attempts++; throw new Error("auth/network-request-failed SECRET-DETAIL"); },
    });
  } catch { threw = true; }
  check("4 sign-out failure: attempted once, gate does not throw, outcome still VERIFY_PENDING, signedOut=false reported",
    !threw && attempts === 1 && r?.outcome === "VERIFY_PENDING" && r?.signedOut === false, JSON.stringify(r));
  check("4b signOutSafely never throws and reports the result",
    (await signOutSafely(async () => {})) === true && (await signOutSafely(async () => { throw new Error("x"); })) === false);
}

// 5. The message is the safe, fixed text: no address, no provider/Firebase error.
check("5 verification-pending message is fixed text (no address, no error text, no claim that an email was just sent)",
  !/@/.test(ADMIN_VERIFY_PENDING_MESSAGE) && !/auth\/|firebase|error/i.test(ADMIN_VERIFY_PENDING_MESSAGE) &&
  !/just sent|we sent/i.test(ADMIN_VERIFY_PENDING_MESSAGE) && /verif/i.test(ADMIN_VERIFY_PENDING_MESSAGE));

// 6–9. Source wiring of app/admin-login/page.tsx and the gate module.
{
  const page = fs.readFileSync(path.join(REPO, "app/admin-login/page.tsx"), "utf8");
  const gate = fs.readFileSync(path.join(REPO, "lib/adminLoginGate.ts"), "utf8");
  const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const pageCode = code(page);
  const branch = pageCode.slice(pageCode.indexOf("if (!result.user.emailVerified)"), pageCode.indexOf("let isAdmin = false"));

  check("6 the admin login page no longer sends verification email (no sendVerificationEmail / requestVerificationEmail / route call)",
    !/sendVerificationEmail|requestVerificationEmail|send-verification-email/.test(pageCode));
  check("6b the gate module sends nothing (no fetch, no verification-email helper)",
    !/fetch\(|sendVerificationEmail|requestVerificationEmail|send-verification-email/.test(code(gate)));
  check("7 the unverified branch goes through gateUnverifiedAdmin (sign-out passed in) and returns before the admin check",
    branch.length > 0 && /gateUnverifiedAdmin\(\{[\s\S]*signOut:\s*\(\)\s*=>\s*signOut\(auth\)/.test(branch) && /return;/.test(branch) &&
    pageCode.indexOf("gateUnverifiedAdmin(") < pageCode.indexOf("/api/admin/whoami"));
  check("8 the error path signs out safely and shows no raw error text",
    /catch \(error: any\) \{\s*[\s\S]{0,200}signOutSafely\(\(\) => signOut\(auth\)\)/.test(pageCode) &&
    !/alert\(\s*error\.message|alert\(\s*err\.message/.test(pageCode));
  check("9 verified-admin path unchanged: server whoami decides (fails closed), then admin session set",
    /fetch\("\/api\/admin\/whoami"/.test(pageCode) && /isAdmin = res\.ok && \(await res\.json\(\)\)\?\.isAdmin === true/.test(pageCode) &&
    /if \(!isAdmin\) \{\s*await signOut\(auth\);\s*alert\("Not Admin Account"\);/.test(pageCode) &&
    /localStorage\.setItem\(\s*"admin"/.test(pageCode));
}

check("10 no network call was attempted during the test", refused.length === 0, refused.join(", "));

console.log(`\n${pass}/${pass + fail} admin-login-gate checks passed`);
process.exit(fail ? 1 : 0);
