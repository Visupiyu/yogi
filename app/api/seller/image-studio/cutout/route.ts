import { handleCutout, handleStatus } from "@/lib/imageStudio/server";

// ---------------------------------------------------------------------------
// Product Image Studio, Stage 1A (TEST ONLY, switched off).
//   GET   /api/seller/image-studio/cutout   may this seller use it, and what's left
//   POST  /api/seller/image-studio/cutout   a working JPEG in, its mask (PNG) out
//
// On any deployed site both answer 503 before reading anything: they only run
// in a local emulator test, and the only cutout provider is fake. All of the
// checks are in lib/imageStudio/server.ts. Nothing is passed to the handlers
// here, so a request can't choose the provider, the time or the limits.
// ---------------------------------------------------------------------------

export const maxDuration = 60;

export async function GET(request: Request) {
  return handleStatus(request);
}

export async function POST(request: Request) {
  return handleCutout(request);
}
