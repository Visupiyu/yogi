// SERVER-ONLY. Product Image Studio, Stage 1A: the cutout provider.
//
// There is exactly ONE provider and it is FAKE. It makes a soft-edged oval
// from the photo's width and height, and never looks at the photo. It has no
// network code, address, key or setting for a real service, and nothing can
// select another provider. Adding a real one is a separate, approved change.
//
// It also refuses to run outside a local emulator test (isLocalTestEnvironment
// below), so it can't run on a deployed site, whatever Firestore says.

import sharp from "sharp";

/** A photo made clean by the server (lib/imageStudio/server.ts). */
export type CutoutInput = {
  jpeg: Uint8Array;
  width: number;
  height: number;
  /** SHA-256 of `jpeg`. */
  digest: string;
};

/**
 * A mask, and which photo it belongs to. The server refuses any answer that
 * isn't for exactly this photo: whole, uncropped and unrotated.
 */
export type CutoutResult = {
  maskPng: Uint8Array;
  sourceDigest: string;
  /** The photo the mask was made for. */
  frame: { width: number; height: number };
  /** Where the mask goes on that photo. */
  placement: { left: number; top: number; width: number; height: number };
  /** 1 = not rotated or flipped. */
  orientation: number;
};

export type CutoutProvider = {
  cutout(input: CutoutInput, signal: AbortSignal): Promise<CutoutResult>;
};

/**
 * Thrown ONLY when processing certainly did not start. It is the one failure
 * that gives a cutout back; anything else might have been processed.
 */
export class CutoutNotStartedError extends Error {
  constructor() {
    super("NOT_STARTED");
    this.name = "CutoutNotStartedError";
  }
}

type Env = Readonly<Record<string, string | undefined>>;

const isLoopback = (host: string | undefined) => /^(127\.0\.0\.1|localhost):\d{1,5}$/.test(host ?? "");

/**
 * True only for a deliberate local test: the fake provider is asked for by
 * name, Firestore AND Auth are emulators on this computer, the Firebase
 * project is a demo-* one (these have no real project), and this isn't Vercel.
 * Anything missing or different means the studio is off.
 *
 * Read from the server's environment when called. A request can't change it.
 */
export function isLocalTestEnvironment(env: Env = process.env): boolean {
  const projects = [env.NEXT_PUBLIC_FIREBASE_PROJECT_ID, env.GCLOUD_PROJECT].filter(Boolean) as string[];
  return (
    env.IMAGE_STUDIO_TEST_PROVIDER === "fake" &&
    isLoopback(env.FIRESTORE_EMULATOR_HOST) &&
    isLoopback(env.FIREBASE_AUTH_EMULATOR_HOST) &&
    projects.length > 0 &&
    projects.every((id) => id.startsWith("demo-")) &&
    !env.VERCEL &&
    !env.VERCEL_ENV &&
    !env.NEXT_PUBLIC_VERCEL_ENV
  );
}

/** The fake outline: always the same for the same width and height. */
export function fakeMaskPixels(width: number, height: number): Uint8Array {
  const mask = new Uint8Array(width * height);
  const radiusX = width * 0.35;
  const radiusY = height * 0.35;
  const softness = Math.min(radiusX, radiusY);
  for (let y = 0, i = 0; y < height; y++) {
    const dy = (y + 0.5 - height / 2) / radiusY;
    for (let x = 0; x < width; x++, i++) {
      const dx = (x + 0.5 - width / 2) / radiusX;
      // About two pixels from background (0) to product (255).
      const inside = (1 - Math.sqrt(dx * dx + dy * dy)) * softness;
      mask[i] = Math.round(Math.min(1, Math.max(0, inside / 2 + 0.5)) * 255);
    }
  }
  return mask;
}

export const fakeCutoutProvider: CutoutProvider = {
  async cutout({ width, height, digest }, signal) {
    if (!isLocalTestEnvironment() || signal.aborted) throw new CutoutNotStartedError();
    const maskPng = await sharp(fakeMaskPixels(width, height), { raw: { width, height, channels: 1 } })
      .toColourspace("b-w")
      .png()
      .toBuffer();
    return {
      maskPng,
      sourceDigest: digest,
      frame: { width, height },
      placement: { left: 0, top: 0, width, height },
      orientation: 1,
    };
  },
};
