/*
 * Emulator test — the public stores directory (/store), H1 / M-1.
 *
 * Proves, with SYNTHETIC profiles on the local Firestore emulator, through the
 * real loader (lib/storefront/storeDirectory.ts) AND the real server page
 * (app/store/page.tsx, rendered to HTML exactly as the browser receives it):
 *   D1  Approved stores are listed;
 *   D2  Pending, Rejected, Blocked, suppressed, lower-case "approved",
 *       uid-mismatched and uid-less profiles are NOT listed;
 *   D3  every entry holds exactly the allow-listed directory fields;
 *   D4  personal fields (name / email / phone), suppression metadata
 *       (operator id, reason), counters and unknown fields never appear in
 *       the loader output or the rendered page;
 *   D5  the page is a server component (an async function rendered here
 *       without a browser) whose HTML keeps the existing directory UI: the
 *       count, each card's name, location, rating and Visit Store link, and
 *       the empty state;
 *   D6  unsafe logo URLs are not passed through (same rule as /store/[id]).
 *
 *   npm test -- store-directory
 */
import crypto from "node:crypto";
import { renderToStaticMarkup } from "react-dom/server";

if (!process.env.FIRESTORE_EMULATOR_HOST || !/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST)) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST is not a local emulator. Run under `firebase emulators:exec`.");
  process.exit(2);
}
const PROJECT_ID = "demo-yomico-test";
// A throwaway synthetic service account so lib/firebaseAdmin initialises —
// against the EMULATOR (FIRESTORE_EMULATOR_HOST), never a real project.
{
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  process.env.FIREBASE_SERVICE_ACCOUNT_KEY = JSON.stringify({
    type: "service_account", project_id: PROJECT_ID, private_key_id: "test-key-id", private_key: privateKey,
    client_email: `test@${PROJECT_ID}.iam.gserviceaccount.com`, client_id: "000000000000000000000",
    token_uri: "https://oauth2.googleapis.com/token",
  });
}
process.env.GCLOUD_PROJECT = PROJECT_ID;
delete process.env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS;

// `server-only` is not a direct dependency: Next.js resolves it to its bundled
// copy, choosing empty.js under the "react-server" condition (server code) and
// a module that THROWS otherwise (client code). Mirror that here for server code.
// (The file is chosen directly: the CommonJS loader ignores added conditions.)
const nodeModule = await import("node:module");
const SERVER_ONLY_SERVER = new URL("../../../node_modules/next/dist/compiled/server-only/empty.js", import.meta.url).href;
nodeModule.registerHooks({
  resolve(specifier: string, context: any, nextResolve: any) {
    if (specifier === "server-only") return { url: SERVER_ONLY_SERVER, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});

const { getAdminDb } = await import("../../../lib/firebaseAdmin.ts");
const dir = await import("../../../lib/storefront/storeDirectory.ts");
const { default: StoresPage, dynamic } = await import("../../../app/store/page.tsx");
const db = getAdminDb();

let pass = 0;
let fail = 0;
function record(name: string, ok: boolean, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : "  — " + detail}`);
}
const J = (v: unknown) => JSON.stringify(v);
/** JSON of a flat object with its keys sorted (order-independent comparison). */
const SK = (o: unknown) => JSON.stringify(Object.entries((o || {}) as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)));

// Synthetic values that must never reach a browser.
const SECRET = {
  fullName: "Hiddenowner Synthetic", email: "hidden.owner@example.com", businessPhone: "9000077777",
  suppressedBy: "operator:secret-op", suppressedReason: "orphan public profile — no seller record",
  businessType: "SecretTypeLLP", notes: "internal-note-xyz",
};
const LOGO = "https://firebasestorage.googleapis.com/v0/b/demo/o/logo.png?alt=media";
const P = {
  A: "approvedAlphaUid000000000000", B: "approvedBetaUid0000000000000", PEND: "pendingUid00000000000000000",
  REJ: "rejectedUid0000000000000000", BLK: "blockedUid00000000000000000", SUP: "suppressedUid00000000000000",
  LOW: "lowercaseUid000000000000000", MISM: "mismatchUid0000000000000000", NOUID: "nouidUid00000000000000000",
};
const NAMES: Record<string, string> = {
  A: "Alpha Approved Store", B: "Beta Approved Store", PEND: "Pending Store Name", REJ: "Rejected Store Name",
  BLK: "Blocked Store Name", SUP: "Suppressed Store Name", LOW: "Lowercase Store Name", MISM: "Mismatch Store Name",
  NOUID: "Nouid Store Name",
};

async function clear() { await db.recursiveDelete(db.collection("vendors_public")); }
async function seed() {
  const put = (key: keyof typeof P, data: Record<string, unknown>) =>
    db.collection("vendors_public").doc(P[key]).set({ uid: P[key], businessName: NAMES[key], city: "Testpur", state: "Teststate", ...data });
  // A: a pre-H1 profile still holding personal + internal fields, and an unsafe logo.
  await put("A", { status: "Approved", rating: 0, storeLogo: "javascript:alert(1)", ...SECRET, totalRevenue: 98765 });
  await put("B", { status: "Approved", rating: 4.5, storeLogo: LOGO, storeBanner: "" });
  await put("PEND", { status: "Pending" });
  await put("REJ", { status: "Rejected" });
  await put("BLK", { status: "Blocked" });
  await put("SUP", { status: "Blocked", statusBeforeSuppression: "Approved", suppressedReason: SECRET.suppressedReason, suppressedBy: SECRET.suppressedBy });
  await put("LOW", { status: "approved" });
  await put("MISM", { status: "Approved", uid: "someOtherUid00000000000000" });
  await db.collection("vendors_public").doc(P.NOUID).set({ businessName: NAMES.NOUID, status: "Approved" });
}

try {
  await clear();
  await seed();

  // ---- loader ----
  const logs: unknown[][] = [];
  const sink = (event: string, details: Record<string, string | number>) => { logs.push([event, details]); };
  const first = await dir.loadStoreDirectory(db, sink);
  const entries = first.stores;
  const uids = entries.map((e) => e.uid).sort();
  record("D1 Approved stores are listed (both Approved profiles)",
    J(uids) === J([P.A, P.B].sort()), J(uids));
  record("D2 Pending, Rejected, Blocked, suppressed, lower-case 'approved', uid-mismatched and uid-less profiles are NOT listed",
    !uids.some((u) => [P.PEND, P.REJ, P.BLK, P.SUP, P.LOW, P.MISM, P.NOUID].includes(u)), J(uids));
  const ALLOWED = ["uid", "businessName", "storeLogo", "city", "state", "rating"];
  record("D3 every entry has EXACTLY the directory fields (uid, businessName, storeLogo, city, state, rating) — no other key",
    entries.every((e) => J(Object.keys(e).sort()) === J([...ALLOWED].sort())), J(entries.map((e) => Object.keys(e))));
  const loaderText = J(entries);
  const leaked = Object.values(SECRET).filter((v) => loaderText.includes(v)).concat(loaderText.includes("98765") ? ["totalRevenue"] : []);
  record("D4 the loader output carries no personal field, suppression metadata, counter or unknown field value",
    leaked.length === 0, J(leaked));
  const a = entries.find((e) => e.uid === P.A);
  const b = entries.find((e) => e.uid === P.B);
  record("D6 an unsafe logo (javascript:) is dropped (null); a Firebase Storage logo is kept; rating passes through (0 / 4.5)",
    a?.storeLogo === null && b?.storeLogo === LOGO && a?.rating === 0 && b?.rating === 4.5, J({ a, b }));

  // ---- the real server page, rendered to the HTML a browser receives ----
  const element = await StoresPage();
  const html = renderToStaticMarkup(element);
  const htmlLeaks = Object.values(SECRET).filter((v) => html.includes(v))
    .concat(["Pending Store Name", "Rejected Store Name", "Blocked Store Name", "Suppressed Store Name", "Lowercase Store Name", "Mismatch Store Name", "Nouid Store Name", "98765", "javascript:"].filter((v) => html.includes(v)));
  record("D4 the rendered /store page contains no personal field, suppression metadata, counter, unapproved store or unsafe URL",
    htmlLeaks.length === 0, J(htmlLeaks));
  record("D5 /store is a server component rendered per request (async page, dynamic = force-dynamic)",
    typeof StoresPage === "function" && StoresPage.constructor.name === "AsyncFunction" && dynamic === "force-dynamic");
  record("D5 the existing directory UI is kept: store count, both cards (name, city / state, rating or 'New'), Visit Store links to /store/<uid>",
    html.includes("2 Stores Available") && html.includes(NAMES.A) && html.includes(NAMES.B) && html.includes("Testpur, Teststate") &&
      html.includes("⭐ 4.5") && html.includes("⭐ New") && html.includes(`href="/store/${P.A}"`) && html.includes(`href="/store/${P.B}"`) &&
      html.includes("Visit Store") && html.includes("/user.png"),
    html.slice(0, 300));

  await clear();
  const emptyHtml = renderToStaticMarkup(await StoresPage());
  record("D5 with no Approved store the page shows the empty state (0 stores, 'No stores found.')",
    emptyHtml.includes("0 Stores Available") && emptyHtml.includes("No stores found."), emptyHtml.slice(0, 200));

  // Direct entry builder: a stored document is never spread into an entry.
  const built = dir.toStoreDirectoryEntry("x_uid", { uid: "x_uid", status: "Approved", businessName: "X", ...SECRET, extra: { deep: 1 } });
  record("D3 toStoreDirectoryEntry builds entries field by field: extra / personal / nested fields are dropped; non-Approved returns null",
    !!built && J(Object.keys(built).sort()) === J([...ALLOWED].sort()) &&
      dir.toStoreDirectoryEntry("y", { uid: "y", status: "Pending" }) === null &&
      dir.toStoreDirectoryEntry("y", { uid: "y", status: "Blocked", statusBeforeSuppression: "Approved" }) === null,
    J(built));

  // ======================= accuracy, ordering, diagnostics (E1–E9) =======================
  const cardCount = (html: string) => (html.match(/>Visit Store</g) || []).length;
  async function seedMany(n: number, nameFor: (i: number) => string, idFor = (i: number) => `bulk${String(i).padStart(4, "0")}Uid`) {
    for (let start = 0; start < n; start += 400) {
      const batch = db.batch();
      for (let i = start; i < Math.min(n, start + 400); i++) {
        const id = idFor(i);
        batch.set(db.collection("vendors_public").doc(id), { uid: id, businessName: nameFor(i), status: "Approved", city: "C", state: "S", rating: 0 });
      }
      await batch.commit();
    }
  }

  // E1 exactly 500 eligible stores: exact count, 500 cards, no "+".
  await clear();
  await seedMany(500, (i) => `Store ${String(i).padStart(4, "0")}`);
  const e1 = await dir.loadStoreDirectory(db, sink);
  const e1html = renderToStaticMarkup(await StoresPage());
  record("E1 exactly 500 eligible stores: hasMore false, label '500 Stores Available' (no '+'), 500 cards",
    e1.stores.length === 500 && e1.hasMore === false && e1html.includes(">500 Stores Available<") && !e1html.includes("500+") && cardCount(e1html) === 500,
    J({ n: e1.stores.length, hasMore: e1.hasMore, cards: cardCount(e1html) }));

  // E2 + E5: 501 eligible — "500+", 500 cards, and the overflow record (last in order) is never rendered.
  const OVER = "overflowUid0000000000000000";
  await db.collection("vendors_public").doc(OVER).set({ uid: OVER, businessName: "ZZZ Overflow Store", status: "Approved", city: "C", state: "S", rating: 0 });
  const e2 = await dir.loadStoreDirectory(db, sink);
  const e2html = renderToStaticMarkup(await StoresPage());
  record("E2 501 eligible stores: hasMore true, label '500+ Stores Available', exactly 500 entries and 500 cards",
    e2.stores.length === 500 && e2.hasMore === true && e2html.includes(">500+ Stores Available<") && cardCount(e2html) === 500,
    J({ n: e2.stores.length, hasMore: e2.hasMore, cards: cardCount(e2html) }));
  record("E5 the extra record read only to detect overflow is neither returned nor rendered",
    !e2.stores.some((s) => s.uid === OVER) && !e2html.includes("ZZZ Overflow Store") && !e2html.includes(OVER));

  // E3 stable order: businessName, then document id for ties; identical across loads.
  await clear();
  const tieIds = ["tieC000000000000000000000", "tieA000000000000000000000", "tieB000000000000000000000"];
  for (const id of tieIds) await db.collection("vendors_public").doc(id).set({ uid: id, businessName: "Same Name", status: "Approved" });
  await db.collection("vendors_public").doc("zzFirstByName00000000000").set({ uid: "zzFirstByName00000000000", businessName: "Aardvark Store", status: "Approved" });
  await db.collection("vendors_public").doc("aaLastByName000000000000").set({ uid: "aaLastByName000000000000", businessName: "Zebra Store", status: "Approved" });
  const o1 = (await dir.loadStoreDirectory(db, sink)).stores.map((s) => s.uid);
  const o2 = (await dir.loadStoreDirectory(db, sink)).stores.map((s) => s.uid);
  const expectOrder = ["zzFirstByName00000000000", "tieA000000000000000000000", "tieB000000000000000000000", "tieC000000000000000000000", "aaLastByName000000000000"];
  record("E3 order is businessName then document id (ties broken by id), identical on repeated loads",
    J(o1) === J(expectOrder) && J(o2) === J(o1), J({ o1, o2 }));

  // E4 + E7: skipped profiles are excluded, counted by reason, logged as counts only; the label counts only shown stores.
  await clear();
  logs.length = 0;
  await seedMany(3, (i) => `Good ${i}`);
  await db.collection("vendors_public").doc("missingUidDoc0000000000").set({ businessName: "Missing Uid Store", status: "Approved", ...SECRET });
  await db.collection("vendors_public").doc("mismatchDoc000000000000").set({ uid: "differentUid00000000000", businessName: "Mismatch Store", status: "Approved", ...SECRET });
  await db.collection("vendors_public").doc("bad.uid.value").set({ uid: "bad.uid.value", businessName: "Malformed Store", status: "Approved", ...SECRET });
  const e4 = await dir.loadStoreDirectory(db, sink);
  const e4html = renderToStaticMarkup(await StoresPage());
  record("E4 missing / mismatched / malformed uids are excluded and counted (1 each); label and cards show only the 3 listed stores",
    e4.stores.length === 3 && SK(e4.skipped) === SK({ "missing-uid": 1, "mismatched-uid": 1, "malformed-uid": 1 }) &&
      e4html.includes(">3 Stores Available<") && cardCount(e4html) === 3 &&
      !/Missing Uid Store|Mismatch Store|Malformed Store/.test(e4html),
    J({ skipped: e4.skipped, n: e4.stores.length }));
  const logText = J(logs);
  record("E7 the skipped-profiles log holds only the fixed event and integer counts — no ids, names or personal values",
    logs.length === 1 && logs[0][0] === "skipped-profiles" &&
      SK(logs[0][1]) === SK({ total: 3, "missing-uid": 1, "mismatched-uid": 1, "malformed-uid": 1 }) &&
      !Object.values(SECRET).some((v) => logText.includes(v)) && !/Store|Doc0|bad\.uid|differentUid/.test(logText),
    logText);

  // Cap + skips together: "N+" counts only shown stores.
  await clear();
  await seedMany(501, (i) => `Store ${String(i).padStart(4, "0")}`);
  for (const [id, data] of [["bulk0000Uid", { uid: "x" }], ["bulk0001Uid", { uid: "y" }]] as const) {
    await db.collection("vendors_public").doc(id).update(data);
  }
  const e4b = await dir.loadStoreDirectory(db, sink);
  const e4bhtml = renderToStaticMarkup(await StoresPage());
  record("E4 cap with skips: 501 Approved incl. 2 mismatched in the first 500 → 498 shown, label '498+' (never implies skipped stores were shown)",
    e4b.stores.length === 498 && e4b.hasMore && e4bhtml.includes(">498+ Stores Available<") && cardCount(e4bhtml) === 498,
    J({ n: e4b.stores.length, hasMore: e4b.hasMore }));

  // E6 + E7: a load failure gives the safe retry state; the server log holds a safe code only.
  const adminDb: any = getAdminDb();
  const origCollection = adminDb.collection;
  const captured: unknown[][] = [];
  const origWarn = console.warn, origError = console.error;
  console.warn = (...a: unknown[]) => { captured.push(a); };
  console.error = (...a: unknown[]) => { captured.push(a); };
  let failHtml = "", failHtml2 = "";
  try {
    adminDb.collection = () => { throw Object.assign(new Error(`boom ${SECRET.email} /srv/secret/path`), { code: "unavailable" }); };
    failHtml = renderToStaticMarkup(await StoresPage());
    adminDb.collection = () => { throw Object.assign(new Error("boom"), { code: `bad code ${SECRET.email}` }); };
    failHtml2 = renderToStaticMarkup(await StoresPage());
  } finally {
    adminDb.collection = origCollection;
    console.warn = origWarn;
    console.error = origError;
  }
  record("E6 a load failure renders the safe retry state ('Try again' link to /store), no count, no error details",
    failHtml.includes("We couldn&#x27;t load stores right now") && /href="\/store"[^>]*>Try again</.test(failHtml) &&
      !failHtml.includes("Stores Available") && !failHtml.includes("boom") && !failHtml.includes(SECRET.email) && !failHtml.includes("/srv/"),
    failHtml.slice(0, 300));
  const capText = J(captured);
  record("E7 failure logs are exactly '[store-directory] load-failed' with a safe code ('unavailable'; an unsafe code becomes 'unknown') — no message, path or email",
    J(captured) === J([["[store-directory] load-failed", { code: "unavailable" }], ["[store-directory] load-failed", { code: "unknown" }]]) &&
      !capText.includes("boom") && !capText.includes(SECRET.email) && failHtml2.includes("Try again"),
    capText);

  // E8 ratings outside 0–5 or not finite numbers become 0 ("New"); valid ones pass.
  const rated = (r: unknown) => dir.toStoreDirectoryEntry("r_uid", { uid: "r_uid", status: "Approved", rating: r })?.rating;
  const bad = [-1, 5.01, 6, "4", NaN, Infinity, null, { v: 4 }].map(rated);
  record("E8 ratings: -1, 5.01, 6, '4', NaN, Infinity, null and objects all become 0; 0, 3.2 and 5 are kept",
    bad.every((r) => r === 0) && rated(0) === 0 && rated(3.2) === 3.2 && rated(5) === 5, J(bad));

  // E9 server-only boundary: loaded WITHOUT the react-server condition (as a
  // client bundle would), the module refuses to load.
  const { spawnSync } = await import("node:child_process");
  const pathMod = await import("node:path");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const REPO = pathMod.resolve(pathMod.dirname(fileURLToPath(import.meta.url)), "../../..");
  const target = pathToFileURL(pathMod.join(REPO, "lib/storefront/storeDirectory.ts")).href;
  const childCode = `
    const m = await import("node:module");
    const CLIENT = ${J(pathToFileURL(pathMod.join(REPO, "node_modules/next/dist/compiled/server-only/index.js")).href)};
    m.registerHooks({ resolve(s, c, n) { return s === "server-only" ? { url: CLIENT, shortCircuit: true } : n(s, c); } });
    try { await import(${J(target)}); console.log("LOADED"); } catch (e) { console.log("REFUSED:" + String(e && e.message)); }`;
  const childFile = pathMod.join(REPO, "scripts/test/store-directory/.client-probe.mts");
  const fsMod = await import("node:fs");
  fsMod.writeFileSync(childFile, childCode);
  let probe;
  try {
    probe = spawnSync(process.execPath, [pathMod.join(REPO, "node_modules/tsx/dist/cli.mjs"), "--tsconfig", "scripts/test/mobile-variant/tsconfig.harness.json", childFile],
      { cwd: REPO, encoding: "utf8", timeout: 120000, env: { ...process.env } });
  } finally {
    fsMod.rmSync(childFile, { force: true });
  }
  record("E9 without the react-server condition (a client bundle), lib/storefront/storeDirectory.ts refuses to load ('cannot be imported from a Client Component')",
    /REFUSED:.*cannot be imported from a Client Component/.test(probe.stdout) && !/LOADED/.test(probe.stdout),
    `${probe.status} ${probe.stdout} ${(probe.stderr || "").slice(0, 300)}`);
  // ...and only server code imports it: no "use client" module in app/, components/ or lib/ imports it.
  const importers: string[] = [];
  const walk = (d: string) => {
    for (const e of fsMod.readdirSync(d, { withFileTypes: true })) {
      const p = pathMod.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== "node_modules" && !e.name.startsWith(".")) walk(p); }
      else if (/\.(tsx?|jsx?|mts)$/.test(e.name)) {
        const src = fsMod.readFileSync(p, "utf8");
        if (/storefront\/storeDirectory/.test(src)) importers.push(pathMod.relative(REPO, p).replace(/\\/g, "/") + (/^\s*["']use client["']/m.test(src) ? " [client]" : ""));
      }
    }
  };
  for (const d of ["app", "components", "lib"]) if (fsMod.existsSync(pathMod.join(REPO, d))) walk(pathMod.join(REPO, d));
  record("E9 the only importer is the server page app/store/page.tsx (no client module imports it), and that page loads and renders on the server (D5/E1)",
    J(importers.filter((p) => p !== "lib/storefront/storeDirectory.ts")) === J(["app/store/page.tsx"]), J(importers));
} catch (e) {
  record("HARNESS ERROR", false, (e as Error).stack || String(e));
} finally {
  await clear();
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
