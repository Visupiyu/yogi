/**
 * Stage 5A (D5) — refuse to run anywhere but a LOCAL emulator.
 *
 * A test that only checks that FIRESTORE_EMULATOR_HOST is *set* would happily
 * talk to any host:port it names. These suites write and delete data, so the
 * host must be a loopback address with a port — "localhost", "127.0.0.1" or
 * "[::1]" — and the project id a "demo-*" one (Firebase demo projects can
 * never reach a real backend). Anything else exits before Firebase loads.
 */

const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$/;

/** Whether `value` names a loopback emulator host:port (pure; tested by the helper suite). */
export function isLoopbackEmulatorHost(value: unknown): boolean {
  if (typeof value !== "string" || !LOOPBACK_HOST.test(value)) return false;
  const port = Number(value.slice(value.lastIndexOf(":") + 1));
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** Exit (code 1) unless every named emulator variable is a loopback host and the project is a demo one. */
export function requireLoopbackEmulators(vars: readonly string[] = ["FIRESTORE_EMULATOR_HOST"]): void {
  for (const name of vars) {
    if (!isLoopbackEmulatorHost(process.env[name])) {
      console.error(`REFUSING TO RUN: ${name} must be a loopback emulator host (localhost / 127.0.0.1 / [::1] with a port). Run under \`firebase emulators:exec\` with a demo-* project.`);
      process.exit(1);
    }
  }
  const project = process.env.GCLOUD_PROJECT || process.env.FIREBASE_PROJECT_ID || "";
  if (project && !project.startsWith("demo-")) {
    console.error("REFUSING TO RUN: the project id must be a demo-* project.");
    process.exit(1);
  }
}
