/*
 * Emulator test — scripts/ops/clean-public-profile-personal-fields.ts
 * (H1 cleanup: remove fullName / email / businessPhone from EXISTING
 * vendors_public profiles).
 *
 * Proves, with SYNTHETIC data on the local Firestore emulator:
 *   C1  dry run (one and all) writes NOTHING anywhere and counts correctly;
 *   C2  apply removes exactly the three personal fields — every other field
 *       (status, name, logo, rating, nested data, legacy non-personal fields)
 *       is unchanged, and no profile is deleted or created;
 *   C3  the private vendors records, products and every other collection are
 *       untouched; one audit entry per cleaned profile, field NAMES only;
 *   C4  idempotent: a second apply changes nothing and writes no audit entry;
 *   C5  --profile-id cleans only that profile; a missing profile is refused
 *       and nothing is created;
 *   C6  paging: --all with a page size of 2 reaches every profile;
 *   C7  output is counts only — never a profile id, a name, an email or a
 *       phone number;
 *   C8  the CLI guard refuses production, non-local hosts, non-demo projects,
 *       credentials, bad / duplicate / conflicting arguments — before any
 *       Firebase access;
 *   C9  a profile with a field whose VALUE is empty or null is still cleaned
 *       (presence, not value, decides).
 *
 *   npm test -- ops-public-profile-cleanup
 */
if (!process.env.FIRESTORE_EMULATOR_HOST || !/^(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST)) {
  console.error("REFUSING TO RUN: FIRESTORE_EMULATOR_HOST is not a local emulator. Run under `firebase emulators:exec`.");
  process.exit(2);
}
const PROJECT_ID = "demo-yomico-test";

const { initializeApp } = await import("firebase-admin/app");
const { getFirestore, FieldValue } = await import("firebase-admin/firestore");
const tool = await import("../../ops/clean-public-profile-personal-fields.ts");

const app = initializeApp({ projectId: PROJECT_ID }, "ops-public-profile-cleanup-test");
const db = getFirestore(app);
const ops = { deleteField: () => FieldValue.delete(), serverTimestamp: () => FieldValue.serverTimestamp() };
const OPERATOR = "operator:test-admin";

let pass = 0;
let fail = 0;
function record(name: string, ok: boolean, detail = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : "  — " + detail}`);
}
const J = (v: unknown) => JSON.stringify(v);

// Synthetic personal data — must never appear in any output.
const PII = { fullName: "Synthetic Ownername", email: "owner.synthetic@example.com", businessPhone: "9000012345" };
const PUBLIC = { businessName: "Synthetic Shop", status: "Approved", storeLogo: "https://x/logo.png", storeBanner: "", city: "Testpur", state: "Teststate", rating: 4 };
const ID = {
  LEGACY: "legacyProfileAAAAAAAAAAAAAAA", PARTIAL: "partialProfileBBBBBBBBBBBBBB", CLEAN: "cleanProfileCCCCCCCCCCCCCCCC",
  EMPTY: "emptyValueProfileDDDDDDDDDDD", BLOCKED: "blockedLegacyEEEEEEEEEEEEEEE", ONE: "singleTargetFFFFFFFFFFFFFFFF",
};

async function clearAll() {
  for (const c of ["vendors_public", "vendors", "audit_logs", "products"]) await db.recursiveDelete(db.collection(c));
}
async function seed() {
  const pub = (id: string, data: Record<string, unknown>) => db.collection("vendors_public").doc(id).set({ uid: id, ...data });
  await pub(ID.LEGACY, { ...PUBLIC, ...PII, businessType: "Sole Proprietorship", totalRevenue: 1500, nested: { a: 1, b: [1, 2] } });
  await pub(ID.PARTIAL, { ...PUBLIC, email: PII.email });
  await pub(ID.CLEAN, { ...PUBLIC });
  await pub(ID.EMPTY, { ...PUBLIC, fullName: "", email: null, businessPhone: "" });
  await pub(ID.BLOCKED, { ...PUBLIC, status: "Blocked", ...PII, statusBeforeSuppression: "Approved", suppressedReason: "x" });
  await pub(ID.ONE, { ...PUBLIC, ...PII });
  // Private records keep personal data legitimately — must never be touched.
  await db.collection("vendors").doc("vLegacy").set({ uid: ID.LEGACY, ...PII, accountNumber: "000011112222", status: "Approved" });
  await db.collection("products").doc("p1").set({ vendorId: ID.LEGACY, title: "x" });
}
async function snapshotAll(): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const c of (await db.listCollections()).map((x) => x.id)) {
    for (const d of (await db.collection(c).get()).docs) out[`${c}/${d.id}`] = `${d.updateTime.toMillis()}`;
  }
  return out;
}
const changed = (a: Record<string, string>, b: Record<string, string>) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]).sort();
const profile = async (id: string) => (await db.collection("vendors_public").doc(id).get()).data() as Record<string, unknown> | undefined;
const without = (d: Record<string, unknown> | undefined, keys: string[]) =>
  Object.fromEntries(Object.entries(d || {}).filter(([k]) => !keys.includes(k)));
const PERSONAL = ["fullName", "email", "businessPhone"];
const leaks = (text: string) => [...Object.values(PII), "Ownername", ...Object.values(ID)].filter((s) => text.includes(s));

try {
  await clearAll();
  await seed();
  const before = await snapshotAll();
  const storedBefore: Record<string, Record<string, unknown> | undefined> = {};
  for (const id of Object.values(ID)) storedBefore[id] = await profile(id);

  // ---- C1 dry run ----
  const dryAll = await tool.runCleanup(db, { operator: OPERATOR, apply: false, all: true, maxProfiles: 100 }, ops);
  const dryOne = await tool.runCleanup(db, { operator: OPERATOR, apply: false, profileId: ID.ONE }, ops);
  const afterDry = await snapshotAll();
  record("C1 dry run (all and one profile) writes NOTHING and counts what would change (6 scanned, 5 with personal fields, 1 clean, 0 cleaned)",
    changed(before, afterDry).length === 0 && !("refusal" in dryAll) && dryAll.scanned === 6 && dryAll.withPersonalFields === 5 &&
      dryAll.alreadyClean === 1 && dryAll.cleaned === 0 && dryAll.mode === "dry-run" &&
      J(dryAll.fieldCounts) === J({ fullName: 4, email: 5, businessPhone: 4 }) &&
      !("refusal" in dryOne) && dryOne.scanned === 1 && dryOne.withPersonalFields === 1 && dryOne.cleaned === 0,
    J({ dryAll, dryOne, changed: changed(before, afterDry) }));

  // ---- C5 single profile ----
  const one = await tool.runCleanup(db, { operator: OPERATOR, apply: true, profileId: ID.ONE }, ops);
  const afterOne = await snapshotAll();
  const changedOne = changed(afterDry, afterOne);
  record("C5 --profile-id cleans ONLY that profile (+ its one audit entry); every other profile is untouched",
    !("refusal" in one) && one.cleaned === 1 && changedOne.filter((k) => k.startsWith("vendors_public/")).length === 1 &&
      changedOne.includes(`vendors_public/${ID.ONE}`) && changedOne.filter((k) => k.startsWith("audit_logs/")).length === 1 &&
      changedOne.length === 2,
    J({ one, changedOne }));
  const missing = await tool.runCleanup(db, { operator: OPERATOR, apply: true, profileId: "doesNotExist0000000000000000" }, ops);
  record("C5 a missing --profile-id is refused (counted) and nothing is created",
    !("refusal" in missing) && missing.refused === 1 && missing.cleaned === 0 && !(await profile("doesNotExist0000000000000000")),
    J(missing));

  // ---- C2 / C3 / C6 apply all with page size 2 ----
  const preApply = await snapshotAll();
  const applied = await tool.runCleanup(db, { operator: OPERATOR, apply: true, all: true, maxProfiles: 100, pageSize: 2 }, ops);
  const afterApply = await snapshotAll();
  const changedApply = changed(preApply, afterApply);
  const after: Record<string, Record<string, unknown> | undefined> = {};
  for (const id of Object.values(ID)) after[id] = await profile(id);

  record("C6 --all with page size 2 reaches every profile (6 scanned across 3+ pages); the 4 remaining legacy profiles are cleaned",
    !("refusal" in applied) && applied.scanned === 6 && applied.cleaned === 4 && applied.alreadyClean === 2 && applied.mode === "apply",
    J(applied));
  record("C2 every profile now holds NONE of fullName / email / businessPhone (values empty or null too — presence decides)",
    Object.values(after).every((d) => !!d && PERSONAL.every((k) => !(k in d))),
    J(Object.fromEntries(Object.entries(after).map(([k, d]) => [k, Object.keys(d || {})]))));
  record("C2 every OTHER field of every profile is exactly as stored before (status, name, logo, rating, nested, suppression and legacy non-personal fields); no profile deleted or created",
    Object.values(ID).every((id) => J(without(after[id], PERSONAL)) === J(without(storedBefore[id], PERSONAL))) &&
      (await db.collection("vendors_public").get()).size === 6,
    "");
  const vendorsAfter = (await db.collection("vendors").doc("vLegacy").get()).data() || {};
  const audits = (await db.collection("audit_logs").where("action", "==", tool.AUDIT_ACTION).get()).docs.map((d) => d.data());
  record("C3 the private vendors record (with its personal data) and products are untouched; only vendors_public + audit_logs change",
    !changedApply.some((k) => k.startsWith("vendors/") || k.startsWith("products/")) &&
      changedApply.every((k) => k.startsWith("vendors_public/") || k.startsWith("audit_logs/")) &&
      vendorsAfter.email === PII.email && vendorsAfter.fullName === PII.fullName && vendorsAfter.accountNumber === "000011112222",
    J(changedApply));
  record("C3 one audit entry per cleaned profile (5 total), naming the removed FIELDS only — never a value",
    audits.length === 5 && audits.every((a) => a.actorUid === OPERATOR && a.details?.operation === tool.OPERATION &&
      Array.isArray(a.details?.fieldsRemoved) && a.details.fieldsRemoved.every((f: string) => PERSONAL.includes(f))) &&
      leaks(J(audits).replace(new RegExp(Object.values(ID).join("|"), "g"), "")).length === 0,
    J(audits.map((a) => a.details)));

  // ---- C4 idempotent ----
  const again = await tool.runCleanup(db, { operator: OPERATOR, apply: true, all: true, maxProfiles: 100 }, ops);
  const afterAgain = await snapshotAll();
  record("C4 a second apply is a no-op: 6 already clean, 0 cleaned, nothing written (no audit entry either)",
    !("refusal" in again) && again.cleaned === 0 && again.alreadyClean === 6 && changed(afterApply, afterAgain).length === 0,
    J({ again, changed: changed(afterApply, afterAgain) }));

  // ---- C7 output: counts only ----
  await clearAll(); await seed();
  const lines: string[] = [];
  const deps = { openDb: async () => ({ db, ops }), out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
  const env = { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" };
  const codeDry = await tool.runCli(["--project", PROJECT_ID, "--operator", OPERATOR, "--all", "--max-profiles", "100"], env, deps);
  const codeApply = await tool.runCli(["--project", PROJECT_ID, "--operator", OPERATOR, "--all", "--max-profiles", "100", "--apply"], env, deps);
  const codeOne = await tool.runCli(["--project", PROJECT_ID, "--operator", OPERATOR, "--profile-id", ID.CLEAN, "--apply"], env, deps);
  const text = lines.join("\n");
  record("C7 CLI output (dry run, apply, one profile) is counts only: no profile id, owner name, email or phone ever printed; exit codes 0",
    codeDry === 0 && codeApply === 0 && codeOne === 0 && leaks(text).length === 0 && /"cleaned":5/.test(text),
    `codes=${codeDry}/${codeApply}/${codeOne} leaks=${J(leaks(text))}`);

  // ---- C8 CLI guards (pure: refused before any Firebase access) ----
  let opened = 0;
  const guardDeps = { openDb: async () => { opened++; return { db, ops }; }, out: () => {}, err: () => {} };
  const base = ["--project", PROJECT_ID, "--operator", OPERATOR, "--all", "--max-profiles", "100"];
  const local = { FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080" };
  const cases: [string, string[], Record<string, string | undefined>][] = [
    ["no emulator (production)", base, {}],
    ["ALLOW_PRODUCTION set", base, { ...local, ALLOW_PRODUCTION: "yes" }],
    ["remote emulator host", base, { FIRESTORE_EMULATOR_HOST: "10.0.0.5:8080" }],
    ["host without port", base, { FIRESTORE_EMULATOR_HOST: "localhost" }],
    ["non-demo project", ["--project", "yogi-mart", "--operator", OPERATOR, "--all", "--max-profiles", "100"], local],
    ["credentials present", base, { ...local, GOOGLE_APPLICATION_CREDENTIALS: "/x.json" }],
    ["both --all and --profile-id", [...base, "--profile-id", ID.ONE], local],
    ["neither --all nor --profile-id", ["--project", PROJECT_ID, "--operator", OPERATOR], local],
    ["duplicate flag", [...base, "--apply", "--apply"], local],
    ["unknown argument", [...base, "--everything"], local],
    ["bad profile id", ["--project", PROJECT_ID, "--operator", OPERATOR, "--profile-id", "a/b"], local],
    ["missing operator", ["--project", PROJECT_ID, "--all", "--max-profiles", "100"], local],
  ];
  const results: string[] = [];
  for (const [name, argv, e] of cases) {
    const code = await tool.runCli(argv, e, guardDeps);
    if (code !== 2) results.push(`${name}=${code}`);
  }
  record("C8 every unsafe configuration is refused with exit 2 BEFORE Firebase is opened (production, ALLOW_PRODUCTION, remote / port-less host, non-demo project, credentials, conflicting / duplicate / unknown args, bad id, no operator)",
    results.length === 0 && opened === 0, J({ results, opened }));
  record("C8 production is disabled in this build and the tool removes exactly fullName, email and businessPhone",
    tool.PRODUCTION_ENABLED === false && J([...tool.FIELDS_TO_REMOVE].sort()) === J(["businessPhone", "email", "fullName"]));

  // ======================= F1–F5 hardening =======================
  // Synthetic profiles named so their document-id order is known: f1 < f2 < … .
  const F = ["f1", "f2", "f3", "f4", "f5"].map((p) => `${p}ProfileHardening0000000000`);
  const seedF = async () => {
    await clearAll();
    for (const id of F) await db.collection("vendors_public").doc(id).set({ uid: id, ...PUBLIC, ...PII });
  };
  const runAll = (extra: Record<string, unknown> = {}, hooks: Record<string, unknown> = {}) =>
    tool.runCleanup(db, { operator: OPERATOR, apply: true, all: true, maxProfiles: 100, pageSize: 2, ...extra }, ops, hooks as any);
  const sum = (r: unknown) => r as Exclude<Awaited<ReturnType<typeof tool.runCleanup>>, { refusal: string }>;

  // H1 (1): a profile changes between the page read and its transaction.
  await seedF();
  await db.collection("vendors_public").doc(F[0]).set({ uid: F[0], ...PUBLIC }); // starts CLEAN
  const h1 = sum(await runAll({}, {
    beforeProfile: async (ref: any) => {
      if (ref.id === F[0]) await ref.update({ email: PII.email, storeLogo: "https://x/changed.png" });
    },
  }));
  const p0 = await profile(F[0]);
  record("H1 a profile that GAINS a personal field and a new logo after the page read is re-read in its transaction: email removed, the new logo kept, counted as cleaned",
    !!p0 && !("email" in p0) && p0.storeLogo === "https://x/changed.png" && h1.cleaned === 5 && h1.failed === 0,
    J({ h1, p0 }));

  // H2 (2): a concurrent update while the transaction is open is preserved.
  await seedF();
  let concurrent: Promise<unknown> | null = null;
  const h2 = sum(await runAll({ profileId: F[1], all: undefined, maxProfiles: undefined }, {
    afterRead: (ref: any, attempt: number) => {
      if (attempt === 1) concurrent = ref.update({ storeBanner: "https://x/concurrent.png", rating: 2 }); // not awaited
    },
  }));
  await concurrent;
  const p1 = await profile(F[1]);
  record("H2 a write made by someone else while the cleanup transaction is open is NOT overwritten: their banner and rating stay, the personal fields are gone (field-level update; a retry, if the emulator forces one, re-reads)",
    !!p1 && p1.storeBanner === "https://x/concurrent.png" && p1.rating === 2 && PERSONAL.every((k) => !(k in p1)) &&
      p1.businessName === PUBLIC.businessName && h2.cleaned === 1,
    J({ h2, p1 }));

  // H3 (3, 7): a profile disappears before its transaction.
  await seedF();
  const h3 = sum(await runAll({}, {
    beforeProfile: async (ref: any) => { if (ref.id === F[2]) await ref.delete(); },
  }));
  record("H3 a profile deleted after the page read is REFUSED (reason profile-not-found), not recreated; the others are still cleaned; exit code 3 (non-zero)",
    h3.refused === 1 && J(h3.refusalReasons) === J({ "profile-not-found": 1 }) && h3.cleaned === 4 && h3.failed === 0 &&
      !(await profile(F[2])) && tool.exitCodeFor(h3) === 3,
    J(h3));

  // H4–H6 (4, 5, 6): one profile fails, later profiles are still processed.
  await seedF();
  const h4 = sum(await runAll({}, {
    beforeProfile: (ref: any) => {
      if (ref.id === F[1]) throw Object.assign(new Error(`synthetic failure for ${ref.path}`), { code: "aborted" });
    },
  }));
  const after4 = await Promise.all(F.map((id) => profile(id)));
  record("H4 one profile failing does not stop the run: the 4 later/earlier profiles are cleaned, the failed one keeps its fields untouched",
    h4.cleaned === 4 && h4.failed === 1 && PERSONAL.every((k) => k in (after4[1] || {})) &&
      after4.filter((d, i) => i !== 1).every((d) => PERSONAL.every((k) => !(k in (d || {})))),
    J(h4));
  record("H5 partial counts are exact: scanned 5 = cleaned 4 + failed 1; failureCodes {aborted: 1}; no refusal; not aborted",
    h4.scanned === 5 && h4.cleaned + h4.failed === 5 && J(h4.failureCodes) === J({ aborted: 1 }) && h4.refused === 0 && h4.aborted === false,
    J(h4));
  record("H6 any failure gives a NON-ZERO exit code (1) — a failed run is never reported as success",
    tool.exitCodeFor(h4) === 1, String(tool.exitCodeFor(h4)));

  // H6b: a permission failure is fatal — the run stops and says so.
  await seedF();
  const h6 = sum(await runAll({}, {
    beforeProfile: (ref: any) => { if (ref.id === F[1]) throw Object.assign(new Error("denied"), { code: 7 }); },
  }));
  const last6 = (await profile(F[4])) || {};
  record("H6b a PERMISSION_DENIED failure is not swallowed: the run stops (aborted), counts show 1 cleaned + 1 failed, later profiles untouched, exit 1",
    h6.aborted === true && h6.scanned === 2 && h6.cleaned === 1 && h6.failed === 1 && J(h6.failureCodes) === J({ "7": 1 }) &&
      PERSONAL.every((k) => k in last6) && tool.exitCodeFor(h6) === 1,
    J(h6));

  // H8 (8): after a failure, a re-run completes and a further re-run is a no-op.
  const rerun1 = sum(await runAll());
  const rerun2 = sum(await runAll());
  record("H8 re-running after a failed run cleans what remained (exit 0); a further re-run changes nothing (exit 0, 5 already clean)",
    rerun1.cleaned === 4 && rerun1.failed === 0 && tool.exitCodeFor(rerun1) === 0 &&
      rerun2.cleaned === 0 && rerun2.alreadyClean === 5 && tool.exitCodeFor(rerun2) === 0,
    J({ rerun1, rerun2 }));

  // H9 / H10 (9, 10): --max-profiles stops BEFORE further transactions.
  await seedF();
  const started: string[] = [];
  const h9 = sum(await runAll({ maxProfiles: 2 }, { beforeProfile: (ref: any) => { started.push(ref.id); } }));
  const after9 = await Promise.all(F.map((id) => profile(id)));
  record("H9 --max-profiles 2 processes exactly 2 profiles — the first two in document-id order — and reports stoppedAtLimit with exit code 4",
    h9.scanned === 2 && h9.cleaned === 2 && h9.stoppedAtLimit === true && h9.maxProfiles === 2 &&
      J(started) === J([F[0], F[1]]) && tool.exitCodeFor(h9) === 4,
    J({ h9, started }));
  record("H10 nothing beyond the limit was touched: profiles 3–5 still hold their (synthetic) personal fields and no transaction was started for them",
    after9.slice(2).every((d) => PERSONAL.every((k) => k in (d || {}))) && started.length === 2,
    J(started));
  await seedF();
  const exact = sum(await runAll({ maxProfiles: 5, pageSize: 5 }));
  record("H10b a limit equal to the number of profiles finishes normally (not reported as stopped at the limit; exit 0)",
    exact.scanned === 5 && exact.cleaned === 5 && exact.stoppedAtLimit === false && tool.exitCodeFor(exact) === 0,
    J(exact));

  // F3 / F5 CLI validation (pure: refused before Firebase is opened).
  let opened2 = 0;
  const deps2 = { openDb: async () => { opened2++; return { db, ops }; }, out: () => {}, err: () => {} };
  const ok = ["--project", PROJECT_ID, "--operator", OPERATOR, "--all"];
  const bad: [string, string[], Record<string, string | undefined>][] = [
    ["--all without --max-profiles", ok, local],
    ...["0", "-1", "1.5", "abc", "01", "1e3", "", "99999999999999999"].map((v): [string, string[], Record<string, string | undefined>] =>
      [`--max-profiles ${JSON.stringify(v)}`, [...ok, "--max-profiles", v], local]),
    ["duplicate --max-profiles", [...ok, "--max-profiles", "5", "--max-profiles", "6"], local],
    ["another demo project", ["--project", "demo-other", "--operator", OPERATOR, "--all", "--max-profiles", "5"], local],
    ["missing --project", ["--operator", OPERATOR, "--all", "--max-profiles", "5"], local],
    ["duplicate --project", [...ok, "--max-profiles", "5", "--project", PROJECT_ID], local],
    ["GCLOUD_PROJECT names another project", [...ok, "--max-profiles", "5"], { ...local, GCLOUD_PROJECT: "yogi-mart" }],
    ["GOOGLE_CLOUD_PROJECT names another project", [...ok, "--max-profiles", "5"], { ...local, GOOGLE_CLOUD_PROJECT: "demo-other" }],
    ["FIREBASE_CONFIG names another project", [...ok, "--max-profiles", "5"], { ...local, FIREBASE_CONFIG: JSON.stringify({ projectId: "yogi-mart" }) }],
    ["FIREBASE_CONFIG unverifiable (a path)", [...ok, "--max-profiles", "5"], { ...local, FIREBASE_CONFIG: "/etc/firebase.json" }],
    ["[::1] host but wrong project", ["--project", "demo-x", "--operator", OPERATOR, "--all", "--max-profiles", "5"], { FIRESTORE_EMULATOR_HOST: "[::1]:8080" }],
  ];
  const wrong: string[] = [];
  for (const [name, argv, e] of bad) if ((await tool.runCli(argv, e, deps2)) !== 2) wrong.push(name);
  record("F3/F5 refused with exit 2 before Firebase is opened: --all without a limit, a limit of 0 / negative / fractional / malformed / leading zero / exponent / empty / unsafe, duplicate limit, any project but demo-yomico-test, missing or duplicate --project, and GCLOUD_PROJECT / GOOGLE_CLOUD_PROJECT / FIREBASE_CONFIG naming another or an unverifiable project",
    wrong.length === 0 && opened2 === 0, J({ wrong, opened2 }));
  await seedF();
  const codeOk = await tool.runCli([...ok, "--max-profiles", "5"],
    { FIRESTORE_EMULATOR_HOST: "[::1]:8080", GCLOUD_PROJECT: PROJECT_ID, FIREBASE_CONFIG: JSON.stringify({ projectId: PROJECT_ID }) }, deps2);
  const codeLimit = await tool.runCli([...ok, "--max-profiles", "1", "--apply"], local, deps2);
  record("F5 positive control: the exact project (also named by GCLOUD_PROJECT / FIREBASE_CONFIG, [::1] host) runs (dry run, exit 0); a limited apply exits 4",
    codeOk === 0 && codeLimit === 4 && tool.EXPECTED_PROJECT_ID === "demo-yomico-test",
    `codes=${codeOk}/${codeLimit}`);

  // ======================= remaining gaps (G1–G5) =======================

  // G1: a page read fails after the first page — the run aborts, the first
  // page's real cleanups are counted, exit code 1. A thin wrapper serves the
  // REAL first page, then fails the second page read with UNAVAILABLE (14);
  // transactions and audit writes go to the real emulator database.
  await seedF();
  const firstPage = await db.collection("vendors_public").orderBy("__name__").limit(2).select().get();
  let pageReads = 0;
  const pagedQuery: any = {
    limit: () => pagedQuery, startAfter: () => pagedQuery, select: () => pagedQuery,
    get: async () => {
      pageReads++;
      if (pageReads === 1) return firstPage;
      throw Object.assign(new Error("synthetic page read failure"), { code: 14 });
    },
  };
  const wrappedDb: any = {
    collection: (name: string) => name === "vendors_public"
      ? { orderBy: () => pagedQuery, doc: (id: string) => db.collection("vendors_public").doc(id) }
      : db.collection(name),
    runTransaction: (fn: any, o?: any) => db.runTransaction(fn, o),
  };
  const g1 = sum(await tool.runCleanup(wrappedDb, { operator: OPERATOR, apply: true, all: true, maxProfiles: 100, pageSize: 2 }, ops));
  const g1after = await Promise.all(F.map((id) => profile(id)));
  record("G1 a failed page read aborts the run: the first page's 2 profiles are really cleaned and counted, the failure is counted as page-read:14, aborted, exit 1, later profiles untouched",
    g1.cleaned === 2 && g1.scanned === 2 && g1.failed === 1 && g1.aborted === true && J(g1.failureCodes) === J({ "page-read:14": 1 }) &&
      tool.exitCodeFor(g1) === 1 && g1after.slice(0, 2).every((d) => PERSONAL.every((k) => !(k in (d || {})))) &&
      g1after.slice(2).every((d) => PERSONAL.every((k) => k in (d || {}))) && pageReads === 2,
    J({ g1, pageReads }));

  // G2: UNAUTHENTICATED (16) is fatal — the run stops.
  await seedF();
  const seen2: string[] = [];
  const g2 = sum(await runAll({}, {
    beforeProfile: (ref: any) => {
      seen2.push(ref.id);
      if (ref.id === F[2]) throw Object.assign(new Error("unauthenticated"), { code: 16 });
    },
  }));
  const g2after = await Promise.all(F.map((id) => profile(id)));
  record("G2 an UNAUTHENTICATED (16) failure is fatal: 2 cleaned + 1 failed, aborted, no further profile started, the last two still untouched, exit 1",
    g2.aborted === true && g2.cleaned === 2 && g2.failed === 1 && J(g2.failureCodes) === J({ "16": 1 }) && J(seen2) === J(F.slice(0, 3)) &&
      g2after.slice(3).every((d) => PERSONAL.every((k) => k in (d || {}))) && tool.exitCodeFor(g2) === 1,
    J({ g2, seen2 }));

  // G3: a CLI dry run that hits a refusal exits 3 and writes nothing.
  await seedF();
  const s3a = await snapshotAll();
  const out3: string[] = [];
  const code3 = await tool.runCli(["--project", PROJECT_ID, "--operator", OPERATOR, "--profile-id", "missingProfile00000000000000"], local,
    { openDb: async () => ({ db, ops }), out: (l: string) => out3.push(l), err: (l: string) => out3.push(l) });
  const s3b = await snapshotAll();
  record("G3 a CLI dry run whose profile is refused (missing) exits 3, reports refused 1 (profile-not-found), and writes NOTHING anywhere",
    code3 === 3 && changed(s3a, s3b).length === 0 && /"refused":1/.test(out3.join("\n")) && /profile-not-found/.test(out3.join("\n")) &&
      !(await profile("missingProfile00000000000000")),
    J({ code3, out3, changed: changed(s3a, s3b) }));

  // G4: the REAL script as a child process (node + tsx): refused with exit 2
  // before Firebase is initialised (the "— project … (emulator) —" line is
  // printed only after openDb) and nothing in the emulator changes.
  await seedF();
  const s4a = await snapshotAll();
  const { spawnSync } = await import("node:child_process");
  const pathMod = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const REPO = pathMod.resolve(pathMod.dirname(fileURLToPath(import.meta.url)), "../../..");
  const tsxCli = pathMod.join(REPO, "node_modules/tsx/dist/cli.mjs");
  const SCRIPT = "scripts/ops/clean-public-profile-personal-fields.ts";
  const baseEnv: Record<string, string | undefined> = { ...process.env };
  for (const k of ["FIRESTORE_EMULATOR_HOST", "ALLOW_PRODUCTION", "GOOGLE_APPLICATION_CREDENTIALS", "FIREBASE_SERVICE_ACCOUNT_KEY",
    "GCLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT", "FIREBASE_CONFIG"]) delete baseEnv[k];
  const child = (argv: string[], env: Record<string, string>) =>
    spawnSync(process.execPath, [tsxCli, SCRIPT, ...argv], { cwd: REPO, env: { ...baseEnv, ...env }, encoding: "utf8", timeout: 120000 });
  const applyArgs = ["--operator", OPERATOR, "--all", "--max-profiles", "5", "--apply"];
  const pRemote = child(["--project", PROJECT_ID, ...applyArgs], { FIRESTORE_EMULATOR_HOST: "10.255.255.1:8080" });
  const pWrongProject = child(["--project", "demo-other", ...applyArgs], { FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST! });
  const pEnvProject = child(["--project", PROJECT_ID, ...applyArgs],
    { FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST!, GCLOUD_PROJECT: "yogi-mart" });
  const s4b = await snapshotAll();
  const procs = { pRemote, pWrongProject, pEnvProject };
  const allRefused = Object.values(procs).every((p) =>
    p.status === 2 && /REFUSING TO RUN/.test(p.stderr) && !/clean-public-profile-personal-fields — project/.test(p.stderr) && p.stdout.trim() === "");
  const leak4 = Object.values(procs).some((p) => leaks(p.stdout + p.stderr).length > 0);
  record("G4 the REAL script (child process) with a non-local emulator host, a wrong --project, or GCLOUD_PROJECT naming another project exits 2 with REFUSING TO RUN, never reaches Firebase initialisation, prints no data, and changes nothing",
    allRefused && !leak4 && changed(s4a, s4b).length === 0 &&
      /must be a local emulator address/.test(pRemote.stderr) && /must be exactly demo-yomico-test/.test(pWrongProject.stderr) &&
      /different project/.test(pEnvProject.stderr),
    J(Object.fromEntries(Object.entries(procs).map(([k, p]) => [k, { status: p.status, err: (p.stderr || "").slice(0, 160) }]))));
  const pOk = child(["--project", PROJECT_ID, "--operator", OPERATOR, "--all", "--max-profiles", "5"],
    { FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST! });
  record("G4 positive control: the real script with the exact project on the local emulator runs a dry run (exit 0, counts only, nothing written)",
    pOk.status === 0 && /"withPersonalFields":5/.test(pOk.stdout) && /DRY RUN/.test(pOk.stderr) && leaks(pOk.stdout + pOk.stderr).length === 0 &&
      changed(s4b, await snapshotAll()).length === 0,
    `exit=${pOk.status} ${(pOk.stderr || "").slice(0, 200)}`);

  // G5: a transaction RETRY, forced. Attempt 1 reads the profile (email only),
  // starts an unrelated concurrent write that also adds businessPhone, then
  // fails with ABORTED (10) — a retryable error, so the Admin SDK rolls the
  // transaction back and runs it again. Attempt 2 waits for that write to land
  // BEFORE reading, so it must see the newer document.
  await seedF();
  const R = F[3];
  await db.collection("vendors_public").doc(R).set({ uid: R, ...PUBLIC, email: PII.email });
  const attempts: number[] = [];
  let w5: Promise<unknown> | null = null;
  const g5 = sum(await tool.runCleanup(db, { operator: OPERATOR, apply: true, profileId: R }, ops, {
    beforeRead: async (_ref: any, attempt: number) => { attempts.push(attempt); if (attempt === 2) await w5; },
    afterRead: (ref: any, attempt: number) => {
      if (attempt === 1) {
        w5 = db.collection("vendors_public").doc(ref.id).update({ storeBanner: "https://x/concurrent-retry.png", businessPhone: PII.businessPhone });
        throw Object.assign(new Error("synthetic contention"), { code: 10 });
      }
    },
  }));
  await w5;
  const r5 = await profile(R);
  const audit5 = (await db.collection("audit_logs").where("targetId", "==", R).get()).docs.map((d) => d.data());
  record("G5 a forced retry (attempt 1 ABORTED) re-reads the LATEST document: attempt 2 also removes the businessPhone added meanwhile, keeps the concurrent banner, and records one audit entry for the committed attempt",
    J(attempts) === J([1, 2]) && g5.cleaned === 1 && g5.failed === 0 && !!r5 && PERSONAL.every((k) => !(k in r5)) &&
      r5.storeBanner === "https://x/concurrent-retry.png" && r5.businessName === PUBLIC.businessName &&
      audit5.length === 1 && J([...audit5[0].details.fieldsRemoved].sort()) === J(["businessPhone", "email"]),
    J({ attempts, g5, r5, audit5: audit5.map((a) => a.details) }));
} catch (e) {
  record("HARNESS ERROR", false, (e as Error).stack || String(e));
} finally {
  await clearAll();
}

console.log(`\n${pass}/${pass + fail} passed`);
process.exit(fail ? 1 : 0);
