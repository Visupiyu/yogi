/*
 * YOMICO — remove seller PERSONAL fields from existing public profiles
 * (operator tool, H1 privacy cleanup).
 * ---------------------------------------------------------------------------
 * vendors_public/{uid} is world-readable. Since H1, new profiles hold only
 * public storefront fields (lib/sellerPublicProfile.ts, firestore.rules
 * publicVendorProfileFields). Profiles written BEFORE H1 may still carry the
 * owner's personal contact details:
 *
 *   fullName, email, businessPhone   (LEGACY_PERSONAL_PROFILE_FIELDS)
 *
 * This tool deletes exactly those three FIELDS — nothing else:
 *   - it never deletes a profile document, never creates one, and never
 *     writes or changes any other field (status, name, logo, rating, … all
 *     stay as stored);
 *   - it never touches the private `vendors` record (where these details
 *     legitimately remain) or any other collection, except one audit_logs
 *     entry per cleaned profile (field NAMES only, never values);
 *   - each profile is re-read and cleaned in its OWN transaction, and the
 *     write is a field-level update, so a concurrent edit is never
 *     overwritten; a profile with none of the fields is "already clean" and
 *     not written (idempotent, re-runnable).
 *
 * Scope is explicit: ONE profile (--profile-id <id>) or every profile (--all,
 * read in pages ordered by document id). --all REQUIRES --max-profiles <n>:
 * there is no default, so an operator always states how many profiles one
 * run may process. The limit is checked BEFORE each profile's transaction;
 * when it stops a run the summary says so (stoppedAtLimit) and the exit code
 * is 4. Re-running continues safely (cleaned profiles are skipped).
 *
 * Failures are per profile (F1): a failed profile is counted under a safe
 * error code and the run continues — except a permission / authentication
 * failure, or a failed page read, which stops the run (nothing later could
 * succeed). Partial counts are always printed. A profile that is refused
 * (e.g. it vanished after the page read) is counted under a safe reason.
 *
 * Exit codes: 0 done (every profile clean or cleaned) · 1 any failure ·
 * 2 guard refusal (nothing run) · 3 any refusal (no failure) · 4 stopped at
 * --max-profiles (no failure / refusal).
 *
 * Dry-run by default: read-only transactions (the server refuses writes) that
 * only COUNT what would change. Writes only with --apply.
 *
 * PRODUCTION IS DISABLED in this build. The CLI runs only against a LOCAL
 * emulator (127.0.0.1 / localhost / [::1] with a numeric port) and only for
 * the ONE project the repository's tests use, EXPECTED_PROJECT_ID
 * (scripts/test/suites.mjs default). GCLOUD_PROJECT, GOOGLE_CLOUD_PROJECT and
 * FIREBASE_CONFIG may not name any other project. ALLOW_PRODUCTION and
 * GOOGLE_APPLICATION_CREDENTIALS are refused. Enabling production is a
 * separate, reviewed change. Output is counts only: never a profile id, a
 * field value or any personal data.
 *
 *   FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npx tsx scripts/ops/clean-public-profile-personal-fields.ts \
 *     --project demo-yomico-test --operator <operator-id> \
 *     (--profile-id <id> | --all --max-profiles <n>) [--apply]
 *
 * Tested by scripts/test/ops-public-profile-cleanup/run.mts (emulator).
 */
import type { DocumentReference, Firestore, QueryDocumentSnapshot, Transaction } from "firebase-admin/firestore";
import { LEGACY_PERSONAL_PROFILE_FIELDS } from "../../lib/sellerPublicProfile";
import {
  isLocalEmulatorHost,
  isValidOperator,
  isValidProfileId,
  safeErrorCode,
} from "./suppress-orphan-public-profile";

export const AUDIT_ACTION = "vendor_public_profile_personal_fields_removed";
export const OPERATION = "clean-public-profile-personal-fields";
/** Exactly the fields this tool may remove — and nothing else. */
export const FIELDS_TO_REMOVE: readonly string[] = LEGACY_PERSONAL_PROFILE_FIELDS;
/** Documents read per page in --all mode. */
export const PAGE_SIZE = 200;
/** The ONLY project this emulator-only build will run against. */
export const EXPECTED_PROJECT_ID = "demo-yomico-test";

/** Production stays off until a separate, reviewed change enables it. */
export const PRODUCTION_ENABLED = false;

/** Firestore error codes after which nothing later in the run can succeed. */
const FATAL_CODES = new Set(["7", "16", "permission-denied", "unauthenticated", "PERMISSION_DENIED", "UNAUTHENTICATED"]);
export function isFatalErrorCode(code: string): boolean {
  return FATAL_CODES.has(code);
}

export type ProfileOutcome =
  | { kind: "would-clean"; fields: string[] }
  | { kind: "cleaned"; fields: string[] }
  | { kind: "already-clean" }
  | { kind: "refused"; reason: string };

export type FieldOps = {
  /** FieldValue.delete() */
  deleteField: () => unknown;
  /** FieldValue.serverTimestamp() */
  serverTimestamp: () => unknown;
};

/**
 * TEST SEAMS ONLY (never reachable from the CLI): called around each
 * profile so the emulator test can change, delete or fail a profile at an
 * exact point. Production code passes none.
 */
export type CleanupHooks = {
  /** After the page read, before the profile's transaction starts. */
  beforeProfile?(ref: DocumentReference): Promise<void> | void;
  /** Inside the transaction (each attempt), before the profile is read. */
  beforeRead?(ref: DocumentReference, attempt: number): Promise<void> | void;
  /** Inside the transaction, after the profile was read. */
  afterRead?(ref: DocumentReference, attempt: number): Promise<void> | void;
};

/** Which of the personal fields a stored profile holds (present, any value). */
export function personalFieldsIn(data: Record<string, unknown>): string[] {
  return FIELDS_TO_REMOVE.filter((f) => Object.prototype.hasOwnProperty.call(data, f));
}

/** Decide and (with apply) clean ONE profile, inside one transaction. */
export async function cleanOneProfile(
  db: Firestore,
  ref: DocumentReference,
  opts: { operator: string; apply: boolean },
  ops: FieldOps,
  hooks: CleanupHooks = {}
): Promise<ProfileOutcome> {
  let attempt = 0;
  const body = async (tx: Transaction): Promise<ProfileOutcome> => {
    attempt++;
    if (hooks.beforeRead) await hooks.beforeRead(ref, attempt);
    const snap = await tx.get(ref);
    if (hooks.afterRead) await hooks.afterRead(ref, attempt);
    if (!snap.exists) return { kind: "refused", reason: "profile-not-found" };
    const fields = personalFieldsIn((snap.data() || {}) as Record<string, unknown>);
    if (fields.length === 0) return { kind: "already-clean" };
    if (!opts.apply) return { kind: "would-clean", fields };

    const at = ops.serverTimestamp();
    const removal: Record<string, unknown> = {};
    for (const f of fields) removal[f] = ops.deleteField();
    tx.update(ref, removal); // update(): never creates, never touches other fields
    tx.set(db.collection("audit_logs").doc(), {
      actorUid: opts.operator,
      actorEmail: "",
      action: AUDIT_ACTION,
      targetId: ref.id,
      details: { operation: OPERATION, collection: "vendors_public", fieldsRemoved: fields },
      createdAt: at,
    });
    return { kind: "cleaned", fields };
  };
  return opts.apply ? db.runTransaction(body) : db.runTransaction(body, { readOnly: true });
}

export type CleanupSummary = {
  mode: "dry-run" | "apply";
  scope: "one" | "all";
  /** Profiles whose transaction was started (attempted). */
  scanned: number;
  withPersonalFields: number;
  cleaned: number;
  alreadyClean: number;
  refused: number;
  failed: number;
  /** Safe refusal reasons -> count. */
  refusalReasons: Record<string, number>;
  /** Safe Firestore error codes -> count. Never a message (messages can carry paths). */
  failureCodes: Record<string, number>;
  /** How many profiles held each field (counts only). */
  fieldCounts: Record<string, number>;
  maxProfiles: number | null;
  /** True when --max-profiles stopped the run and at least one more profile remained. */
  stoppedAtLimit: boolean;
  /** True when a fatal error (permission / auth / page read) stopped the run early. */
  aborted: boolean;
};

const bump = (m: Record<string, number>, k: string) => { m[k] = (m[k] || 0) + 1; };

/** Run the cleanup for one profile or every profile. Returns counts only. */
export async function runCleanup(
  db: Firestore,
  opts: {
    operator: string;
    apply: boolean;
    profileId?: string;
    all?: boolean;
    maxProfiles?: number;
    pageSize?: number;
  },
  ops: FieldOps,
  hooks: CleanupHooks = {}
): Promise<CleanupSummary | { refusal: string }> {
  const pageSize = opts.pageSize ?? PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 500) return { refusal: "invalid-page-size" };
  if (!isValidOperator(opts.operator)) return { refusal: "invalid-operator" };
  const one = opts.profileId !== undefined;
  if (one === !!opts.all) return { refusal: "exactly-one-of-profile-id-or-all" };
  if (one && !isValidProfileId(opts.profileId)) return { refusal: "invalid-profile-id" };
  if (opts.maxProfiles !== undefined && !isValidMaxProfiles(opts.maxProfiles)) return { refusal: "invalid-max-profiles" };
  if (!one && opts.maxProfiles === undefined) return { refusal: "max-profiles-required-with-all" };
  const max = one ? 1 : (opts.maxProfiles as number);

  const summary: CleanupSummary = {
    mode: opts.apply ? "apply" : "dry-run",
    scope: one ? "one" : "all",
    scanned: 0, withPersonalFields: 0, cleaned: 0, alreadyClean: 0, refused: 0, failed: 0,
    refusalReasons: {}, failureCodes: {},
    fieldCounts: Object.fromEntries(FIELDS_TO_REMOVE.map((f) => [f, 0])),
    maxProfiles: one ? null : max,
    stoppedAtLimit: false,
    aborted: false,
  };

  /** One profile: never throws; returns false when the run must stop (fatal). */
  const processOne = async (ref: DocumentReference): Promise<boolean> => {
    summary.scanned++;
    try {
      if (hooks.beforeProfile) await hooks.beforeProfile(ref);
      const o = await cleanOneProfile(db, ref, opts, ops, hooks);
      if (o.kind === "already-clean") summary.alreadyClean++;
      else if (o.kind === "refused") { summary.refused++; bump(summary.refusalReasons, o.reason); }
      else {
        summary.withPersonalFields++;
        if (o.kind === "cleaned") summary.cleaned++;
        for (const f of o.fields) summary.fieldCounts[f]++;
      }
      return true;
    } catch (error) {
      const code = safeErrorCode(error);
      summary.failed++;
      bump(summary.failureCodes, code);
      if (isFatalErrorCode(code)) { summary.aborted = true; return false; }
      return true;
    }
  };

  const col = db.collection("vendors_public");
  if (one) {
    await processOne(col.doc(opts.profileId as string));
    return summary;
  }

  // --all: page by document id (deterministic order). The limit is checked
  // BEFORE each profile's transaction starts.
  let last: QueryDocumentSnapshot | undefined;
  for (;;) {
    let q = col.orderBy("__name__").limit(pageSize);
    if (last !== undefined) q = q.startAfter(last);
    let page;
    try {
      page = await q.select().get(); // ids only — no field data leaves here
    } catch (error) {
      summary.failed++;
      bump(summary.failureCodes, `page-read:${safeErrorCode(error)}`);
      summary.aborted = true;
      return summary;
    }
    if (page.empty) break;
    for (const d of page.docs) {
      if (summary.scanned >= max) { summary.stoppedAtLimit = true; return summary; }
      if (!(await processOne(d.ref))) return summary;
    }
    last = page.docs[page.docs.length - 1];
    if (page.size < pageSize) break;
  }
  return summary;
}

/** A positive safe integer (1 … Number.MAX_SAFE_INTEGER). */
export function isValidMaxProfiles(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 1;
}

/** Exit code for a finished run (see the header). */
export function exitCodeFor(s: CleanupSummary): number {
  if (s.failed > 0 || s.aborted) return 1;
  if (s.refused > 0) return 3;
  if (s.stoppedAtLimit) return 4;
  return 0;
}

export type CliConfig = {
  projectId: string;
  operator: string;
  apply: boolean;
  profileId?: string;
  all: boolean;
  maxProfiles?: number;
};

/** The project an environment variable names, or null when it names none. */
function projectFromEnv(env: Record<string, string | undefined>): { ok: true; ids: string[] } | { ok: false } {
  const ids: string[] = [];
  for (const k of ["GCLOUD_PROJECT", "GOOGLE_CLOUD_PROJECT"]) {
    const v = env[k];
    if (v !== undefined && v !== "") ids.push(v);
  }
  const cfg = env.FIREBASE_CONFIG;
  if (cfg !== undefined && cfg !== "") {
    try {
      const parsed = JSON.parse(cfg) as { projectId?: unknown };
      if (typeof parsed?.projectId !== "string") return { ok: false };
      ids.push(parsed.projectId);
    } catch {
      return { ok: false }; // a file path or anything unparseable: cannot be verified
    }
  }
  return { ok: true, ids };
}

/** Pure: argv + env -> config or refusal. No Firebase is touched here. */
export function parseCli(argv: string[], env: Record<string, string | undefined>): CliConfig | { refuse: string } {
  const flags = ["--apply", "--all"];
  const valued = ["--project", "--profile-id", "--operator", "--max-profiles"];
  const seen: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!flags.includes(a) && !valued.includes(a)) return { refuse: `unknown argument ${a}. Allowed: ${[...valued, ...flags].join(" ")}.` };
    if (a in seen) return { refuse: `${a} was given more than once.` };
    if (flags.includes(a)) { seen[a] = "1"; continue; }
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) return { refuse: `${a} needs a value.` };
    seen[a] = v;
    i++;
  }
  const projectId = seen["--project"];
  const profileId = seen["--profile-id"];
  const operator = seen["--operator"];
  const all = seen["--all"] === "1";
  const maxText = seen["--max-profiles"];
  if (!projectId) return { refuse: "--project is required." };
  if (projectId !== EXPECTED_PROJECT_ID) {
    return { refuse: `--project must be exactly ${EXPECTED_PROJECT_ID} in this emulator-only build.` };
  }
  if ((profileId !== undefined) === all) return { refuse: "give exactly one of --profile-id <id> or --all." };
  if (profileId !== undefined && !isValidProfileId(profileId)) return { refuse: "--profile-id is not a valid single document id." };
  let maxProfiles: number | undefined;
  if (maxText !== undefined) {
    if (!/^[1-9][0-9]{0,15}$/.test(maxText) || !isValidMaxProfiles(Number(maxText))) {
      return { refuse: "--max-profiles must be a positive whole number." };
    }
    maxProfiles = Number(maxText);
  }
  if (all && maxProfiles === undefined) return { refuse: "--all requires --max-profiles <n> (no default)." };
  if (!isValidOperator(operator)) return { refuse: "--operator is required (3–128 chars of A–Z a–z 0–9 . _ @ : -)." };

  if (env.ALLOW_PRODUCTION !== undefined && env.ALLOW_PRODUCTION !== "") {
    return { refuse: "ALLOW_PRODUCTION is set: production execution is disabled in this build." };
  }
  if (!env.FIRESTORE_EMULATOR_HOST) return { refuse: "not the local emulator: production execution is disabled in this build." };
  if (!isLocalEmulatorHost(env.FIRESTORE_EMULATOR_HOST)) {
    return { refuse: "FIRESTORE_EMULATOR_HOST must be a local emulator address: 127.0.0.1, localhost or [::1] with a numeric port." };
  }
  if (!PRODUCTION_ENABLED && env.GOOGLE_APPLICATION_CREDENTIALS) {
    return { refuse: "GOOGLE_APPLICATION_CREDENTIALS is set: refusing — this build never uses a real credential." };
  }
  const envProject = projectFromEnv(env);
  if (!envProject.ok) return { refuse: "FIREBASE_CONFIG is set but names no verifiable projectId: refusing." };
  if (envProject.ids.some((id) => id !== EXPECTED_PROJECT_ID)) {
    return { refuse: "the environment names a different project (GCLOUD_PROJECT / GOOGLE_CLOUD_PROJECT / FIREBASE_CONFIG): refusing." };
  }
  return { projectId, operator, apply: seen["--apply"] === "1", profileId, all, maxProfiles };
}

export type CliDeps = {
  openDb(projectId: string): Promise<{ db: Firestore; ops: FieldOps }>;
  out(line: string): void;
  err(line: string): void;
};

/** Exit codes: see the header. */
export async function runCli(argv: string[], env: Record<string, string | undefined>, deps: CliDeps): Promise<number> {
  const cfg = parseCli(argv, env);
  if ("refuse" in cfg) {
    deps.err(`REFUSING TO RUN: ${cfg.refuse}`);
    return 2;
  }
  try {
    const { db, ops } = await deps.openDb(cfg.projectId);
    deps.err(`${OPERATION} — project ${cfg.projectId} (emulator) — ${cfg.apply ? "APPLY" : "DRY RUN (read-only transactions)"}`);
    const result = await runCleanup(db, cfg, ops);
    if ("refusal" in result) {
      deps.out(JSON.stringify({ outcome: "refused", reason: result.refusal }));
      return 3;
    }
    // Partial counts are printed whatever happened.
    deps.out(JSON.stringify(result));
    const code = exitCodeFor(result);
    if (code !== 0) {
      deps.err(
        code === 1 ? `${OPERATION}: ${result.failed} profile(s) FAILED${result.aborted ? " — run stopped early" : ""}; counts above are partial.`
        : code === 3 ? `${OPERATION}: ${result.refused} profile(s) refused; see refusalReasons.`
        : `${OPERATION}: stopped at --max-profiles ${result.maxProfiles}; more profiles remain — re-run to continue.`
      );
    }
    return code;
  } catch (error) {
    deps.err(`${OPERATION} failed (code=${safeErrorCode(error)}). Details are withheld because they can contain document paths.`);
    return 1;
  }
}

export const defaultCliDeps: CliDeps = {
  openDb: async (projectId) => {
    const { initializeApp } = await import("firebase-admin/app");
    const { getFirestore, FieldValue } = await import("firebase-admin/firestore");
    const app = initializeApp({ projectId }, OPERATION);
    return {
      db: getFirestore(app),
      ops: { deleteField: () => FieldValue.delete(), serverTimestamp: () => FieldValue.serverTimestamp() },
    };
  },
  out: (line) => console.log(line),
  err: (line) => console.error(line),
};

if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/ops/clean-public-profile-personal-fields.ts")) {
  runCli(process.argv.slice(2), process.env, defaultCliDeps).then(
    (code) => process.exit(code),
    () => {
      console.error(`${OPERATION} failed (code=unknown).`);
      process.exit(1);
    }
  );
}
