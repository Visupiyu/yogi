/*
 * Plain-Node test (no emulator, no network): the seller email-verification
 * guard helper (lib/sellerEmailVerification.ts), the browser-side handler
 * (lib/sellerEmailVerificationClient.ts), and a static coverage check that
 * EXACTLY the approved routes use the guard — every handler of the 22
 * app/api/seller/** route files plus request-withdrawal and the three seller
 * AI routes, and only the seller branch of cancel-order and
 * item-request/transition — and that no other API route (admin, customer,
 * checkout, vendor-registered, send-verification-email, public) does.
 *
 * Run: npx tsx scripts/test/seller-email-guard/helper.test.mts
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const refused: string[] = [];
globalThis.fetch = (async (input: RequestInfo | URL) => {
  refused.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  throw new Error("TEST: network refused");
}) as typeof fetch;

const guard = await import("../../../lib/sellerEmailVerification.ts");
const client = await import("../../../lib/sellerEmailVerificationClient.ts");

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}
const read = (p: string) => fs.readFileSync(path.join(REPO, p), "utf8").replace(/\r\n/g, "\n");

// ---------------------------------------------------------------- helper ----
{
  check("H1 verified seller → no response (null): the route continues to its existing checks",
    guard.sellerEmailNotVerified({ emailVerified: true }) === null);
  const r = guard.sellerEmailNotVerified({ emailVerified: false });
  const body = r ? await r.json() : null;
  check("H2 unverified seller → HTTP 403 { code: \"EMAIL_NOT_VERIFIED\", error: <clear message> }",
    r?.status === 403 && body?.code === "EMAIL_NOT_VERIFIED" && body?.error === guard.SELLER_EMAIL_NOT_VERIFIED_MESSAGE
      && Object.keys(body).sort().join(",") === "code,error", JSON.stringify(body));
  check("H3 anything but strictly true counts as unverified (undefined, \"true\", 1, null)",
    [undefined, "true", 1, null].every((v) => guard.sellerEmailNotVerified({ emailVerified: v })?.status === 403));
  check("H4 the message asks to verify and points to the login page; it never claims an email was sent",
    /verify your email/i.test(guard.SELLER_EMAIL_NOT_VERIFIED_MESSAGE) && /seller login page/i.test(guard.SELLER_EMAIL_NOT_VERIFIED_MESSAGE)
      && !/we (have )?(sent|emailed)/i.test(guard.SELLER_EMAIL_NOT_VERIFIED_MESSAGE));
}

// ---------------------------------------------------------------- client ----
const ORIGIN = "https://shop.example.test";
{
  const guarded = ["/api/seller/orders", "/api/seller/orders/abc", "/api/seller/kyc", "/api/request-withdrawal", "/api/ai/listing-assistant",
    "/api/ai/seller-assistant", "/api/ai/seller/chat", "/api/cancel-order", "/api/item-request/transition", `${ORIGIN}/api/seller/payable`];
  const notGuarded = ["/api/vendor-registered", "/api/auth/send-verification-email", "/api/admin/sellers/verification-status", "/api/create-order",
    "/api/seller", "/api/seller-assistant", "/api/cancel-orders", "/store/abc", "https://evil.example/api/seller/orders"];
  check("C1 guarded seller API paths are recognised (same origin, relative or absolute)",
    guarded.every((p) => client.isSellerGuardedApiRequest(p, ORIGIN)), guarded.filter((p) => !client.isSellerGuardedApiRequest(p, ORIGIN)).join(","));
  check("C2 exempt / customer / admin / public / other-origin paths are NOT treated as guarded",
    notGuarded.every((p) => !client.isSellerGuardedApiRequest(p, ORIGIN)), notGuarded.filter((p) => client.isSellerGuardedApiRequest(p, ORIGIN)).join(","));
  check("C3 Request and URL inputs are handled",
    client.isSellerGuardedApiRequest(new Request(`${ORIGIN}/api/seller/reports`), ORIGIN) && client.isSellerGuardedApiRequest(new URL(`${ORIGIN}/api/cancel-order`), ORIGIN));
}
{
  const notVerified = () => Response.json(guard.emailNotVerifiedBody(), { status: 403 });
  check("C4 only a 403 with code EMAIL_NOT_VERIFIED is detected (other 403s, 401, 200 and non-JSON are not)",
    (await client.isEmailNotVerifiedResponse(notVerified()))
      && !(await client.isEmailNotVerifiedResponse(Response.json({ error: "Your seller account is not approved." }, { status: 403 })))
      && !(await client.isEmailNotVerifiedResponse(Response.json({ code: "EMAIL_NOT_VERIFIED" }, { status: 401 })))
      && !(await client.isEmailNotVerifiedResponse(Response.json({ code: "EMAIL_NOT_VERIFIED" }, { status: 200 })))
      && !(await client.isEmailNotVerifiedResponse(new Response("Forbidden", { status: 403 }))));

  // The wrapper passes everything through untouched and fires once per hit.
  let hits = 0;
  const seen: string[] = [];
  const inner = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seen.push(`${init?.method ?? "GET"} ${url} ${init?.body ?? ""}`);
    return url.includes("/api/seller/") || url.includes("/api/create-order") ? notVerified() : Response.json({ ok: true });
  }) as typeof fetch;
  const wrapped = client.withSellerEmailNotVerifiedHandling(inner, { origin: ORIGIN, onNotVerified: () => { hits++; } });
  const res = await wrapped("/api/seller/orders", { method: "POST", body: "{\"x\":1}" });
  const resBody = await res.json();
  check("C5 the wrapper leaves the request and the response unchanged (caller still reads the original 403 body) and fires the handler",
    seen[0] === "POST /api/seller/orders {\"x\":1}" && res.status === 403 && resBody.code === "EMAIL_NOT_VERIFIED" && hits === 1, JSON.stringify({ seen, hits }));
  await wrapped("/api/create-order", { method: "POST" });
  await wrapped("/api/vendor-registered", { method: "POST" });
  check("C6 the same code from a non-seller route (e.g. checkout) does not trigger a seller sign-out", hits === 1);
}
{
  // install / uninstall on a window-like object; sign-out effects in order, once.
  const log: string[] = [];
  const original = (async () => Response.json(guard.emailNotVerifiedBody(), { status: 403 })) as typeof fetch;
  const win = { fetch: original, location: { origin: ORIGIN } };
  const uninstall = client.installSellerEmailNotVerifiedHandler(win, {
    removeVendor: () => { log.push("removeVendor"); },
    signOut: async () => { log.push("signOut"); },
    notify: (m) => { log.push(m === guard.SELLER_EMAIL_NOT_VERIFIED_MESSAGE ? "notify" : `notify:${m}`); },
    replace: (to) => { log.push(`replace:${to}`); },
  });
  check("C7 installing replaces fetch with the wrapper", win.fetch !== original);
  await win.fetch("/api/seller/payable");
  await win.fetch("/api/seller/reports");
  await new Promise((r) => setTimeout(r, 10));
  check("C8 on EMAIL_NOT_VERIFIED: clear local vendor session → sign out (before redirect) → one clear message → /vendor-login, ONCE even for several failing calls",
    JSON.stringify(log) === JSON.stringify(["removeVendor", "signOut", "notify", "replace:/vendor-login"]), JSON.stringify(log));
  uninstall();
  check("C9 uninstall restores the original fetch", win.fetch === original);
  const other = (async () => Response.json({})) as typeof fetch;
  const win2 = { fetch: original, location: { origin: ORIGIN } };
  const un2 = client.installSellerEmailNotVerifiedHandler(win2, { removeVendor() {}, signOut: async () => {}, notify() {}, replace() {} });
  win2.fetch = other; // someone else replaced fetch after us
  un2();
  check("C10 uninstall never clobbers a fetch someone else installed later", win2.fetch === other);
  const client_src = read("lib/sellerEmailVerificationClient.ts");
  check("C11 the client handler never sends a verification email",
    !/send-verification-email|requestVerificationEmail|sendEmailVerification/.test(client_src.replace(/^\s*\/\/.*$/gm, "")));
}
{
  // Sign-out REJECTED after EMAIL_NOT_VERIFIED: still cleared + redirected,
  // one clear "could not sign you out" alert, never repeated, nothing resent.
  const log: string[] = [];
  const sent: string[] = [];
  const original = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    sent.push(url);
    return Response.json(guard.emailNotVerifiedBody(), { status: 403 });
  }) as typeof fetch;
  const win = { fetch: original, location: { origin: ORIGIN } };
  const uninstall = client.installSellerEmailNotVerifiedHandler(win, {
    removeVendor: () => { log.push("removeVendor"); },
    signOut: async () => { log.push("signOut"); throw new Error("auth/network-request-failed"); },
    notify: (m) => { log.push(m === client.SELLER_EMAIL_NOT_VERIFIED_SIGN_OUT_FAILED_MESSAGE ? "notify:sign-out-failed" : `notify:${m}`); },
    replace: (to) => { log.push(`replace:${to}`); },
  });
  await win.fetch("/api/seller/orders");
  await win.fetch("/api/seller/payable");
  await win.fetch("/api/cancel-order", { method: "POST" });
  await new Promise((r) => setTimeout(r, 10));
  uninstall();
  check("C12 sign-out REJECTED: local vendor session cleared (before and after the attempt), ONE \"could not finish signing you out\" alert, redirected to /vendor-login — once, even after three refused calls",
    JSON.stringify(log) === JSON.stringify(["removeVendor", "signOut", "removeVendor", "notify:sign-out-failed", "replace:/vendor-login"]),
    JSON.stringify(log));
  check("C13 the sign-out-failed message tells the seller to close the tab/window and log in again, and never claims they were signed out",
    /could not finish signing you out/i.test(client.SELLER_EMAIL_NOT_VERIFIED_SIGN_OUT_FAILED_MESSAGE)
      && /close this browser tab or window/i.test(client.SELLER_EMAIL_NOT_VERIFIED_SIGN_OUT_FAILED_MESSAGE)
      && /log in again/i.test(client.SELLER_EMAIL_NOT_VERIFIED_SIGN_OUT_FAILED_MESSAGE)
      && !/you have been signed out/i.test(client.SELLER_EMAIL_NOT_VERIFIED_SIGN_OUT_FAILED_MESSAGE));
  check("C14 no verification email request was made by the handler (only the three page requests went out)",
    sent.length === 3 && !sent.some((u) => /send-verification-email/.test(u)), sent.join(","));
}

// ------------------------------------------------------- static coverage ----
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.name === "route.ts") out.push(p);
  }
  return out;
}
const allRoutes = walk("app/api").sort();
const sellerRoutes = allRoutes.filter((p) => p.startsWith("app/api/seller/"));
const EXTRA = ["app/api/request-withdrawal/route.ts", "app/api/ai/listing-assistant/route.ts", "app/api/ai/seller-assistant/route.ts", "app/api/ai/seller/chat/route.ts"];
const SHARED = ["app/api/cancel-order/route.ts", "app/api/item-request/transition/route.ts"];
const methodsOf = (src: string) => [...src.matchAll(/^export async function (GET|POST|PUT|PATCH|DELETE)\b/gm)].map((m) => m[1]);
{
  const methods = sellerRoutes.reduce((n, p) => n + methodsOf(read(p)).length, 0);
  // Integration: + app/api/seller/questions (PR #20, GET) and
  // app/api/seller/set-products-availability (Combo, GET) -> 24 files / 28 handlers.
  check("S1 the approved app/api/seller set is 24 route files / 28 handlers (22 / 26 on main, the audit's \"27\" was a miscount; + PR #20 seller questions list and Combo set-products-availability)", sellerRoutes.length === 24 && methods === 28, `${sellerRoutes.length} files, ${methods} handlers`);

  // Every verifyRequestUser() call in a guarded file is followed — right after
  // its 401 check and before any rate limit / lookup — by the guard.
  const problems: string[] = [];
  for (const p of [...sellerRoutes, ...EXTRA]) {
    const src = read(p);
    const lines = src.split("\n");
    const sites = lines.map((l, i) => (/= await verifyRequestUser\(request\)/.test(l) ? i : -1)).filter((i) => i >= 0);
    if (!sites.length) problems.push(`${p}: no verifyRequestUser`);
    for (const s of sites) {
      const window = lines.slice(s, s + 12).join("\n");
      const g = window.indexOf("sellerEmailNotVerified(");
      const rl = window.search(/isWithinRateLimit|RateLimit\(|findSellerVendor|collection\(/);
      if (g < 0 || (rl >= 0 && rl < g)) problems.push(`${p}:${s + 1}`);
    }
    // each handler either calls verifyRequestUser itself or the file's shared gate (which is guarded)
    for (const m of methodsOf(src)) {
      const body = src.slice(src.indexOf(`export async function ${m}`)).split(/\nexport async function /)[0];
      if (!/verifyRequestUser\(request\)|await (sellerGate|sellerOrError|authorize)\(request/.test(body)) problems.push(`${p} ${m}: no guarded auth`);
    }
  }
  check("S2 all 28 seller handlers + request-withdrawal + 3 seller AI routes: the guard runs right after the 401 check, before rate limits / lookups",
    problems.length === 0, problems.join("; "));
}
{
  const cancel = read(SHARED[0]);
  const authz = cancel.slice(cancel.indexOf("function authorize("), cancel.indexOf("function authorize(") + 2500);
  const cust = authz.indexOf("order.userId === requester.uid");
  const vend = authz.indexOf("vendorIds.includes(requester.uid)");
  const g = authz.indexOf("isSellerEmailVerified(requester)");
  const adm = authz.indexOf("if (requester.isAdmin)");
  check("S3 cancel-order: guard is inside the VENDOR branch only (after the customer branch, before the admin branch)",
    cust >= 0 && vend > cust && g > vend && adm > g && authz.split("isSellerEmailVerified(").length === 2);
  check("S4 cancel-order: other errors keep their exact response body ({ error } only); the code is added only when set",
    cancel.includes("outcome.code ? { error: outcome.error, code: outcome.code } : { error: outcome.error }"));
  const item = read(SHARED[1]);
  const seller = item.indexOf("if (!isAdmin) {\n        // Seller branch only");
  check("S5 item-request/transition: guard is inside the non-admin (seller) branch, after WHO is decided and before the vendor lookup",
    item.indexOf("const isSeller =") < seller && seller > 0 && item.indexOf("isSellerEmailVerified(requester)") > seller
      && item.indexOf("isSellerEmailVerified(requester)") < item.indexOf("db.collection(\"vendors\").where(\"uid\", \"==\", requester.uid)"),
    String(seller));
}
{
  const users = allRoutes.filter((p) => /from "@\/lib\/sellerEmailVerification"/.test(read(p)));
  const expected = [...sellerRoutes, ...EXTRA, ...SHARED].sort();
  check("S6 EXACTLY the approved 28 route files use the guard — no admin, customer, checkout or public route",
    JSON.stringify(users) === JSON.stringify(expected),
    `extra=${users.filter((u) => !expected.includes(u)).join(",")} missing=${expected.filter((e) => !users.includes(e)).join(",")}`);
  check("S7 exempt: /api/vendor-registered and /api/auth/send-verification-email do not use the guard",
    !users.includes("app/api/vendor-registered/route.ts") && !users.includes("app/api/auth/send-verification-email/route.ts")
      && allRoutes.includes("app/api/vendor-registered/route.ts") && allRoutes.includes("app/api/auth/send-verification-email/route.ts"));
  check("S8 exempt: no /api/admin/* route uses the guard", !users.some((u) => u.startsWith("app/api/admin/")));
  const serverAuth = read("lib/serverAuth.ts");
  check("S9 verifyRequestUser itself is unchanged by this guard (no reference to the seller guard)", !/sellerEmailVerification|EMAIL_NOT_VERIFIED/.test(serverAuth));
  const pub = ["app/store/[id]/page.tsx", "app/store/page.tsx", "app/seller/[id]/page.tsx"].map(read).join("\n");
  check("S10 public storefront pages (/store, /store/[id], /seller/[id]) do not use the guard or the client handler", !/sellerEmailVerification/.test(pub));
  const layout = read("app/seller/layout.js");
  const kyc = read("app/seller-kyc/page.tsx");
  check("S11 the seller dashboard layout and the KYC page install the client handler (layout skips it on the public storefront)",
    /installSellerEmailNotVerifiedHandler\(window/.test(layout) && /if \(isPublicStorefront\) return;\n    return installSellerEmailNotVerifiedHandler/.test(layout)
      && /installSellerEmailNotVerifiedHandler\(window/.test(kyc));
}

check("N1 no network call was made", refused.length === 0, refused.join(","));

console.log(`\n${pass}/${pass + fail} seller-email-guard helper checks passed`);
process.exit(fail === 0 ? 0 : 1);
