// ==========================================
// YOMICO Marketplace
// lib/customerAppVersion.ts
// ==========================================
//
// Minimum supported Customer App version (server-controlled compatibility
// gate). The Customer App sends its installed version in the
// X-Yomico-App-Version header (services/apiConfig.ts in the app repo).
//
// Configuration (server environment only — no Firestore read):
//   CUSTOMER_APP_MIN_VERSION   e.g. "1.1.0". Unset or empty = gate OFF.
//   CUSTOMER_APP_UPDATE_URL    optional store page; only an https URL on
//                              play.google.com or apps.apple.com is returned.
//
// This is a COMPATIBILITY gate, never an authorization check: a client can
// send any version it likes. It exists so app builds that predate the privacy
// changes are told to update (instead of failing obscurely) once the
// restrictive Firestore rules are deployed. Identity and permissions are
// still decided only by the verified ID token and server-side checks.
//
// Two kinds of endpoint:
//   - "mobile-only" (app/api/mobile/*): only the Customer App calls them, so a
//     MISSING header means an app build older than this gate -> update required.
//   - "shared" (web + app, e.g. app/api/products/[id]/questions): only a request
//     that CARRIES the header is checked; web browsers and server-to-server
//     callers never send it and are never blocked.
//
// Status 400 (not 426) on purpose: installed builds that predate this gate
// show the server's `error` text only for 400 responses on checkout, so 400
// is what lets an old app display "please update" at all. New builds key on
// `code: "APP_UPDATE_REQUIRED"`.

export const APP_VERSION_HEADER = "x-yomico-app-version";
export const APP_UPDATE_REQUIRED = "APP_UPDATE_REQUIRED";

const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;
const STORE_URL = /^https:\/\/(play\.google\.com|apps\.apple\.com)\/[^\s]*$/;

export function parseAppVersion(value: unknown): [number, number, number] | null {
  if (typeof value !== "string") return null;
  const m = VERSION.exec(value.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareAppVersions(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}

type Env = Record<string, string | undefined>;

/** The configured minimum, or null when the gate is off (unset/empty). Throws on a malformed setting. */
export function configuredMinimum(env: Env = process.env): [number, number, number] | null {
  const raw = (env.CUSTOMER_APP_MIN_VERSION || "").trim();
  if (!raw) return null;
  const v = parseAppVersion(raw);
  if (!v) throw new Error("CUSTOMER_APP_MIN_VERSION is malformed");
  return v;
}

export function configuredUpdateUrl(env: Env = process.env): string | null {
  const raw = (env.CUSTOMER_APP_UPDATE_URL || "").trim();
  return STORE_URL.test(raw) ? raw : null;
}

export type VersionDecision =
  | { ok: true }
  | { ok: false; reason: "missing" | "malformed" | "too-old"; minVersion: string; updateUrl: string | null };

/** Pure decision (testable). `mobileOnly`: a missing header is an outdated app. */
export function decideAppVersion(headerValue: string | null, mobileOnly: boolean, env: Env = process.env): VersionDecision {
  let min: [number, number, number] | null;
  try {
    min = configuredMinimum(env);
  } catch {
    // A broken setting must never lock every customer out: fail open, loudly.
    console.error("customer app version gate: CUSTOMER_APP_MIN_VERSION is malformed; gate disabled");
    return { ok: true };
  }
  if (!min) return { ok: true };
  const deny = (reason: "missing" | "malformed" | "too-old"): VersionDecision =>
    ({ ok: false, reason, minVersion: min!.join("."), updateUrl: configuredUpdateUrl(env) });
  if (headerValue === null || headerValue.trim() === "") return mobileOnly ? deny("missing") : { ok: true };
  const v = parseAppVersion(headerValue);
  if (!v) return deny("malformed");
  return compareAppVersions(v, min) < 0 ? deny("too-old") : { ok: true };
}

/** null = allowed; otherwise the response to return before doing anything else. */
export function appVersionGate(request: Request, opts: { mobileOnly: boolean }): Response | null {
  const d = decideAppVersion(request.headers.get(APP_VERSION_HEADER), opts.mobileOnly);
  if (d.ok) return null;
  return Response.json(
    {
      error: "Please update the YOMICO app to the latest version to continue.",
      code: APP_UPDATE_REQUIRED,
      minVersion: d.minVersion,
      ...(d.updateUrl ? { updateUrl: d.updateUrl } : {}),
    },
    { status: 400 }
  );
}
