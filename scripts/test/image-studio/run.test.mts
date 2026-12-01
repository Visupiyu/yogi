/*
 * Plain-Node test (no emulator, no Firebase, no network) — Product Image
 * Studio, Stage 1A: the shared rules (lib/imageStudio/shared.ts) and the fake
 * provider (lib/imageStudio/cutoutProvider.ts).
 *
 * Proves: files are judged by their contents (fake types, damaged, cut short,
 * animated, oversized, too many pixels); EXIF orientation is read and a working
 * copy that still has it is refused; JPEG metadata is removed without touching
 * the image data; masks that are empty, full, unclear, the wrong size or reach
 * the edge are refused; every fully opaque product pixel is EXACTLY the working
 * image's; layouts are separate pictures of one product, never stretched or
 * enlarged; the fake provider is deterministic and only runs in a local
 * emulator test. Also checks the source for: no real image service, network
 * call, key, Storage or product write, unsafe log or browser storage; cleanup;
 * both seller layout entries; and the test registration.
 *
 * Run: npx tsx scripts/test/image-studio/run.test.mts
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import {
  LAYOUTS, MAX_INPUT_BYTES, MAX_INPUT_PIXELS, MAX_MASK_BYTES, MAX_OUTPUT_BYTES, MAX_OUTPUT_SIDE, MAX_SELLER_CUTOUTS_PER_DAY,
  MAX_SELLER_CUTOUTS_PER_MONTH, MAX_TOTAL_CUTOUTS_PER_MONTH, MAX_WORKING_BYTES, MAX_WORKING_SIDE, STUDIO_ERRORS, StudioError,
  checkInputImage, checkMaskFile, checkMaskPixels, checkWorkingCopy, composeLayout, decodedSizeMatches, inspectImage, isRequestId,
  maskBounds, outputFileName, outputSize, settlesRequestId, stripJpegMetadata, studioErrorMessage, workingSize, type Layout, type Pixels,
} from "../../../lib/imageStudio/shared.ts";
import { CutoutNotStartedError, fakeCutoutProvider, fakeMaskPixels, isLocalTestEnvironment } from "../../../lib/imageStudio/cutoutProvider.ts";
import { suites } from "../suites.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const source = (file: string) => readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n");

let pass = 0, fail = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
  if (ok) pass++; else fail++;
}
/** The code `run` is refused with, or "ok". */
function code(run: () => unknown): string {
  try { run(); return "ok"; } catch (error) { return error instanceof StudioError ? error.code : `UNEXPECTED ${error}`; }
}

const bytes = (b: Uint8Array) => new Uint8Array(b);
const text = (s: string) => new Uint8Array(Buffer.from(s, "latin1"));
const join = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const picture = (width: number, height: number, channels: 3 | 4 = 3) =>
  sharp({ create: { width, height, channels, background: { r: 200, g: 60, b: 20, alpha: 1 } } });

const jpeg = bytes(await picture(120, 80).jpeg().toBuffer());
const progressive = bytes(await picture(120, 80).jpeg({ progressive: true }).toBuffer());
const png = bytes(await picture(120, 80).png().toBuffer());
const webp = bytes(await picture(120, 80).webp().toBuffer());
const losslessWebp = bytes(await picture(120, 80).webp({ lossless: true }).toBuffer());
const alphaWebp = bytes(await sharp({ create: { width: 120, height: 80, channels: 4, background: { r: 1, g: 2, b: 3, alpha: 0.5 } } }).webp().toBuffer());
// The two frames must differ: identical ones are saved as a still image.
const frames = Buffer.alloc(32 * 64 * 3, 10).fill(240, 32 * 32 * 3);
const animatedWebp = bytes(await sharp(frames, {
  raw: { width: 32, height: 64, channels: 3, pageHeight: 32 },
}).webp({ loop: 0, delay: [100, 100] }).toBuffer());
const gif = bytes(await picture(16, 16).gif().toBuffer());

/** A PNG chunk. The checksum isn't checked by the structure reader. */
function chunk(type: string, data: Uint8Array): Uint8Array {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "latin1");
  return join(head, data, new Uint8Array(4));
}
const withPngChunk = (type: string, data: Uint8Array) => join(png.subarray(0, 33), chunk(type, data), png.subarray(33));
function pngOfSize(width: number, height: number) {
  const copy = Buffer.from(png);
  copy.writeUInt32BE(width, 16);
  copy.writeUInt32BE(height, 20);
  return bytes(copy);
}
/** A JPEG segment put straight after SOI. */
function withJpegSegment(marker: number, data: Uint8Array, base = jpeg): Uint8Array {
  return join(base.subarray(0, 2), new Uint8Array([0xff, marker, (data.length + 2) >> 8, (data.length + 2) & 0xff]), data, base.subarray(2));
}
const withOrientation = async (orientation: number) =>
  bytes(await picture(120, 80).withMetadata({ orientation }).jpeg().toBuffer());

// ---- 1. limits ----
check("L1 the limits are the approved ones",
  MAX_INPUT_BYTES === 15 * 1024 * 1024 && MAX_INPUT_PIXELS === 40_000_000 && MAX_WORKING_BYTES === 3.5 * 1024 * 1024 &&
  MAX_WORKING_SIDE === 2000 && MAX_MASK_BYTES === 4 * 1024 * 1024 && MAX_OUTPUT_BYTES === 5 * 1024 * 1024 && MAX_OUTPUT_SIDE === 2000 &&
  MAX_SELLER_CUTOUTS_PER_DAY === 5 && MAX_SELLER_CUTOUTS_PER_MONTH === 50 && MAX_TOTAL_CUTOUTS_PER_MONTH === 1000);

// ---- 2. what a file really is ----
check("F1 JPEG (also progressive), PNG and WebP (lossy, lossless and with alpha) are read with their size",
  ([[jpeg, "jpeg"], [progressive, "jpeg"], [png, "png"], [webp, "webp"], [losslessWebp, "webp"], [alphaWebp, "webp"]] as const).every(([b, kind]) => {
    const info = checkInputImage(b);
    return info.kind === kind && info.width === 120 && info.height === 80 && info.orientation === 1 && !info.animated;
  }));
check("F2 other contents are refused, whatever the file is called: GIF, SVG, HTML, PDF, HEIC, empty",
  [gif, text("<svg xmlns='http://www.w3.org/2000/svg'/>"), text("<!doctype html><script>1</script>"), text("%PDF-1.7 ........"),
    text("\0\0\0\x18ftypheic\0\0\0\0"), new Uint8Array(0)].every((b) => code(() => checkInputImage(b)) === "IMAGE_TYPE"));
check("F3 a real type's first bytes with other contents after them are refused as damaged",
  [join(jpeg.subarray(0, 3), text("<html>not a photo</html>")), join(png.subarray(0, 8), text("<html>not a photo</html>")),
    text("RIFF\x20\0\0\0WEBP<html>not a photo</html>")].every((b) => code(() => checkInputImage(b)) === "IMAGE_DAMAGED"));
{
  const whole = { jpeg, progressive, png, webp, losslessWebp };
  const missed: string[] = [];
  for (const [name, b] of Object.entries(whole)) {
    for (let length = 0; length < b.length; length++) if (code(() => checkInputImage(b.subarray(0, length))) === "ok") missed.push(`${name}@${length}`);
  }
  check("F4 a file cut short at ANY byte is refused (JPEG, progressive JPEG, PNG, WebP, lossless WebP)", missed.length === 0, missed.slice(0, 5).join());
}
check("F5 animated WebP and animated PNG are refused",
  (await sharp(animatedWebp).metadata()).pages === 2 && code(() => checkInputImage(animatedWebp)) === "IMAGE_ANIMATED" && code(() => checkInputImage(withPngChunk("acTL", new Uint8Array(8)))) === "IMAGE_ANIMATED");
check("F6 over 15 MB is refused; exactly 15 MB isn't refused for its size",
  code(() => checkInputImage(join(jpeg, new Uint8Array(MAX_INPUT_BYTES - jpeg.length + 1)))) === "FILE_TOO_LARGE" &&
  code(() => checkInputImage(join(jpeg, new Uint8Array(MAX_INPUT_BYTES - jpeg.length)))) === "ok");
check("F7 over 40 megapixels is refused from the header, before decoding; exactly 40 isn't; 0 and huge sizes are refused",
  code(() => checkInputImage(pngOfSize(8000, 5001))) === "TOO_MANY_PIXELS" && code(() => checkInputImage(pngOfSize(8000, 5000))) === "ok" &&
  code(() => checkInputImage(pngOfSize(0xffffffff, 0xffffffff))) === "TOO_MANY_PIXELS" && code(() => checkInputImage(pngOfSize(0, 10))) === "IMAGE_DAMAGED");
{
  // Seeded, so a failure can be repeated.
  let seed = 20261201;
  const random = (max: number) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed % max; };
  const originals = [jpeg, progressive, png, webp, losslessWebp, animatedWebp, await withOrientation(6)];
  const unexpected = new Set<string>();
  for (let n = 0; n < 20_000; n++) {
    const copy = bytes(originals[n % originals.length]);
    for (let k = 0; k <= random(6); k++) copy[random(Math.min(copy.length, 400))] = random(256);
    const result = code(() => checkInputImage(copy));
    if (result.startsWith("UNEXPECTED")) unexpected.add(result);
  }
  check("F8 20,000 randomly corrupted files never crash or hang the reader", unexpected.size === 0, [...unexpected].slice(0, 2).join());
}

// ---- 3. orientation ----
{
  const read: number[] = [];
  for (let o = 1; o <= 8; o++) read.push(inspectImage(await withOrientation(o)).orientation);
  check("O1 all eight EXIF orientations are read", read.join() === "1,2,3,4,5,6,7,8", read.join());
  const big = Buffer.concat([Buffer.from("Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0", "latin1")]);
  check("O2 big-endian EXIF is read; an impossible value or broken EXIF counts as upright",
    inspectImage(withJpegSegment(0xe1, big)).orientation === 6 &&
    inspectImage(withJpegSegment(0xe1, bytes(Buffer.from(big.toString("latin1").replace("\0\x06\0\0\0", "\0\x09\0\0\0"), "latin1")))).orientation === 1 &&
    inspectImage(withJpegSegment(0xe1, big.subarray(0, 18))).orientation === 1);
  const at = async (o: number, w: number, h: number) => decodedSizeMatches(inspectImage(await withOrientation(o)), w, h);
  check("O3 a decoded JPEG must have its upright size: swapped for 5 to 8, unchanged for 1 to 4",
    (await at(1, 120, 80)) && !(await at(1, 80, 120)) && (await at(3, 120, 80)) && (await at(6, 80, 120)) && !(await at(6, 120, 80)) && !(await at(8, 81, 120)));
  const refused: string[] = [];
  for (let o = 1; o <= 8; o++) { const b = await withOrientation(o); refused.push(code(() => checkWorkingCopy(b))); }
  check("O4 a working copy that still has EXIF, whatever its orientation, is refused and never rotated", refused.every((c) => c === "WORKING_INVALID"), refused.join());
}

// ---- 4. the working copy and metadata ----
{
  const gps = text("Exif\0\0SECRET-GPS-21.1702N-72.8311E");
  const marked = withJpegSegment(0xfe, text("SECRET-COMMENT"), withJpegSegment(0xe1, gps,
    withJpegSegment(0xed, text("Photoshop 3.0 SECRET-IPTC"), withJpegSegment(0xe2, text("ICC_PROFILE SECRET-ICC"), withJpegSegment(0xe0, text("JFXX\0SECRET-THUMB"))))));
  const dirty = join(marked, text("SECRET-TRAILER"));
  const clean = stripJpegMetadata(dirty);
  check("M1 metadata is found: EXIF, IPTC, ICC, thumbnail, comment and data after the image", inspectImage(dirty).hasMetadata && inspectImage(join(jpeg, text("x"))).hasMetadata && !inspectImage(jpeg).hasMetadata);
  check("M2 it is all removed, GPS included, and the result is a valid working copy",
    !Buffer.from(clean).includes("SECRET") && !Buffer.from(clean).includes("Exif") && code(() => checkWorkingCopy(clean)) === "ok" && code(() => checkWorkingCopy(dirty)) === "WORKING_INVALID");
  check("M3 removing it leaves the image data unchanged (baseline and progressive)",
    Buffer.compare(clean, jpeg) === 0 && Buffer.compare(stripJpegMetadata(join(withJpegSegment(0xe1, gps, progressive), text("x"))), progressive) === 0);
  check("M4 a working copy must be a JPEG, even if PNG or WebP would be fine as the original",
    code(() => checkWorkingCopy(png)) === "IMAGE_TYPE" && code(() => checkWorkingCopy(webp)) === "IMAGE_TYPE");
  const wide = bytes(await picture(2001, 100).jpeg().toBuffer()), edge = bytes(await picture(2000, 100).jpeg().toBuffer()), thin = bytes(await picture(500, 63).jpeg().toBuffer());
  check("M5 the working copy: 2,000 px is fine, 2,001 and under 64 px aren't; over 3.5 MB is refused",
    code(() => checkWorkingCopy(edge)) === "ok" && code(() => checkWorkingCopy(wide)) === "WORKING_INVALID" && code(() => checkWorkingCopy(thin)) === "WORKING_INVALID" &&
    code(() => checkWorkingCopy(new Uint8Array(MAX_WORKING_BYTES + 1))) === "WORKING_TOO_LARGE");
  const s = (w: number, h: number) => { const r = workingSize(w, h); return `${r.width}x${r.height}`; };
  check("M6 photos are only ever made smaller, and keep their shape to within a pixel",
    s(8000, 5000) === "2000x1250" && s(3000, 4000) === "1500x2000" && s(2000, 2000) === "2000x2000" && s(640, 480) === "640x480" && s(2001, 1000) === "2000x1000");
  check("M7 very small or narrow photos are refused", code(() => workingSize(63, 900)) === "TOO_SMALL" && code(() => workingSize(10_000, 300)) === "TOO_SMALL");
}

// ---- 5. masks ----
const W = 200, H = 160;
/** A solid box, with everything else background. */
function boxMask(left: number, top: number, width: number, height: number, w = W, h = H): Uint8Array {
  const mask = new Uint8Array(w * h);
  for (let y = top; y < top + height; y++) for (let x = left; x < left + width; x++) if (x >= 0 && y >= 0 && x < w && y < h) mask[y * w + x] = 255;
  return mask;
}
const maskCode = (mask: Uint8Array, w = W, h = H) => code(() => checkMaskPixels(mask, w, h));
check("K1 a clear, solid mask away from the edges is accepted", maskCode(boxMask(50, 40, 90, 70)) === "ok");
check("K2 empty masks are refused: all background, a few specks, all too faint",
  maskCode(new Uint8Array(W * H)) === "MASK_EMPTY" && maskCode(boxMask(90, 80, 10, 10)) === "MASK_EMPTY" && maskCode(new Uint8Array(W * H).fill(127)) === "MASK_EMPTY");
check("K3 a mask that keeps everything, or nearly everything, is refused",
  maskCode(new Uint8Array(W * H).fill(255)) === "MASK_FULL" && maskCode(boxMask(1, 1, W - 2, H - 2)) === "MASK_FULL");
check("K4 a mask that reaches any edge is refused, even by one pixel (also one moved partly out of the photo)",
  [boxMask(0, 40, 90, 70), boxMask(110, 40, 90, 70), boxMask(50, 0, 90, 70), boxMask(50, 90, 90, 70), boxMask(-20, 40, 90, 70), boxMask(150, 40, 90, 70)]
    .every((m) => maskCode(m) === "MASK_TOUCHES_EDGE") &&
  (() => { const m = boxMask(50, 40, 90, 70); m[W * 80] = 255; return maskCode(m) === "MASK_TOUCHES_EDGE"; })());
{
  const inside = (value: (x: number, y: number) => number) => {
    const m = new Uint8Array(W * H);
    for (let y = 10; y < H - 10; y++) for (let x = 10; x < W - 10; x++) m[y * W + x] = value(x, y);
    return m;
  };
  const haze = boxMask(50, 40, 90, 70).map((v) => v || 5);
  check("K5 unclear masks are refused: noise, stripes both ways, mostly half-transparent, haze over the background",
    [inside((x, y) => (((x * 73856093) ^ (y * 19349663)) & 64 ? 255 : 0)), inside((x) => (x % 2 ? 255 : 0)), inside((_, y) => (y % 2 ? 255 : 0)),
      inside(() => 180), haze].every((m) => maskCode(m) === "MASK_UNCLEAR"));
}
check("K6 the wrong number of pixels is refused; width and height can't be swapped in the file check",
  maskCode(new Uint8Array(W * H - 1)) === "MASK_SIZE" && maskCode(boxMask(50, 40, 90, 70), W + 1) === "MASK_SIZE");
{
  const grey = async (w: number, h: number) => bytes(await sharp(fakeMaskPixels(w, h), { raw: { width: w, height: h, channels: 1 } }).toColourspace("b-w").png().toBuffer());
  const good = await grey(W, H);
  const file = (b: Uint8Array, w = W, h = H) => code(() => checkMaskFile(b, w, h));
  check("K7 the mask file must be exactly the photo's size: one pixel out or swapped sides is refused",
    file(good) === "ok" && file(good, W + 1) === "MASK_SIZE" && file(good, W, H - 1) === "MASK_SIZE" && file(await grey(H, W)) === "MASK_SIZE");
  const colour = bytes(await picture(W, H).png().toBuffer()), alpha = bytes(await picture(W, H, 4).png().toBuffer());
  const deep = bytes(await sharp(Buffer.alloc(W * H * 2), { raw: { width: W, height: H, channels: 1, depth: "ushort" } as never }).toColourspace("grey16").png().toBuffer());
  const insert = (type: string, size: number) => join(good.subarray(0, 33), chunk(type, new Uint8Array(size)), good.subarray(33));
  const formats = [colour, alpha, deep, jpeg, webp, text("not a mask"), good.subarray(0, good.length - 5), insert("acTL", 8), insert("tRNS", 2), insert("tEXt", 9),
    join(good, text("extra")), new Uint8Array(MAX_MASK_BYTES + 1)].map((b) => file(b));
  check("K8 the mask file must be a plain 8-bit grey PNG: colour, alpha, 16-bit, JPEG, WebP, damaged, animated, metadata, extra data and over 4 MB are refused",
    formats.every((c) => c === "MASK_FORMAT"), formats.join());
}

// ---- 6. composition: the product's own pixels ----
function photo(w: number, h: number): Pixels {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) data.set([(i * 37) % 256, (i * 91 + 13) % 256, (i * 151 + 7) % 256, 255], i * 4);
  return { width: w, height: h, data };
}
const pixel = (p: Pixels, x: number, y: number) => [...p.data.subarray((y * p.width + x) * 4, (y * p.width + x) * 4 + 4)];
{
  const src = photo(W, H);
  const before = Buffer.from(src.data).toString("hex");
  const mask = fakeMaskPixels(W, H);
  const maskBefore = Buffer.from(mask).toString("hex");
  const box = maskBounds(mask, W, H);
  let opaque = 0, background = 0, blended = 0, wrong = 0;
  const different = new Set<string>();
  for (const layout of LAYOUTS) {
    const out = composeLayout(src, mask, layout);
    different.add(`${out.width}x${out.height}:${pixel(out, 0, 0)}`);
    const dx = Math.floor((out.width - box.width) / 2) - box.left, dy = Math.floor((out.height - box.height) / 2) - box.top;
    for (let y = 0; y < out.height; y++) for (let x = 0; x < out.width; x++) {
      const sx = x - dx, sy = y - dy;
      const a = sx >= 0 && sy >= 0 && sx < W && sy < H ? mask[sy * W + sx] : 0;
      const got = pixel(out, x, y);
      const from = a ? pixel(src, sx, sy) : [0, 0, 0];
      const want = layout.background.map((bg, c) => Math.round((from[c] * a + bg * (255 - a)) / 255));
      if (a === 255) { opaque++; if (got.slice(0, 3).join() !== from.slice(0, 3).join()) wrong++; }
      else if (a === 0) { background++; if (got.slice(0, 3).join() !== layout.background.join()) wrong++; }
      else blended++;
      if (got.join() !== [...want, 255].join()) wrong++;
    }
  }
  check("C1 EVERY fully opaque product pixel is exactly the working image's, every background pixel is exactly the background, and only soft edges blend (all 4 layouts, every pixel)",
    wrong === 0 && opaque > 10_000 && background > 10_000 && blended > 0, `opaque=${opaque} background=${background} blended=${blended} wrong=${wrong}`);
  check("C2 the working image and the mask aren't changed", Buffer.from(src.data).toString("hex") === before && Buffer.from(mask).toString("hex") === maskBefore);
  check("C3 the four layouts are four different pictures", different.size === 4 && new Set(LAYOUTS.map((l) => l.id)).size === 4 && LAYOUTS.length === 4, [...different].join(" | "));
  check("C4 a mask that fails the checks can't make a picture, and neither can pixels of the wrong size",
    code(() => composeLayout(src, new Uint8Array(W * H), LAYOUTS[0])) === "MASK_EMPTY" && code(() => composeLayout(src, boxMask(0, 0, 90, 70), LAYOUTS[0])) === "MASK_TOUCHES_EDGE" &&
    code(() => composeLayout(src, fakeMaskPixels(H, W).subarray(1), LAYOUTS[0])) === "MASK_SIZE" && code(() => composeLayout({ ...src, width: W + 1 }, mask, LAYOUTS[0])) === "WORKING_INVALID");
}
{
  const problems: string[] = [];
  for (const [w, h, m] of [[2000, 2000, boxMask(20, 20, 1900, 1900, 2000, 2000)], [2000, 400, boxMask(10, 10, 1980, 370, 2000, 400)], [300, 1900, boxMask(10, 10, 270, 1880, 300, 1900)], [100, 100, boxMask(30, 30, 41, 37, 100, 100)]] as const) {
    const src = { width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(255).map((v, i) => (i % 4 === 3 ? v : 10)) } as Pixels;
    const box = maskBounds(m, w, h);
    for (const layout of LAYOUTS) {
      const out = composeLayout(src, m, layout);
      const size = outputSize(out, layout);
      const where = `${w}x${h} ${layout.id}`;
      const [rw, rh] = layout.ratio;
      if (out.width * rh !== out.height * rw || size.width * rh !== size.height * rw) problems.push(`${where}: shape ${out.width}x${out.height} -> ${size.width}x${size.height}`);
      if (Math.max(size.width, size.height) > 2000 || size.width > out.width || size.height > out.height) problems.push(`${where}: size`);
      if (Math.abs(size.width / out.width - size.height / out.height) > 1e-12) problems.push(`${where}: stretched`);
      if (box.width > out.width * layout.fill + 1e-9 || box.height > out.height * layout.fill + 1e-9) problems.push(`${where}: too close`);
      // One product, at its own size: every kept pixel, once.
      let kept = 0;
      for (let i = 0; i < out.data.length; i += 4) if (out.data[i] === 10) kept++;
      if (kept !== box.width * box.height) problems.push(`${where}: kept ${kept} of ${box.width * box.height}`);
    }
  }
  check("C5 wide, tall, large and small products: the exact layout shape, never stretched or enlarged, at most 2,000 px, and the whole product appears exactly once (no collage)",
    problems.length === 0, problems.slice(0, 3).join("; "));
  const [white, grey, portrait, close] = LAYOUTS;
  check("C6 the layouts: white and light-grey squares, a soft neutral 4:5 portrait, and a closer square",
    white.ratio.join() === "1,1" && white.background.join() === "255,255,255" && grey.background.every((v) => v === grey.background[0] && v > 230 && v < 255) &&
    portrait.ratio.join() === "4,5" && close.ratio.join() === "1,1" && close.fill > white.fill && close.fill < 1);
  check("C7 each layout has its own download name, marked TEST, with nothing from the original's name",
    new Set(LAYOUTS.map((l: Layout) => outputFileName(l))).size === 4 && LAYOUTS.every((l) => /^yomico-TEST-[a-z-]+\.jpg$/.test(outputFileName(l))));
  const speck = boxMask(50, 40, 90, 70); speck[10 * W + 10] = 1;
  check("C8 even the faintest kept pixel counts when framing, so no soft edge is cropped", maskBounds(speck, W, H).left === 10 && maskBounds(speck, W, H).top === 10);
}

// ---- 7. the fake provider, and where it can run ----
const LOCAL = {
  IMAGE_STUDIO_TEST_PROVIDER: "fake", FIRESTORE_EMULATOR_HOST: "127.0.0.1:8080", FIREBASE_AUTH_EMULATOR_HOST: "localhost:9099",
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: "demo-yomico-test",
};
check("E1 the studio can run in a complete local emulator test", isLocalTestEnvironment(LOCAL) && isLocalTestEnvironment({ ...LOCAL, NEXT_PUBLIC_FIREBASE_PROJECT_ID: undefined, GCLOUD_PROJECT: "demo-x" }));
check("E2 it is off when anything is missing", !isLocalTestEnvironment({}) && Object.keys(LOCAL).every((key) => !isLocalTestEnvironment({ ...LOCAL, [key]: undefined })));
{
  const off: Record<string, string>[] = [
    { VERCEL: "1" }, { VERCEL_ENV: "production" }, { VERCEL_ENV: "preview" }, { VERCEL_ENV: "development" }, { NEXT_PUBLIC_VERCEL_ENV: "preview" },
    { NEXT_PUBLIC_FIREBASE_PROJECT_ID: "yogi-mart" }, { GCLOUD_PROJECT: "yogi-mart" }, { NEXT_PUBLIC_FIREBASE_PROJECT_ID: "my-demo-x" },
    { FIRESTORE_EMULATOR_HOST: "10.0.0.5:8080" }, { FIRESTORE_EMULATOR_HOST: "127.0.0.1.example.com:80" }, { FIRESTORE_EMULATOR_HOST: "firestore.googleapis.com:443" },
    { FIREBASE_AUTH_EMULATOR_HOST: "identitytoolkit.googleapis.com:443" }, { FIREBASE_AUTH_EMULATOR_HOST: "true" },
    ...["true", "1", "FAKE", "fake ", "real", "photoroom", "gemini"].map((v) => ({ IMAGE_STUDIO_TEST_PROVIDER: v })),
  ];
  const on = off.filter((change) => isLocalTestEnvironment({ ...LOCAL, ...change }));
  check("E3 it is off on Vercel (Production, Preview or Development), with a real project, with an emulator that isn't on this computer, or with any provider but the fake one",
    on.length === 0, JSON.stringify(on));
}
{
  const input = { jpeg, width: 120, height: 80, digest: "d".repeat(64) };
  const saved = { ...process.env };
  const signal = new AbortController().signal;
  const outcome = (s = signal) => fakeCutoutProvider.cutout(input, s).then(() => "ran", (e) => (e instanceof CutoutNotStartedError ? "not started" : String(e)));
  for (const key of [...Object.keys(LOCAL), "GCLOUD_PROJECT", "VERCEL", "VERCEL_ENV", "NEXT_PUBLIC_VERCEL_ENV"]) delete process.env[key];
  const off = await outcome();
  Object.assign(process.env, LOCAL, { VERCEL_ENV: "production" });
  const production = await outcome();
  delete process.env.VERCEL_ENV;
  const aborted = new AbortController(); aborted.abort();
  const stopped = await outcome(aborted.signal);
  const a = await fakeCutoutProvider.cutout(input, signal), b = await fakeCutoutProvider.cutout({ ...input, jpeg: png }, signal);
  for (const key of Object.keys(LOCAL)) delete process.env[key];
  Object.assign(process.env, saved);
  check("E4 the provider itself also refuses to run outside a local test, or after being stopped", off === "not started" && production === "not started" && stopped === "not started", `${off}, ${production}, ${stopped}`);
  check("E5 its mask is always the same for the same size, and doesn't depend on the photo", Buffer.compare(a.maskPng, b.maskPng) === 0 && a.sourceDigest === input.digest);
  const sizes = [[64, 64], [64, 2000], [2000, 64], [2000, 2000], [333, 777]].map(([w, h]) => maskCode(fakeMaskPixels(w, h), w, h));
  check("E6 its mask passes every check at the smallest, largest and narrowest sizes", sizes.every((c) => c === "ok") && code(() => checkMaskFile(a.maskPng, 120, 80)) === "ok", sizes.join());
}
check("E7 request IDs must be lowercase random UUIDs (v4)", isRequestId(crypto.randomUUID()) &&
  ["", "x", "../../products/1", crypto.randomUUID().toUpperCase(), `${crypto.randomUUID()}\n`, "00000000-0000-1000-8000-000000000000", null, 5].every((v) => !isRequestId(v)));
check("E8 only our own messages are shown; unknown codes, and names every object has, get the general one",
  studioErrorMessage("DAILY_LIMIT") === STUDIO_ERRORS.DAILY_LIMIT.message &&
  [null, undefined, "toString", "__proto__", "constructor", "<b>x</b>", {}].every((v) => studioErrorMessage(v) === STUDIO_ERRORS.UNAVAILABLE.message));

{
  const settled = Object.keys(STUDIO_ERRORS).filter(settlesRequestId).sort();
  check("E9 only an answer that proves what happened to a request ID lets the next try use a new one: already used, not started, or a refused mask",
    settled.join() === "DUPLICATE_REQUEST,MASK_EMPTY,MASK_FORMAT,MASK_FULL,MASK_MISALIGNED,MASK_SIZE,MASK_TOUCHES_EDGE,MASK_UNCLEAR,NOT_STARTED", settled.join());
  check("E10 the ID is kept after a timeout, an unknown outcome, unavailable, an answer that isn't ours, and refusals made before the ID is checked",
    ["TIMED_OUT", "OUTCOME_UNKNOWN", "UNAVAILABLE", null, undefined, "", "SOMETHING_ELSE", "FEATURE_OFF", "SIGN_IN", "TOO_MANY_REQUESTS", "ACTIVE_REQUEST", "DAILY_LIMIT", "WORKING_INVALID"].every((c) => !settlesRequestId(c)));
}

// ---- 8. the source ----
const files = {
  page: source("app/seller/image-studio/page.tsx"), route: source("app/api/seller/image-studio/cutout/route.ts"),
  shared: source("lib/imageStudio/shared.ts"), server: source("lib/imageStudio/server.ts"), provider: source("lib/imageStudio/cutoutProvider.ts"),
};
const bare = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "");
const all = Object.entries(files).map(([name, s]) => [name, bare(s)] as const);
const imports = (s: string) => [...s.matchAll(/from "([^"]+)"/g)].map((m) => m[1]).sort();
{
  const service = /photoroom|gemini|genai|vertex|remove\.?bg|leonardo|bria|birefnet|openai|replicate|https?:\/\/|api[_-]?key|@\/lib\/ai/i;
  const hits = all.filter(([, s]) => service.test(s)).map(([n, s]) => `${n}: ${s.match(service)?.[0]}`);
  check("S1 no real image service, web address or API key in any studio file", hits.length === 0, hits.join());
  check("S2 the provider imports only sharp and has no way to make a network call",
    imports(files.provider).join() === "sharp" && !/\b(fetch|XMLHttpRequest|WebSocket|http|https|net|tls|axios|require|import\()\b/.test(bare(files.provider).replace('from "sharp"', "")));
  const server = bare(files.server);
  check("S3 the server makes no network call of its own, calls the provider in one place and has no retry",
    !/\bfetch\(/.test(server) && server.split(".cutout(").length === 2 && !/retry|retries|attempt/i.test(server));
  check("S4 the route passes nothing but the request, so no request can choose a provider, time or limit",
    /return handleStatus\(request\);/.test(files.route) && /return handleCutout\(request\);/.test(files.route) && imports(files.route).join() === "@/lib/imageStudio/server");
  const vars = [...new Set(all.flatMap(([, s]) => [...s.matchAll(/\b(?:process\.)?env\.([A-Z_]+)/g)].map((m) => m[1])))].sort();
  check("S5 the only settings read are the local-test checks: no key or other secret",
    vars.join() === "FIREBASE_AUTH_EMULATOR_HOST,FIRESTORE_EMULATOR_HOST,GCLOUD_PROJECT,IMAGE_STUDIO_TEST_PROVIDER,NEXT_PUBLIC_FIREBASE_PROJECT_ID,NEXT_PUBLIC_VERCEL_ENV,VERCEL,VERCEL_ENV", vars.join());
  const collections = [...new Set(all.flatMap(([, s]) => [...s.matchAll(/collection\("([^"]+)"\)/g)].map((m) => m[1])))].sort();
  const writes = /firebase\/(storage|firestore)|getAdminBucket|uploadBytes|getStorage|products?\/|create-product|update-product|localStorage|sessionStorage|indexedDB|document\.cookie|sendBeacon|caches\./;
  check("S6 no Storage or product access and no browser storage; the server uses only its own three collections",
    collections.join() === "imageStudioControl,imageStudioRequests,imageStudioUsage" && all.every(([, s]) => !writes.test(s)), collections.join());
  const logs = all.flatMap(([, s]) => [...s.matchAll(/console\.\w+\(.*$/gm)].map((m) => m[0]));
  check("S7 one log line, with only the request ID, a fixed code and the time taken; the page logs nothing",
    logs.join() === 'console.info("image-studio", JSON.stringify({ requestId, code, ms: Date.now() - startedAt }));' && !/console\./.test(files.page), logs.join());
}
{
  const page = bare(files.page);
  check("S8 the page never uses the photo's name or declared type", !/\bfile\.(name|type|lastModified)\b/.test(page));
  check("S9 images can only be made in one place: every object URL is made and tracked by the session",
    page.split("URL.createObjectURL(").length === 2 && page.includes("this.urls.add(url)") && page.includes("for (const url of this.urls) URL.revokeObjectURL(url)"));
  check("S10 clearing stops unfinished work, overwrites the pixels and drops the photo, mask and request ID; canvases and decoded images are always freed",
    ["this.controller.abort();", "this.working?.pixels.data.fill(0);", "this.working?.jpeg.fill(0);", "this.mask?.fill(0);", "this.working = null;", "this.mask = null;", "this.requestId = null;"].every((t) => page.includes(t)) &&
    page.split("canvas.width = 0;").length === 2 && page.split("bitmap.close();").length === 3 && page.split("createImageBitmap(").length === 3 && page.split('createElement("canvas")').length === 2);
  check("S11 everything is cleared when the photo is removed or replaced, the seller finishes, or the page is closed or left",
    page.split("onClick={reset}").length === 3 && /function choosePhoto\(file: File\) \{\s*reset\(\);/.test(page) && page.includes('window.addEventListener("pagehide", reset)') &&
    /removeEventListener\("pagehide", reset\);\s*session\.clear\(\);/.test(page));
  check("S12 no layout starts selected, and downloads only happen when the seller clicks a result's own link",
    page.includes("useState<LayoutId[]>([])") && !/\.click\(\)/.test(page) && page.split("download={").length === 2);
  const ask = page.slice(page.indexOf("async function requestMask"), page.indexOf("export default function"));
  check("S19 the page drops a request ID in three places only: clearing everything, an answer that proves what happened, and once a whole mask for this photo has arrived",
    page.split("requestId = null;").length === 4 && ask.includes("if (settlesRequestId(code)) session.requestId = null;") &&
    ask.indexOf("SOURCE_DIGEST_HEADER) !== digest") < ask.indexOf("response.arrayBuffer()") && ask.indexOf("response.arrayBuffer()") < ask.lastIndexOf("session.requestId = null;"));
  const said = files.page.replace(/\s+/g, " ");
  check("S13 the page says it's a test: fake outline, made-up photos only, no outside service, nothing saved or added to a product",
    ["Test only: don&apos;t use these images for a product", "The outline is fake", "doesn&apos;t follow your product", "Use made-up test photos only", "No outside image service or AI is used", "Nothing is saved or added to a product"].every((t) => said.includes(t)));
  check("S14 no filters, shadows, blending modes or text are drawn", !/\.filter\s*=|shadow(Blur|Color|Offset)|globalComposite|globalAlpha|fillText|strokeText/.test(page));
}
{
  const layout = source("app/seller/layout.js");
  const segments = layout.match(/SELLER_ROUTE_SEGMENTS = new Set\(\[([\s\S]*?)\]\)/)?.[1] ?? "";
  check("S15 the page uses the seller login check, and its menu link only shows with the local emulators",
    segments.includes('"image-studio"') && layout.split("/seller/image-studio").length === 2 &&
    /process\.env\.NEXT_PUBLIC_USE_FIREBASE_EMULATORS === "true"\s*\? \[\{ href: "\/seller\/image-studio"/.test(layout));
  const example = source(".env.example");
  check("S16 .env.example leaves the test setting commented out and adds no service key", /^# IMAGE_STUDIO_TEST_PROVIDER=fake$/m.test(example) && !/^IMAGE_STUDIO/m.test(example) && !/PHOTOROOM|REMOVE_BG/i.test(example));
  const rules = source("firestore.rules") + source("storage.rules");
  check("S17 the Firebase rules don't mention the studio, so its collections stay closed to browsers", !/imageStudio|image-studio/.test(rules));
  const mine = suites.filter((s: { name: string }) => s.name.startsWith("image-studio"));
  check("S18 both suites are registered, and only the API one uses emulators, with a demo project",
    mine.length === 2 && mine[0].emulators === "" && path.join(root, mine[0].file) === fileURLToPath(import.meta.url) &&
    mine[1].file === "scripts/test/image-studio/route.mts" && mine[1].project.startsWith("demo-"));
}

console.log(`\n${pass}/${pass + fail} image studio rule checks passed`);
process.exit(fail === 0 ? 0 : 1);
