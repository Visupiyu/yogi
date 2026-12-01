"use client";

// Product Image Studio, Stage 1A (TEST ONLY, switched off). The shared rules
// are in lib/imageStudio/shared.ts.
//
// The seller's photo stays in this page. Only a resized copy without metadata
// goes to YOMICO's own API, which returns a FAKE outline (an oval). The images
// are put together here, from the same pixels that copy was made from.
//
// Nothing is saved, uploaded to Storage or added to a product. Everything is
// held by one StudioSession, which is cleared when the photo is removed or
// replaced, the seller finishes, or the page is closed or left.

import { useCallback, useEffect, useState } from "react";
import { auth } from "@/lib/firebase";
import {
  CUTOUT_API_PATH,
  LAYOUTS,
  MAX_INPUT_BYTES,
  MAX_OUTPUT_BYTES,
  MAX_WORKING_BYTES,
  MAX_WORKING_SIDE,
  REQUEST_ID_HEADER,
  SOURCE_DIGEST_HEADER,
  STUDIO_ERRORS,
  StudioError,
  checkInputImage,
  checkMaskFile,
  checkMaskPixels,
  checkWorkingCopy,
  composeLayout,
  decodedSizeMatches,
  inspectImage,
  outputFileName,
  outputSize,
  settlesRequestId,
  stripJpegMetadata,
  studioErrorMessage,
  workingSize,
  type Layout,
  type LayoutId,
  type Pixels,
} from "@/lib/imageStudio/shared";

// ------------------------------------------
// Images in the browser
// ------------------------------------------

/** The working image: its exact pixels, and the JPEG of them that is sent. */
type WorkingImage = { pixels: Pixels; jpeg: Uint8Array<ArrayBuffer> };

/** Runs `draw` with a canvas, then frees the canvas's memory. */
async function withCanvas<T>(
  width: number,
  height: number,
  draw: (context: CanvasRenderingContext2D, canvas: HTMLCanvasElement) => T | Promise<T>
): Promise<T> {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext("2d", { colorSpace: "srgb", willReadFrequently: true });
    if (!context) throw new StudioError("BROWSER_UNSUITABLE");
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    return await draw(context, canvas);
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** Some privacy settings change the pixels a canvas returns, which would change product colours. */
async function checkCanvasIsExact(): Promise<void> {
  const size = 16;
  const expected = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < expected.length; i++) expected[i] = i % 4 === 3 ? 255 : (i * 37) % 256;
  const actual = await withCanvas(size, size, (context) => {
    context.putImageData(new ImageData(new Uint8ClampedArray(expected), size, size), 0, 0);
    return context.getImageData(0, 0, size, size).data;
  });
  if (expected.some((value, i) => value !== actual[i])) throw new StudioError("BROWSER_UNSUITABLE");
}

/** A JPEG of the canvas without metadata, or null if it can't be made small enough. */
async function encodeJpeg(canvas: HTMLCanvasElement, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | null> {
  for (const quality of [0.95, 0.9, 0.85, 0.8]) {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
    if (!blob || blob.type !== "image/jpeg") throw new StudioError("BROWSER_UNSUITABLE");
    const jpeg = stripJpegMetadata(new Uint8Array(await blob.arrayBuffer()));
    if (jpeg.length <= maxBytes) return jpeg;
  }
  return null;
}

/** Checks the photo, then makes the upright, resized working image from it. */
async function prepareWorkingImage(file: File): Promise<WorkingImage> {
  if (file.size > MAX_INPUT_BYTES) throw new StudioError("FILE_TOO_LARGE"); // before reading it
  await checkCanvasIsExact();
  const bytes = new Uint8Array(await file.arrayBuffer());
  const info = checkInputImage(bytes);

  let bitmap: ImageBitmap;
  try {
    // The type comes from the file's contents, and EXIF rotation is applied.
    bitmap = await createImageBitmap(new Blob([bytes], { type: `image/${info.kind}` }), { imageOrientation: "from-image" });
  } catch {
    throw new StudioError("IMAGE_DAMAGED");
  }
  try {
    if (!decodedSizeMatches(info, bitmap.width, bitmap.height)) throw new StudioError("IMAGE_ORIENTATION");
    // Very detailed photos may have to be smaller to fit the size limit.
    for (let side = MAX_WORKING_SIDE; ; side = Math.floor(side * 0.85)) {
      const { width, height } = workingSize(bitmap.width, bitmap.height, side);
      const working = await withCanvas(width, height, async (context, canvas) => {
        context.drawImage(bitmap, 0, 0, width, height);
        const { data } = context.getImageData(0, 0, width, height);
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] !== 255) throw new StudioError("IMAGE_TRANSPARENT");
        }
        const jpeg = await encodeJpeg(canvas, MAX_WORKING_BYTES);
        return jpeg && { pixels: { width, height, data: new Uint8ClampedArray(data) }, jpeg };
      });
      if (!working) continue;
      const sent = checkWorkingCopy(working.jpeg);
      if (sent.width !== width || sent.height !== height) throw new StudioError("WORKING_INVALID");
      return working;
    }
  } finally {
    bitmap.close();
  }
}

/** The mask's values, after the same checks the server made. */
async function readMask(bytes: Uint8Array<ArrayBuffer>, width: number, height: number): Promise<Uint8Array> {
  checkMaskFile(bytes, width, height);
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }), {
      colorSpaceConversion: "none",
      premultiplyAlpha: "none",
    });
  } catch {
    throw new StudioError("MASK_FORMAT");
  }
  try {
    if (bitmap.width !== width || bitmap.height !== height) throw new StudioError("MASK_SIZE");
    const mask = await withCanvas(width, height, (context) => {
      context.drawImage(bitmap, 0, 0);
      const { data } = context.getImageData(0, 0, width, height);
      const values = new Uint8Array(width * height);
      for (let i = 0, p = 0; i < values.length; i++, p += 4) {
        if (data[p] !== data[p + 1] || data[p] !== data[p + 2] || data[p + 3] !== 255) throw new StudioError("MASK_FORMAT");
        values[i] = data[p];
      }
      return values;
    });
    checkMaskPixels(mask, width, height);
    return mask;
  } finally {
    bitmap.close();
  }
}

/** One layout as one separate JPEG. */
async function renderLayout(pixels: Pixels, mask: Uint8Array, layout: Layout) {
  const composed = composeLayout(pixels, mask, layout);
  const { width, height } = outputSize(composed, layout);
  const jpeg = await withCanvas(composed.width, composed.height, (context, canvas) => {
    context.putImageData(new ImageData(composed.data, composed.width, composed.height), 0, 0);
    if (composed.width === width) return encodeJpeg(canvas, MAX_OUTPUT_BYTES);
    return withCanvas(width, height, (smaller, smallerCanvas) => {
      smaller.drawImage(canvas, 0, 0, width, height);
      return encodeJpeg(smallerCanvas, MAX_OUTPUT_BYTES);
    });
  });
  if (!jpeg) throw new StudioError("OUTPUT_FAILED");
  const info = inspectImage(jpeg);
  if (info.width !== width || info.height !== height || info.hasMetadata) throw new StudioError("OUTPUT_FAILED");
  return { blob: new Blob([jpeg], { type: "image/jpeg" }), width, height };
}

// ------------------------------------------
// The session
// ------------------------------------------

/** Everything this page holds about the seller's photo, so that one call clears it all. */
class StudioSession {
  working: WorkingImage | null = null;
  mask: Uint8Array | null = null;
  /** Kept until an answer proves what happened to it (settlesRequestId). */
  requestId: string | null = null;
  private urls = new Set<string>();
  private controller = new AbortController();

  /** Aborted by clear(), so unfinished work stops and its result isn't used. */
  get signal() {
    return this.controller.signal;
  }

  createUrl(blob: Blob): string {
    const url = URL.createObjectURL(blob);
    this.urls.add(url);
    return url;
  }

  releaseUrl(url: string) {
    URL.revokeObjectURL(url);
    this.urls.delete(url);
  }

  clear() {
    this.controller.abort();
    this.controller = new AbortController();
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls.clear();
    this.working?.pixels.data.fill(0);
    this.working?.jpeg.fill(0);
    this.mask?.fill(0);
    this.working = null;
    this.mask = null;
    this.requestId = null;
  }
}

// ------------------------------------------
// The API
// ------------------------------------------

type Access = {
  available: true;
  remainingToday: number;
  remainingThisMonth: number;
  limitReached: string | null;
};

async function callApi(init: RequestInit): Promise<Response> {
  const token = await auth.currentUser?.getIdToken();
  if (!token) throw new StudioError("SIGN_IN");
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return fetch(CUTOUT_API_PATH, { ...init, headers, cache: "no-store" });
}

/** Our own code from a refusal, or null if the answer isn't one of ours. */
async function refusalCode(response: Response): Promise<keyof typeof STUDIO_ERRORS | null> {
  const body = await response.json().catch(() => null);
  const code = body && typeof body === "object" ? (body as { code?: unknown }).code : null;
  return typeof code === "string" && Object.hasOwn(STUDIO_ERRORS, code) ? (code as keyof typeof STUDIO_ERRORS) : null;
}

/** The seller's access, or why they don't have it. Anything unexpected means no access. */
async function loadAccess(): Promise<Access | string> {
  try {
    const response = await callApi({ method: "GET" });
    if (!response.ok) return studioErrorMessage(await refusalCode(response));
    const body = await response.json();
    return body?.available === true && body.testOnly === true ? (body as Access) : studioErrorMessage(null);
  } catch (error) {
    return studioErrorMessage(error instanceof StudioError ? error.code : null);
  }
}

/** Sends the working copy once and returns its checked mask. Never retried automatically. */
async function requestMask(session: StudioSession, { jpeg, pixels }: WorkingImage): Promise<Uint8Array> {
  const { signal } = session;
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", jpeg)), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  signal.throwIfAborted();
  // If we still don't know what happened to the last ID, it is sent again. If
  // the server already used it, it's refused and no other cutout is used.
  session.requestId ??= crypto.randomUUID();
  const response = await callApi({
    method: "POST",
    headers: { "Content-Type": "image/jpeg", [REQUEST_ID_HEADER]: session.requestId },
    body: jpeg,
    signal,
  });
  if (!response.ok) {
    const code = await refusalCode(response);
    signal.throwIfAborted();
    if (settlesRequestId(code)) session.requestId = null;
    throw new StudioError(code ?? "UNAVAILABLE");
  }
  if (response.headers.get("content-type") !== "image/png") throw new StudioError("MASK_FORMAT");
  // The mask must belong to exactly what was sent.
  if (response.headers.get(SOURCE_DIGEST_HEADER) !== digest) throw new StudioError("MASK_MISALIGNED");
  const mask = new Uint8Array(await response.arrayBuffer());
  signal.throwIfAborted();
  // Only now has the whole answer arrived: it could have been cut off.
  session.requestId = null;
  return readMask(mask, pixels.width, pixels.height);
}

// ------------------------------------------
// The page
// ------------------------------------------

type Result = { layout: Layout; url: string; width: number; height: number };
type Busy = "photo" | "images" | null;

const CARD = "rounded-2xl bg-white p-5 shadow-sm";

export default function ImageStudioPage() {
  const [session] = useState(() => new StudioSession());
  /** null while checking; text when the studio isn't available. */
  const [access, setAccess] = useState<Access | string | null>(null);
  const [originalUrl, setOriginalUrl] = useState<string | null>(null);
  const [chosen, setChosen] = useState<LayoutId[]>([]);
  const [results, setResults] = useState<Result[]>([]);
  const [hasMask, setHasMask] = useState(false);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);

  const reset = useCallback(() => {
    session.clear();
    setOriginalUrl(null);
    setChosen([]);
    setResults([]);
    setHasMask(false);
    setBusy(null);
    setError(null);
  }, [session]);

  useEffect(() => {
    let cancelled = false;
    loadAccess().then((next) => {
      if (!cancelled) setAccess(next);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Leaving the page clears everything. pagehide also covers closing the tab,
  // and pages the browser keeps for its Back button.
  useEffect(() => {
    window.addEventListener("pagehide", reset);
    return () => {
      window.removeEventListener("pagehide", reset);
      session.clear();
    };
  }, [reset, session]);

  /** Runs one step and shows its error, unless the session was cleared meanwhile. */
  async function run(step: Exclude<Busy, null>, work: (signal: AbortSignal) => Promise<void>) {
    const { signal } = session;
    setBusy(step);
    setError(null);
    try {
      await work(signal);
    } catch (caught) {
      // Only fixed messages are shown, and nothing is logged.
      if (!signal.aborted) setError(studioErrorMessage(caught instanceof StudioError ? caught.code : null));
    }
    if (!signal.aborted) setBusy(null);
  }

  function choosePhoto(file: File) {
    reset();
    return run("photo", async (signal) => {
      const working = await prepareWorkingImage(file);
      if (signal.aborted) return;
      session.working = working;
      setOriginalUrl(session.createUrl(file));
    });
  }

  function createImages() {
    const { working } = session;
    const layouts = LAYOUTS.filter(({ id }) => chosen.includes(id));
    if (!working || layouts.length === 0 || busy) return;
    return run("images", async (signal) => {
      for (const { url } of results) session.releaseUrl(url);
      setResults([]);
      let { mask } = session;
      if (!mask) {
        try {
          mask = await requestMask(session, working);
        } finally {
          // Update what's left, whether or not it worked.
          const next = await loadAccess();
          if (!signal.aborted) setAccess(next);
        }
        if (signal.aborted) return;
        session.mask = mask;
        setHasMask(true);
      }
      for (const layout of layouts) {
        const { blob, width, height } = await renderLayout(working.pixels, mask, layout);
        if (signal.aborted) return;
        const result = { layout, url: session.createUrl(blob), width, height };
        setResults((previous) => [...previous, result]);
      }
    });
  }

  const ready = access !== null && typeof access !== "string" ? access : null;
  // Another layout of the same photo reuses its outline.
  const blockedBy = ready?.limitReached && !hasMask ? studioErrorMessage(ready.limitReached) : null;

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <div>
        <p className="text-sm font-semibold uppercase tracking-widest text-indigo-600">Seller Engine</p>
        <h1 className="mt-1 text-3xl font-bold text-gray-900">Image Studio</h1>
      </div>

      {!ready ? (
        <div className={CARD} role="status">
          <p className="text-gray-600">{access === null ? "Checking Image Studio…" : (access as string)}</p>
        </div>
      ) : (
        <>
          <div role="note" className="rounded-2xl border border-amber-300 bg-amber-50 p-5 text-sm text-amber-900">
            <p className="text-base font-bold">Test only: don&apos;t use these images for a product</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>The outline is fake. It&apos;s always an oval and <strong>doesn&apos;t follow your product</strong>, so parts will be cut off.</li>
              <li>Use made-up test photos only. Don&apos;t use real product photos, or photos of people or private details.</li>
              <li>No outside image service or AI is used. A resized copy is checked by this local test app, then discarded.</li>
              <li>Nothing is saved or added to a product, and your original photo isn&apos;t changed.</li>
            </ul>
            <p className="mt-3 font-semibold">
              Test cutouts left: {ready.remainingToday} today, {ready.remainingThisMonth} this month
            </p>
          </div>

          <div className={CARD}>
            <h2 className="text-lg font-bold text-gray-900">1. Choose a test photo</h2>
            <label htmlFor="studio-photo" className="mt-1 block text-sm text-gray-600">
              One JPEG, PNG or WebP photo, up to 15 MB and 40 megapixels. Leave space around the product.
            </label>
            <input
              id="studio-photo"
              type="file"
              accept="image/jpeg,image/png,image/webp"
              disabled={busy === "images"}
              onChange={(event) => {
                const file = event.target.files?.[0];
                // Don't keep the file here, and let the same one be chosen again.
                event.target.value = "";
                if (file) void choosePhoto(file);
              }}
              // Transparent text hides the browser's "No file chosen", which
              // would be wrong: the input is always emptied (above).
              className="mt-3 block w-full min-w-0 text-sm text-transparent file:cursor-pointer file:rounded-xl file:border-0 file:bg-indigo-600 file:px-4 file:py-2 file:text-sm file:font-semibold file:text-white disabled:opacity-50"
            />
            {originalUrl && (
              <div className="mt-4">
                {/* eslint-disable-next-line @next/next/no-img-element -- a local preview, never optimised by the server */}
                <img src={originalUrl} alt="Your original photo" className="max-h-80 max-w-full rounded-xl border object-contain" />
                <button
                  type="button"
                  onClick={reset}
                  className="mt-3 rounded-xl border border-red-300 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-50"
                >
                  Remove photo and clear everything
                </button>
              </div>
            )}
          </div>

          <div className={CARD}>
            <fieldset disabled={busy !== null}>
              <legend className="text-lg font-bold text-gray-900">2. Choose 1 to 4 layouts</legend>
              <p className="mt-1 text-sm text-gray-600">Each layout is a separate image. They all use the same outline.</p>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                {LAYOUTS.map((layout) => (
                  <label key={layout.id} className="flex items-center gap-3 rounded-xl border border-gray-200 p-3 text-sm font-medium text-gray-800">
                    <input
                      type="checkbox"
                      checked={chosen.includes(layout.id)}
                      onChange={(event) => {
                        const { checked } = event.target;
                        setChosen((previous) =>
                          checked ? [...previous, layout.id] : previous.filter((id) => id !== layout.id)
                        );
                      }}
                    />
                    <span
                      aria-hidden="true"
                      className="h-6 w-6 shrink-0 rounded border border-gray-300"
                      style={{ backgroundColor: `rgb(${layout.background.join(",")})` }}
                    />
                    {layout.label}
                  </label>
                ))}
              </div>
            </fieldset>
            <button
              type="button"
              onClick={() => void createImages()}
              disabled={!originalUrl || chosen.length === 0 || busy !== null || blockedBy !== null}
              className="mt-4 rounded-xl bg-indigo-600 px-5 py-3 text-sm font-semibold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:bg-gray-300"
            >
              {hasMask ? "Create test images (no extra cutout)" : "Create test images (uses 1 test cutout)"}
            </button>
            {blockedBy && <p className="mt-2 text-sm text-amber-800">{blockedBy}</p>}
          </div>

          <p role="status" className="text-sm text-gray-600">
            {busy === "photo" ? "Checking your photo…" : busy === "images" ? "Creating test images…" : ""}
          </p>
          {error && (
            <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">{error}</p>
          )}

          {originalUrl && results.length > 0 && (
            <section aria-labelledby="studio-results" className="space-y-4">
              <div>
                <h2 id="studio-results" className="text-lg font-bold text-gray-900">3. Compare and download</h2>
                <p className="text-sm text-gray-600">
                  Compare each image with the original. Nothing is selected or downloaded for you.
                </p>
              </div>
              {results.map(({ layout, url, width, height }) => (
                <article key={layout.id} className={CARD} data-layout={layout.id}>
                  <h3 className="font-bold text-gray-900">{layout.label}</h3>
                  <p className="text-xs text-gray-500">{width} × {height} pixels, JPEG</p>
                  <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <figure className="min-w-0">
                      {/* eslint-disable-next-line @next/next/no-img-element -- a local preview */}
                      <img src={originalUrl} alt="Original photo" className="h-72 w-full rounded-xl border bg-gray-50 object-contain" />
                      <figcaption className="mt-1 text-xs text-gray-500">Original</figcaption>
                    </figure>
                    <figure className="min-w-0">
                      {/* eslint-disable-next-line @next/next/no-img-element -- a local preview */}
                      <img src={url} alt={`${layout.label} test image`} className="h-72 w-full rounded-xl border bg-gray-50 object-contain" />
                      <figcaption className="mt-1 text-xs text-gray-500">Test image</figcaption>
                    </figure>
                  </div>
                  <a
                    href={url}
                    download={outputFileName(layout)}
                    className="mt-4 inline-flex rounded-xl bg-green-600 px-4 py-2 text-sm font-semibold text-white hover:bg-green-700"
                  >
                    Download {layout.label}
                  </a>
                </article>
              ))}
              <button
                type="button"
                onClick={reset}
                className="rounded-xl border border-gray-300 bg-white px-5 py-3 text-sm font-semibold text-gray-700 hover:bg-gray-50"
              >
                Finish and clear everything
              </button>
            </section>
          )}
        </>
      )}
    </div>
  );
}
