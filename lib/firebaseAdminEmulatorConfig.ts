

type EmulatorEnvironment = Record<string, string | undefined>;


const EMULATOR_HOST_VARS = [
  "FIRESTORE_EMULATOR_HOST",
  "FIREBASE_AUTH_EMULATOR_HOST",
  "FIREBASE_STORAGE_EMULATOR_HOST",
] as const;

type DeploymentEnvironment = "preview" | "production" | "development";

const VALID_DEPLOYMENTS: readonly DeploymentEnvironment[] = [
  "preview",
  "production",
  "development",
];

function getDeploymentEnvironment(
  env: EmulatorEnvironment
): DeploymentEnvironment | null {
  const systemEnv = env.VERCEL_ENV?.trim().toLowerCase() || "";
  const explicitEnv =
    env.NEXT_PUBLIC_VERCEL_ENV?.trim().toLowerCase() || "";

  if (
    (systemEnv && !VALID_DEPLOYMENTS.includes(systemEnv as DeploymentEnvironment)) ||
    (explicitEnv && !VALID_DEPLOYMENTS.includes(explicitEnv as DeploymentEnvironment))
  ) {
    throw new Error(
      "YOMICO SECURITY: Invalid Vercel deployment environment. Refusing Firebase access."
    );
  }

  if (systemEnv && explicitEnv && systemEnv !== explicitEnv) {
    throw new Error(
      "YOMICO SECURITY: Vercel deployment environment mismatch. Refusing Firebase access."
    );
  }

  const deployment = systemEnv || explicitEnv;

  if (env.VERCEL === "1" && !deployment) {
    throw new Error(
      "YOMICO SECURITY: Vercel deployment identity is missing. Refusing Firebase access."
    );
  }

  return (deployment || null) as DeploymentEnvironment | null;
}

export function assertEmulatorsNotOnVercel(
  env: EmulatorEnvironment = process.env
): void {
  const deployment = getDeploymentEnvironment(env);

  const hasEmulatorConfiguration =
    env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === "true" ||
    EMULATOR_HOST_VARS.some((name) => Boolean(env[name]));

  if (
    (deployment === "preview" || deployment === "production") &&
    hasEmulatorConfiguration
  ) {
    throw new Error(
      `YOMICO SECURITY: Firebase Emulator configuration is not permitted in Vercel ${deployment}.`
    );
  }
}

export function authEmulatorHost(
  env: EmulatorEnvironment = process.env
): string | null {
  assertEmulatorsNotOnVercel(env);

  const host = env.FIREBASE_AUTH_EMULATOR_HOST?.trim() || null;

  if (!host) {
    return null;
  }

  const isExplicitEmulatorMode =
    env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === "true";

  // Only the local admin-access test harness uses a fake,
  // intercepted Auth host without running the Auth Emulator.
  const isFakeAuthTestHost =
    env.YOMICO_TEST_FAKE_AUTH_HOST === "true";

  if (!isExplicitEmulatorMode && !isFakeAuthTestHost) {
    throw new Error(
      "FIREBASE_AUTH_EMULATOR_HOST is configured, but Firebase Emulator mode is not enabled. Refusing to use the Auth emulator."
    );
  }

  return host;
}

export function assertEmulatorConfiguration(
  env: EmulatorEnvironment = process.env
): void {
  assertEmulatorsNotOnVercel(env);

  if (env.NEXT_PUBLIC_USE_FIREBASE_EMULATORS !== "true") {
    return;
  }

  const missingHosts = EMULATOR_HOST_VARS.filter(
    (name) => !env[name]?.trim()
  );

  if (missingHosts.length > 0) {
    throw new Error(
      "Firebase Emulator configuration is incomplete. Missing: " +
        missingHosts.join(", ") +
        ". Refusing to let the Admin SDK connect to real Firebase services."
    );
  }

  const projectId =
    env.NEXT_PUBLIC_FIREBASE_PROJECT_ID?.trim() ||
    env.GCLOUD_PROJECT?.trim() ||
    "";

  if (!projectId.startsWith("demo-")) {
    throw new Error(
      "Firebase Emulator mode requires a demo-* project ID. Refusing to use a real Firebase project."
    );
  }
}
