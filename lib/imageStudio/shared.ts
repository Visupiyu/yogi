// ==========================================
// YOMICO Marketplace
// lib/imageStudio/shared.ts
// ==========================================
//
// Product Image Studio, Stage 1A (TEST ONLY): the rules the browser and the
// server share.
//
// The studio never redraws a product. A cutout provider returns only a MASK
// (how much of each pixel is product), and composeLayout() places the working
// image's own pixels on a plain background:
//
//   mask 255    -> exactly the working image's pixel
//   mask 0      -> exactly the background
//   in between  -> a blend of those two, for soft edges
//
// There is no recolouring, lighting, sharpening, shadow or enlargement.
//
// Files are judged by their bytes, never by their name or declared type.
//
// Pure: no DOM, Firebase, storage, logging or network. Safe for the browser,
// the server and plain-Node tests.

const MB = 1024 * 1024;

/** The photo the seller picks. It never leaves the browser. */
export const MAX_INPUT_BYTES = 15 * MB;
export const MAX_INPUT_PIXELS = 40_000_000;
/** The resized, metadata-free JPEG made from it, which is sent to the API. */
export const MAX_WORKING_BYTES = 3.5 * MB;
export const MAX_WORKING_SIDE = 2000;
export const MIN_WORKING_SIDE = 64;
export const MAX_MASK_BYTES = 4 * MB;
/** Each finished image. */
export const MAX_OUTPUT_BYTES = 5 * MB;
export const MAX_OUTPUT_SIDE = 2000;

export const MAX_SELLER_CUTOUTS_PER_DAY = 5;
export const MAX_SELLER_CUTOUTS_PER_MONTH = 50;
export const MAX_TOTAL_CUTOUTS_PER_MONTH = 1000;

export const CUTOUT_API_PATH = "/api/seller/image-studio/cutout";
/** A new random UUID for each cutout; the server runs each one at most once. */
export const REQUEST_ID_HEADER = "x-image-studio-request-id";
/** SHA-256 of the working copy the returned mask belongs to. */
export const SOURCE_DIGEST_HEADER = "x-image-studio-source-digest";

export function isRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

// ------------------------------------------
// Errors: fixed codes and messages only
// ------------------------------------------

/** Everything that can be refused. Messages never include the seller's data. */
export const STUDIO_ERRORS = {
  // Access
  FEATURE_OFF: { status: 503, message: "Image Studio is switched off." },
  SIGN_IN: { status: 401, message: "Please sign in to use Image Studio." },
  SELLER_REQUIRED: { status: 403, message: "Image Studio needs one valid seller account." },
  SELLER_NOT_APPROVED: { status: 403, message: "Image Studio is for approved sellers only." },
  KYC_NOT_APPROVED: { status: 403, message: "Image Studio is for sellers with approved KYC only." },
  NOT_IN_TRIAL: { status: 403, message: "Image Studio isn't available for your account." },
  // Limits
  TOO_MANY_REQUESTS: { status: 429, message: "Too many requests. Please wait a few minutes and try again." },
  DAILY_LIMIT: { status: 429, message: "You've used all of today's test cutouts." },
  MONTHLY_LIMIT: { status: 429, message: "You've used all of this month's test cutouts." },
  TOTAL_LIMIT: { status: 429, message: "Image Studio has reached its limit for this month." },
  REQUEST_ID: { status: 400, message: "This request isn't valid. Please try again." },
  DUPLICATE_REQUEST: { status: 409, message: "This request was already used, so it wasn't processed again. Its result isn't saved. A new try uses another test cutout." },
  ACTIVE_REQUEST: { status: 409, message: "Another cutout is still being processed. Please wait about 2 minutes and try again." },
  // The photo
  FILE_TOO_LARGE: { status: 413, message: "This photo is too large. Choose one up to 15 MB." },
  TOO_MANY_PIXELS: { status: 422, message: "This photo has too many pixels. Choose one up to 40 megapixels." },
  TOO_SMALL: { status: 422, message: "This photo is too small or too narrow. Choose a larger one." },
  IMAGE_TYPE: { status: 415, message: "This isn't a JPEG, PNG or WebP photo. The file's contents are checked, not just its name." },
  IMAGE_DAMAGED: { status: 422, message: "This photo is damaged or incomplete. Choose another one." },
  IMAGE_ANIMATED: { status: 422, message: "Animated images aren't supported. Choose a still photo." },
  IMAGE_TRANSPARENT: { status: 422, message: "This photo has transparent areas. Choose one with a solid background." },
  IMAGE_ORIENTATION: { status: 422, message: "We couldn't read which way up this photo is. Choose another one." },
  BROWSER_UNSUITABLE: { status: 422, message: "This browser changes image colours or doesn't support the tools Image Studio needs. Try the latest Chrome." },
  // The working copy
  WORKING_TOO_LARGE: { status: 413, message: "The prepared photo is too large." },
  WORKING_INVALID: { status: 422, message: "The prepared photo isn't valid. Please choose the photo again." },
  // The mask
  MASK_FORMAT: { status: 502, message: "The outline couldn't be used, so no images were made." },
  MASK_SIZE: { status: 502, message: "The outline is the wrong size for this photo, so no images were made." },
  MASK_MISALIGNED: { status: 502, message: "The outline doesn't line up with this photo, so no images were made." },
  MASK_EMPTY: { status: 422, message: "No product was found, so no images were made." },
  MASK_FULL: { status: 422, message: "The background couldn't be separated from the product, so no images were made." },
  MASK_TOUCHES_EDGE: { status: 422, message: "The outline reaches the edge of the photo, so part of the product may be missing. No images were made." },
  MASK_UNCLEAR: { status: 422, message: "The outline isn't clear enough to use safely, so no images were made." },
  // Processing
  NOT_STARTED: { status: 503, message: "Processing didn't start, so no test cutout was used. Please try again." },
  TIMED_OUT: { status: 504, message: "Processing took too long. It may have finished, so this still counts as a test cutout. Please wait about 2 minutes before you try again." },
  OUTCOME_UNKNOWN: { status: 502, message: "We can't confirm whether processing finished, so this still counts as a test cutout. Please wait about 2 minutes before you try again." },
  OUTPUT_FAILED: { status: 422, message: "An image couldn't be made within the size limit. Choose another photo." },
  UNAVAILABLE: { status: 503, message: "Image Studio isn't available right now. Please try again later." },
} as const;
export type StudioErrorCode = keyof typeof STUDIO_ERRORS;

/** A refusal. It carries a code from the list above and nothing else. */
export class StudioError extends Error {
  readonly code: StudioErrorCode;
  constructor(code: StudioErrorCode) {
    super(code);
    this.name = "StudioError";
    this.code = code;
  }
}

const SETTLED_CODES: ReadonlySet<unknown> = new Set<StudioErrorCode>([
  "DUPLICATE_REQUEST", // the ID was already used
  "NOT_STARTED", // processing didn't start, and the cutout was given back
  // Processing finished, but its mask was refused.
  "MASK_FORMAT",
  "MASK_SIZE",
  "MASK_MISALIGNED",
  "MASK_EMPTY",
  "MASK_FULL",
  "MASK_TOUCHES_EDGE",
  "MASK_UNCLEAR",
]);

/**
 * Whether a refusal proves what happened to its request ID. Only then may the
 * next try use a new ID, and so another cutout. Otherwise the same ID must be
 * sent again: if it was used, the server refuses it and nothing more is counted.
 *
 * Timeouts, unknown outcomes and "unavailable" prove nothing. Neither do
 * refusals made before the ID is checked (sign-in, access, rate limits, the
 * photo): the same ID may already have been used by an earlier try whose
 * answer was lost. Keeping an unused ID does no harm.
 */
export function settlesRequestId(code: unknown): boolean {
  return SETTLED_CODES.has(code);
}

/** The message for a code from the server, or a general one for anything else. */
export function studioErrorMessage(code: unknown): string {
  return typeof code === "string" && Object.hasOwn(STUDIO_ERRORS, code)
    ? STUDIO_ERRORS[code as StudioErrorCode].message
    : STUDIO_ERRORS.UNAVAILABLE.message;
}

// ------------------------------------------
// Reading image files
// ------------------------------------------

export type ImageInfo = {
  kind: "jpeg" | "png" | "webp";
  /** As stored in the file, before any EXIF rotation. */
  width: number;
  height: number;
  /** EXIF orientation, 1 (upright) to 8. 5 to 8 swap width and height. */
  orientation: number;
  animated: boolean;
  /** EXIF, XMP, IPTC, comments, colour profiles or extra data after the image. */
  hasMetadata: boolean;
  /** PNG only: an 8-bit, greyscale file with no alpha. */
  isGrey8Png: boolean;
};

const u16 = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1];
const u32 = (b: Uint8Array, i: number) => u16(b, i) * 65536 + u16(b, i + 2);
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32le = (b: Uint8Array, i: number) => u24le(b, i) + b[i + 3] * 16777216;
const ascii = (b: Uint8Array, start: number, length: number) =>
  String.fromCharCode(...b.subarray(start, start + length));

/** The orientation in a TIFF block (the body of EXIF data), or 1. */
function tiffOrientation(t: Uint8Array): number {
  if (t.length < 14) return 1;
  const little = ascii(t, 0, 2) === "II";
  if (!little && ascii(t, 0, 2) !== "MM") return 1;
  const r16 = (i: number) => (little ? t[i] | (t[i + 1] << 8) : u16(t, i));
  const r32 = (i: number) => (little ? u32le(t, i) : u32(t, i));
  const ifd = r32(4);
  if (r16(2) !== 42 || ifd + 2 > t.length) return 1;
  const entries = r16(ifd);
  for (let n = 0; n < entries; n++) {
    const entry = ifd + 2 + n * 12;
    if (entry + 12 > t.length) return 1;
    if (r16(entry) !== 0x0112) continue;
    const value = r16(entry + 8);
    return r16(entry + 2) === 3 && value >= 1 && value <= 8 ? value : 1;
  }
  return 1;
}

/** From the 0xFF of its marker up to `end`; a scan includes its image data. */
type JpegSegment = { marker: number; start: number; body: number; end: number };

/** Every segment from SOI to EOI, or null when the structure is broken or cut short. */
function jpegSegments(b: Uint8Array): { segments: JpegSegment[]; end: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const segments: JpegSegment[] = [];
  let pos = 2;
  for (;;) {
    const start = pos;
    if (b[pos] !== 0xff) return null;
    while (b[pos] === 0xff) pos++;
    if (pos >= b.length) return null;
    const marker = b[pos++];
    if (marker === 0xd9) return { segments, end: pos };
    // Not allowed here: stuffed bytes, TEM, restart markers, a second SOI.
    if (marker < 0xc0 || (marker >= 0xd0 && marker <= 0xd8)) return null;
    if (pos + 2 > b.length) return null;
    const length = u16(b, pos);
    let end = pos + length;
    if (length < 2 || end > b.length) return null;
    if (marker === 0xda) {
      // Image data runs to the next real marker.
      for (;;) {
        end = b.indexOf(0xff, end);
        if (end < 0 || end + 1 >= b.length) return null;
        const next = b[end + 1];
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7)) end += 2;
        else if (next === 0xff) end += 1;
        else break;
      }
    }
    segments.push({ marker, start, body: pos + 2, end });
    pos = end;
  }
}

/** Needed to decode the image: everything except metadata. */
function isJpegImageSegment(b: Uint8Array, { marker, body, end }: JpegSegment): boolean {
  if (marker === 0xfe) return false; // comment
  if (marker < 0xe0 || marker > 0xef) return true;
  // A plain JFIF header (no thumbnail), and Adobe's colour-transform flag.
  if (marker === 0xe0) return end - body === 14 && ascii(b, body, 5) === "JFIF\0";
  return marker === 0xee && end - body === 12 && ascii(b, body, 5) === "Adobe";
}

function inspectJpeg(b: Uint8Array): ImageInfo | null {
  const parsed = jpegSegments(b);
  if (!parsed) return null;
  const frames = parsed.segments.filter(
    ({ marker: m }) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc
  );
  const firstScan = parsed.segments.findIndex(({ marker }) => marker === 0xda);
  if (frames.length !== 1 || firstScan < parsed.segments.indexOf(frames[0])) return null;
  const frame = frames[0];
  if (frame.end - frame.body < 6) return null;
  const exif = parsed.segments.find(
    ({ marker, body, end }) => marker === 0xe1 && end - body > 6 && ascii(b, body, 6) === "Exif\0\0"
  );
  return {
    kind: "jpeg",
    height: u16(b, frame.body + 1),
    width: u16(b, frame.body + 3),
    orientation: exif ? tiffOrientation(b.subarray(exif.body + 6, exif.end)) : 1,
    animated: false,
    hasMetadata: parsed.end !== b.length || parsed.segments.some((s) => !isJpegImageSegment(b, s)),
    isGrey8Png: false,
  };
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_METADATA = new Set(["eXIf", "tEXt", "zTXt", "iTXt", "tIME", "iCCP"]);

function inspectPng(b: Uint8Array): ImageInfo | null {
  let info: ImageInfo | null = null;
  let hasData = false;
  let pos = PNG_SIGNATURE.length;
  for (;;) {
    if (pos + 12 > b.length) return null;
    const length = u32(b, pos);
    const type = ascii(b, pos + 4, 4);
    const body = pos + 8;
    const end = body + length + 4; // the chunk's checksum follows its data
    if (end > b.length) return null;
    if (!info) {
      if (type !== "IHDR" || length !== 13) return null;
      info = {
        kind: "png",
        width: u32(b, body),
        height: u32(b, body + 4),
        orientation: 1,
        animated: false,
        hasMetadata: false,
        isGrey8Png: b[body + 8] === 8 && b[body + 9] === 0,
      };
    } else if (type === "IHDR") {
      return null;
    }
    if (type === "IDAT") hasData = true;
    if (type === "acTL" || type === "fcTL" || type === "fdAT") info.animated = true;
    if (type === "tRNS") info.isGrey8Png = false;
    if (PNG_METADATA.has(type)) info.hasMetadata = true;
    if (type === "eXIf") info.orientation = tiffOrientation(b.subarray(body, body + length));
    if (type === "IEND") {
      if (!hasData || length !== 0) return null;
      if (end !== b.length) info.hasMetadata = true;
      return info;
    }
    pos = end;
  }
}

function inspectWebp(b: Uint8Array): ImageInfo | null {
  const fileEnd = u32le(b, 4) + 8;
  if (fileEnd > b.length || fileEnd < 20) return null;
  let canvas: [number, number] | null = null;
  let image: [number, number] | null = null;
  let animated = false;
  let hasMetadata = fileEnd !== b.length;
  let orientation = 1;
  let pos = 12;
  while (pos < fileEnd) {
    if (pos + 8 > fileEnd) return null;
    const type = ascii(b, pos, 4);
    const length = u32le(b, pos + 4);
    const body = pos + 8;
    const end = body + length;
    if (end > fileEnd) return null;
    if (type === "VP8X") {
      if (pos !== 12 || length < 10) return null;
      if (b[body] & 0x02) animated = true;
      canvas = [u24le(b, body + 4) + 1, u24le(b, body + 7) + 1];
    } else if (type === "ANIM" || type === "ANMF") {
      animated = true;
    } else if (type === "VP8 ") {
      const keyFrame = length >= 10 && (b[body] & 1) === 0;
      if (image || !keyFrame || b[body + 3] !== 0x9d || b[body + 4] !== 0x01 || b[body + 5] !== 0x2a) return null;
      image = [(b[body + 6] | (b[body + 7] << 8)) & 0x3fff, (b[body + 8] | (b[body + 9] << 8)) & 0x3fff];
    } else if (type === "VP8L") {
      if (image || length < 5 || b[body] !== 0x2f) return null;
      const bits = u32le(b, body + 1);
      image = [(bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1];
    } else if (type === "EXIF" || type === "XMP " || type === "ICCP") {
      hasMetadata = true;
      if (type === "EXIF") {
        const prefixed = length > 6 && ascii(b, body, 6) === "Exif\0\0";
        orientation = tiffOrientation(b.subarray(body + (prefixed ? 6 : 0), end));
      }
    }
    pos = end + (length % 2); // chunks are padded to an even length
  }
  if (!canvas && !image) return null;
  if (!animated && (!image || (canvas && (canvas[0] !== image[0] || canvas[1] !== image[1])))) return null;
  const [width, height] = (canvas ?? image)!;
  return { kind: "webp", width, height, orientation, animated, hasMetadata, isGrey8Png: false };
}

/**
 * What a file really is, from its bytes. Throws IMAGE_TYPE when it isn't a
 * JPEG, PNG or WebP, and IMAGE_DAMAGED when its structure is broken or cut
 * short. This reads structure only: decoding the pixels is a separate check.
 */
export function inspectImage(bytes: Uint8Array): ImageInfo {
  let info: ImageInfo | null;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) info = inspectJpeg(bytes);
  else if (bytes.length >= 8 && PNG_SIGNATURE.every((v, i) => bytes[i] === v)) info = inspectPng(bytes);
  else if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") info = inspectWebp(bytes);
  else throw new StudioError("IMAGE_TYPE");
  if (!info || info.width < 1 || info.height < 1) throw new StudioError("IMAGE_DAMAGED");
  return info;
}

/** Checks the photo the seller picked, before it is decoded. */
export function checkInputImage(bytes: Uint8Array): ImageInfo {
  if (bytes.length > MAX_INPUT_BYTES) throw new StudioError("FILE_TOO_LARGE");
  const info = inspectImage(bytes);
  if (info.animated) throw new StudioError("IMAGE_ANIMATED");
  if (info.width * info.height > MAX_INPUT_PIXELS) throw new StudioError("TOO_MANY_PIXELS");
  return info;
}

/**
 * Whether a decoded photo has the size its file says, after any EXIF rotation.
 * JPEG rotation must have been applied. Browsers differ for PNG and WebP, so
 * either is fine there: the working image is whatever was decoded, upright.
 */
export function decodedSizeMatches(info: ImageInfo, width: number, height: number): boolean {
  const asStored = width === info.width && height === info.height;
  if (info.orientation < 5) return asStored;
  const rotated = width === info.height && height === info.width;
  return info.kind === "jpeg" ? rotated : rotated || asStored;
}

/** The working size: the same shape within `max` on the longest side, never enlarged. */
export function workingSize(width: number, height: number, max = MAX_WORKING_SIDE): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height));
  const size = { width: Math.round(width * scale), height: Math.round(height * scale) };
  if (Math.min(size.width, size.height) < MIN_WORKING_SIDE) throw new StudioError("TOO_SMALL");
  return size;
}

/**
 * The same JPEG image data without any metadata. Some browsers add EXIF to the
 * JPEGs they make, so this runs on every JPEG the studio makes.
 */
export function stripJpegMetadata(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const parsed = jpegSegments(bytes);
  if (!parsed) throw new StudioError("IMAGE_DAMAGED");
  const parts = [
    bytes.subarray(0, 2),
    ...parsed.segments.filter((s) => isJpegImageSegment(bytes, s)).map((s) => bytes.subarray(s.start, s.end)),
    bytes.subarray(parsed.end - 2, parsed.end),
  ];
  const clean = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    clean.set(part, offset);
    offset += part.length;
  }
  return clean;
}

/**
 * Checks the working copy: a JPEG within the limits, upright and free of
 * metadata. The browser checks it before sending and the server checks it
 * again. A rotation flag is refused, not applied: applying it on one side only
 * would put the mask out of line.
 */
export function checkWorkingCopy(bytes: Uint8Array): ImageInfo {
  if (bytes.length > MAX_WORKING_BYTES) throw new StudioError("WORKING_TOO_LARGE");
  const info = inspectImage(bytes);
  if (info.kind !== "jpeg") throw new StudioError("IMAGE_TYPE");
  if (
    info.hasMetadata ||
    info.orientation !== 1 ||
    Math.max(info.width, info.height) > MAX_WORKING_SIDE ||
    Math.min(info.width, info.height) < MIN_WORKING_SIDE
  ) {
    throw new StudioError("WORKING_INVALID");
  }
  return info;
}

// ------------------------------------------
// Masks
// ------------------------------------------

/** Checks a mask file before it is decoded: an 8-bit grey PNG of exactly this size. */
export function checkMaskFile(bytes: Uint8Array, width: number, height: number): void {
  if (bytes.length > MAX_MASK_BYTES) throw new StudioError("MASK_FORMAT");
  let info: ImageInfo;
  try {
    info = inspectImage(bytes);
  } catch {
    throw new StudioError("MASK_FORMAT");
  }
  if (!info.isGrey8Png || info.animated || info.hasMetadata || info.orientation !== 1) throw new StudioError("MASK_FORMAT");
  if (info.width !== width || info.height !== height) throw new StudioError("MASK_SIZE");
}

/**
 * Refuses a mask that can't give a safe cutout. These checks read the mask
 * alone, so they can't tell that a believable outline misses part of the
 * product or is slightly out of place: the seller must compare each result
 * with the original.
 */
export function checkMaskPixels(mask: Uint8Array | Uint8ClampedArray, width: number, height: number): void {
  const total = width * height;
  if (mask.length !== total) throw new StudioError("MASK_SIZE");

  let product = 0; // at least half product
  let solid = 0; // certainly product
  let partial = 0; // neither certain
  let rowChanges = 0; // product/background changes, left to right
  let columnChanges = 0; // and top to bottom
  let touchesEdge = false;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      const value = mask[i];
      const isProduct = value >= 128;
      if (isProduct) {
        product++;
        if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touchesEdge = true;
      }
      if (value >= 250) solid++;
      else if (value > 0) partial++;
      if (x > 0 && mask[i - 1] >= 128 !== isProduct) rowChanges++;
      if (y > 0 && mask[i - width] >= 128 !== isProduct) columnChanges++;
    }
  }

  if (product < total * 0.01) throw new StudioError("MASK_EMPTY");
  if (product > total * 0.95) throw new StudioError("MASK_FULL");
  if (touchesEdge) throw new StudioError("MASK_TOUCHES_EDGE");
  // A real outline is mostly certain, and doesn't flicker like noise.
  const maxChanges = (length: number) => Math.max(8, Math.min(64, length / 8));
  if (
    partial > total * 0.25 ||
    solid < product * 0.5 ||
    rowChanges > height * maxChanges(width) ||
    columnChanges > width * maxChanges(height)
  ) {
    throw new StudioError("MASK_UNCLEAR");
  }
}

// ------------------------------------------
// Layouts
// ------------------------------------------

export type LayoutId = "white-square" | "grey-square" | "neutral-portrait" | "close-square";

export type Layout = {
  id: LayoutId;
  label: string;
  /** Width to height, in whole numbers. */
  ratio: readonly [number, number];
  /** How much of the frame's width or height the product may fill. */
  fill: number;
  background: readonly [number, number, number];
};

export const LAYOUTS: readonly Layout[] = [
  { id: "white-square", label: "White square", ratio: [1, 1], fill: 0.8, background: [255, 255, 255] },
  { id: "grey-square", label: "Light-grey square", ratio: [1, 1], fill: 0.8, background: [242, 242, 242] },
  { id: "neutral-portrait", label: "Soft neutral portrait (4:5)", ratio: [4, 5], fill: 0.8, background: [245, 240, 232] },
  // Closer framing only: the whole cutout always stays in the picture.
  { id: "close-square", label: "Closer square crop", ratio: [1, 1], fill: 0.94, background: [255, 255, 255] },
];

/** RGBA pixels, four bytes each. */
export type Pixels = { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> };

/** The smallest box that holds every pixel the mask keeps, even faint ones. */
export function maskBounds(mask: Uint8Array | Uint8ClampedArray, width: number, height: number) {
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      if (mask[i] === 0) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      bottom = y;
    }
  }
  if (right < 0) throw new StudioError("MASK_EMPTY");
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

/**
 * One layout: ONE separate picture of the product, at the working image's own
 * scale. The mask is checked here too, so no picture can be made from one that
 * wasn't. A picture larger than outputSize() is then scaled down evenly.
 */
export function composeLayout(source: Pixels, mask: Uint8Array | Uint8ClampedArray, layout: Layout): Pixels {
  if (source.data.length !== source.width * source.height * 4) throw new StudioError("WORKING_INVALID");
  checkMaskPixels(mask, source.width, source.height);
  const box = maskBounds(mask, source.width, source.height);
  const [ratioWidth, ratioHeight] = layout.ratio;
  // Whole multiples of the ratio, so the shape is exact.
  const unit = Math.ceil(Math.max(box.width / layout.fill / ratioWidth, box.height / layout.fill / ratioHeight));
  const width = unit * ratioWidth;
  const height = unit * ratioHeight;
  const offsetX = Math.floor((width - box.width) / 2);
  const offsetY = Math.floor((height - box.height) / 2);

  const data = new Uint8ClampedArray(width * height * 4);
  const [red, green, blue] = layout.background;
  for (let i = 0; i < data.length; i += 4) {
    data[i] = red;
    data[i + 1] = green;
    data[i + 2] = blue;
    data[i + 3] = 255;
  }
  for (let y = 0; y < box.height; y++) {
    let from = (box.top + y) * source.width + box.left;
    let to = ((offsetY + y) * width + offsetX) * 4;
    for (let x = 0; x < box.width; x++, from++, to += 4) {
      const alpha = mask[from];
      if (alpha === 0) continue;
      for (let channel = 0; channel < 3; channel++) {
        data[to + channel] = Math.round(
          (source.data[from * 4 + channel] * alpha + data[to + channel] * (255 - alpha)) / 255
        );
      }
    }
  }
  return { width, height, data };
}

/** The finished size of a composed layout: exactly its shape, at most 2,000 px, never enlarged. */
export function outputSize(composed: { width: number }, layout: Layout): { width: number; height: number } {
  const [ratioWidth, ratioHeight] = layout.ratio;
  const unit = Math.min(composed.width / ratioWidth, Math.floor(MAX_OUTPUT_SIDE / Math.max(ratioWidth, ratioHeight)));
  return { width: unit * ratioWidth, height: unit * ratioHeight };
}

/** Never includes the original file's name. "TEST" because Stage 1A outlines are fake. */
export function outputFileName(layout: Layout): string {
  return `yomico-TEST-${layout.id}.jpg`;
}
