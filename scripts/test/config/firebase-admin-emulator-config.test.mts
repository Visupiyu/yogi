import {
  authEmulatorHost,
  assertEmulatorConfiguration,
  assertEmulatorsNotOnVercel,
} from "../../../lib/firebaseAdminEmulatorConfig";

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail = "") {
  if (condition) {
    passed++;
    console.log(`PASS ${name}`);
  } else {
    failed++;
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function throwsWith(
  fn: () => unknown,
  expectedText: string
): boolean {
  try {
    fn();
    return false;
  } catch (error) {
    return (
      error instanceof Error &&
      error.message.includes(expectedText)
    );
  }
}

// 1. No Auth emulator host means normal Google Auth endpoint.
check(
  "No Auth emulator host returns null",
  authEmulatorHost({}) === null
);

// 2. Auth emulator host without explicit flag must fail.
check(
  "Auth emulator host without flag is rejected",
  throwsWith(
    () =>
      authEmulatorHost({
        FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
      }),
    "Firebase Emulator mode is not enabled"
  )
);

// 3. Explicit emulator mode permits Auth emulator.
check(
  "Explicit emulator mode permits Auth emulator",
  authEmulatorHost({
    NEXT_PUBLIC_USE_FIREBASE_EMULATORS: "true",
    FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
  }) === "127.0.0.1:9099"
);

// 4. Firestore-only test harness remains supported by shared helper.
try {
  assertEmulatorConfiguration({
    FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080",
    GCLOUD_PROJECT: "demo-yomico-test",
  });

  check("Firestore-only test harness remains supported", true);
} catch (error) {
  check(
    "Firestore-only test harness remains supported",
    false,
    error instanceof Error ? error.message : String(error)
  );
}

// 5. Auth emulator host is still rejected on Vercel Preview.
check(
  "Preview rejects Auth emulator host",
  throwsWith(
    () =>
      authEmulatorHost({
        VERCEL: "1",
        VERCEL_ENV: "preview",
        FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
      }),
    "not permitted in Vercel preview"
  )
);

// 6. Auth emulator host is still rejected on Vercel Production.
check(
  "Production rejects Auth emulator host",
  throwsWith(
    () =>
      authEmulatorHost({
        VERCEL: "1",
        VERCEL_ENV: "production",
        FIREBASE_AUTH_EMULATOR_HOST: "127.0.0.1:9099",
      }),
    "not permitted in Vercel production"
  )
);

console.log(`\nResults: ${passed} passed, ${failed} failed`);

if (failed > 0) {
  process.exitCode = 1;
}
