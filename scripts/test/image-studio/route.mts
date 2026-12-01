/*
 * LOCAL-ONLY emulator test — Product Image Studio, Stage 1A
 * (app/api/seller/image-studio/cutout, lib/imageStudio/server.ts).
 *
 * Firestore + Storage EMULATORS only. Every provider answer is fake, and any
 * request that isn't to this computer is blocked and counted.
 *
 * Proves: the studio is off, before reading anything, outside a local emulator
 * test; sign-in, one seller record, Approved status AND recorded Approved KYC,
 * the control document and the trial list are each enforced, again when a
 * cutout is reserved; bad files never reach the provider or use a cutout; the
 * provider gets only a clean copy; masks that are misaligned, the wrong size or
 * format, empty or suspicious are refused; daily, monthly and total limits,
 * one active request and one use per request ID hold under simultaneous
 * requests; locks expire safely; unclear results stay counted; there is no
 * retry; logs hold no private data; Storage and every other collection are
 * unchanged.
 *
 * Run: npm test -- image-studio
 */
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";

if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_STORAGE_EMULATOR_HOST) {
  console.error("REFUSING TO RUN: the Firestore and Storage emulators must be running (firebase emulators:exec --only firestore,storage).");
  process.exit(2);
}

const PROJECT_ID = "demo-yomico-image-studio";
{
  // A throwaway key made for this run. The Admin SDK needs one for the Storage emulator.
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  process.env.FIREBASE_SERVICE_ACCOUNT_KEY = JSON.stringify({
    type: "service_account", project_id: PROJECT_ID, private_key_id: "test-key-id", private_key: privateKey,
    client_email: `test@${PROJECT_ID}.iam.gserviceaccount.com`, client_id: "000000000000000000000",
    token_uri: "https://oauth2.googleapis.com/token",
  });
}
process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.IMAGE_STUDIO_TEST_PROVIDER = "fake";
// Sign-in lookups are answered below and never reach this address.
process.env.FIREBASE_AUTH_EMULATOR_HOST = "127.0.0.1:1";
for (const key of ["VERCEL", "VERCEL_ENV", "NEXT_PUBLIC_VERCEL_ENV", "NEXT_PUBLIC_FIREBASE_PROJECT_ID", "GEMINI_API_KEY"]) delete process.env[key];

// ---- nothing may leave this computer ----
const outside: string[] = [];
let signInLookups = 0;
const isLocal = (host: string) => /^(127\.0\.0\.1|localhost|\[?::1\]?)$/.test(host);
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  if (url.includes("identitytoolkit") && url.includes("accounts:lookup")) {
    signInLookups++;
    let idToken = "";
    try { idToken = JSON.parse(String(init?.body ?? "{}")).idToken ?? ""; } catch {}
    const parts = idToken.split(":");
    if (parts[0] !== "test" || !parts[1]) return new Response("{}", { status: 400 });
    return new Response(JSON.stringify({ users: [{ localId: parts[1], email: `${parts[1]}@example.com`, emailVerified: true }] }), { status: 200 });
  }
  if (!isLocal(new URL(url).hostname)) { outside.push(url); throw new Error("blocked"); }
  return realFetch(input, init);
}) as typeof fetch;
type Call = (...args: unknown[]) => unknown;
for (const mod of [http, https] as unknown as Record<"request" | "get", Call>[]) {
  for (const method of ["request", "get"] as const) {
    const real = mod[method];
    mod[method] = function (this: unknown, ...args: unknown[]) {
      const first = args[0];
      const options: { hostname?: unknown; host?: unknown } = typeof first === "string" || first instanceof URL ? new URL(String(first)) : first ?? {};
      const host = String(options.hostname ?? options.host ?? "localhost").split(":")[0];
      if (!isLocal(host)) { outside.push(host); throw new Error("blocked"); }
      return real.apply(this, args);
    };
  }
}

// ---- every log line, to check for private data ----
const logged: string[] = [];
const realLog = console.log;
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
  console[level] = (...args: unknown[]) => {
    logged.push(args.map((a) => (a instanceof Error ? `${a.name} ${a.message} ${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
}

const sharp = (await import("sharp")).default;
const { getAdminDb, getAdminBucket } = await import("../../../lib/firebaseAdmin.ts");
const { GET, POST } = await import("../../../app/api/seller/image-studio/cutout/route.ts");
const { handleCutout, handleStatus, finishCutout, reserveCutout, periodsAt, trialSellers, hasApprovedKyc, LOCK_MS, PROVIDER_TIMEOUT_MS } =
  await import("../../../lib/imageStudio/server.ts");
const { CutoutNotStartedError, fakeCutoutProvider, fakeMaskPixels } = await import("../../../lib/imageStudio/cutoutProvider.ts");
const { STUDIO_ERRORS, REQUEST_ID_HEADER, SOURCE_DIGEST_HEADER, MAX_WORKING_BYTES, StudioError, checkMaskPixels, inspectImage } =
  await import("../../../lib/imageStudio/shared.ts");
type Provider = typeof fakeCutoutProvider;
type Input = Parameters<Provider["cutout"]>[0];
type Result = Awaited<ReturnType<Provider["cutout"]>>;

const db = getAdminDb();
const results: { name: string; pass: boolean }[] = [];
function record(name: string, pass: boolean, detail = "") {
  results.push({ name, pass });
  realLog(`${pass ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

// ---- fixtures ----
const bytes = (b: Uint8Array) => new Uint8Array(b);
const join = (...parts: Uint8Array[]) => new Uint8Array(Buffer.concat(parts));
const picture = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: { r: 200, g: 60, b: 20 } } });
const W = 160, H = 120;
const JPEG = bytes(await picture(W, H).jpeg().toBuffer());
const PNG = bytes(await picture(W, H).png().toBuffer());
const frames = Buffer.alloc(32 * 64 * 3, 10).fill(240, 32 * 32 * 3);
const ANIMATED = bytes(await sharp(frames, { raw: { width: 32, height: 64, channels: 3, pageHeight: 32 } }).webp({ loop: 0, delay: [100, 100] }).toBuffer());
const sha = (b: Uint8Array) => crypto.createHash("sha256").update(b).digest("hex");
const greyPng = async (pixels: Uint8Array, width: number, height: number) =>
  bytes(await sharp(pixels, { raw: { width, height, channels: 1 } }).toColourspace("b-w").png().toBuffer());

const A = "studio_seller_a", B = "studio_seller_b";
const CONTROL = { enabled: true, mode: "fake-test", allowedSellerUids: [A, B] };
const control = db.collection("imageStudioControl").doc("stage1a");
const usage = (id: string) => db.collection("imageStudioUsage").doc(id);
const requestDoc = (uid: string, id: string) => db.collection("imageStudioRequests").doc(`${uid}_${id}`);
const vendor = (uid: string, over: Record<string, unknown> = {}) =>
  db.collection("vendors").add({ uid, businessName: `SECRET-SHOP-${uid}`, status: "Approved", kycStatus: "Approved", ...over });

/** Noon in India, in the middle of a month. */
const NOON = Date.parse("2026-12-15T06:30:00Z");
let time = NOON;

/** A provider that records each call. By default it answers like the real fake one. */
function provider(answer: (input: Input, signal: AbortSignal) => Promise<Result> = (i, s) => fakeCutoutProvider.cutout(i, s)) {
  const calls: Input[] = [];
  return { calls, cutout: (input: Input, signal: AbortSignal) => { calls.push(input); return answer(input, signal); } };
}
const answering = (change: (result: Result, input: Input) => Partial<Result> | Promise<Partial<Result>>) =>
  provider(async (input, signal) => { const r = await fakeCutoutProvider.cutout(input, signal); return { ...r, ...(await change(r, input)) }; });

type SendOptions = { uid?: string | null; body?: BodyInit | null; id?: string | null; type?: string; headers?: Record<string, string>; duplex?: boolean };
function cutoutRequest({ uid = A, body = JPEG, id = crypto.randomUUID(), type = "image/jpeg", headers = {}, duplex }: SendOptions = {}) {
  return new Request("http://localhost/api/seller/image-studio/cutout?name=SECRET-FILENAME.jpg", {
    method: "POST", body,
    headers: { ...(uid ? { authorization: `Bearer test:${uid}:SECRET-TOKEN` } : {}), ...(type ? { "content-type": type } : {}), ...(id ? { [REQUEST_ID_HEADER]: id } : {}), ...headers },
    ...(duplex ? { duplex: "half" } : {}),
  } as RequestInit);
}
const responses: string[] = [];
async function read(res: Response) {
  const body = bytes(new Uint8Array(await res.arrayBuffer()));
  const isJson = (res.headers.get("content-type") || "").includes("json");
  const json = isJson ? JSON.parse(Buffer.from(body).toString("utf8")) : {};
  if (isJson) responses.push(JSON.stringify(json));
  return { status: res.status, code: res.ok ? "OK" : String(json.code), json, body, headers: res.headers };
}
const send = async (options: SendOptions = {}, p = provider(), timeoutMs = 5000) =>
  read(await handleCutout(cutoutRequest(options), { provider: p, now: () => time, timeoutMs }));
const status = async (uid: string | null = A) =>
  read(await handleStatus(new Request("http://localhost/x", { headers: uid ? { authorization: `Bearer test:${uid}:SECRET-TOKEN` } : {} }), { now: () => time }));

async function wipe(...names: string[]) { for (const name of names) await db.recursiveDelete(db.collection(name)); }
/** No usage, request records or rate limits, at noon, switched on. */
async function fresh() {
  await wipe("imageStudioUsage", "imageStudioRequests", "imageStudioControl", "rateLimits");
  await control.set(CONTROL);
  time = NOON;
}
const counts = async (uid = A) => {
  const seller = (await usage(`seller_${uid}`).get()).data(), total = (await usage("total").get()).data();
  return `${seller?.day.count ?? 0}/${seller?.month.count ?? 0}/${total?.month.count ?? 0}`;
};
const lockOf = async (uid = A) => (await usage(`seller_${uid}`).get()).data()?.lock ?? null;
const statusOf = async (id: string, uid = A) => (await requestDoc(uid, id).get()).data()?.status ?? "none";
const refusedWith = async (run: Promise<unknown>) => run.then(() => "ok", (e) => (e instanceof StudioError ? e.code : `UNEXPECTED ${e}`));

/** Everything outside the studio's own data and the rate limiter. */
const STUDIO = new Set(["imageStudioControl", "imageStudioUsage", "imageStudioRequests", "rateLimits"]);
async function everythingElse() {
  const out: Record<string, unknown> = {};
  for (const c of await db.listCollections()) {
    if (!STUDIO.has(c.id)) for (const d of (await c.get()).docs) out[d.ref.path] = [d.data(), d.updateTime.toMillis()];
  }
  return JSON.stringify(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}
async function storedFiles() {
  const [files] = await getAdminBucket().getFiles();
  return JSON.stringify(files.map((f) => [f.name, f.metadata.generation, f.metadata.md5Hash]).sort());
}

try {
  for (const c of await db.listCollections()) await db.recursiveDelete(c);
  await vendor(A);
  await vendor(B);
  await db.collection("products").doc("p1").set({ vendorId: A, title: "Kept", images: ["https://x/original.jpg"], thumbnail: "https://x/original.jpg", sellingPrice: 799, stock: 7 });
  for (const name of ["orders", "payouts", "invoices"]) await db.collection(name).doc("kept").set({ vendorId: A, value: 1 });
  await getAdminBucket().file(`products/${A}/original.jpg`).save(Buffer.from(JPEG), { contentType: "image/jpeg", resumable: false });
  const filesBefore = await storedFiles();

  // ============ 1. Off unless it's a local test ============
  {
    await fresh();
    const on = { ...process.env };
    const outcomes: string[] = [];
    const lookupsBefore = signInLookups;
    for (const change of [{ IMAGE_STUDIO_TEST_PROVIDER: "" }, { IMAGE_STUDIO_TEST_PROVIDER: "photoroom" }, { VERCEL: "1" }, { VERCEL_ENV: "production" }, { VERCEL_ENV: "preview" },
      { GCLOUD_PROJECT: "yogi-mart" }, { NEXT_PUBLIC_FIREBASE_PROJECT_ID: "yogi-mart" }, { FIREBASE_AUTH_EMULATOR_HOST: "" }]) {
      Object.assign(process.env, change);
      const p = provider();
      const post = await send({}, p), real = await read(await POST(cutoutRequest())), get = await read(await GET(new Request("http://localhost/x", { headers: { authorization: `Bearer test:${A}:t` } })));
      outcomes.push([post, real, get].map((r) => `${r.status}${r.code}`).join() + p.calls.length);
      for (const key of Object.keys(change)) { if (on[key] === undefined) delete process.env[key]; else process.env[key] = on[key]; }
    }
    const untouched = (await db.collection("rateLimits").get()).empty && (await db.collection("imageStudioUsage").get()).empty;
    record("1 outside a local test (no setting, another provider, Vercel Production or Preview, a real project, no Auth emulator) GET and POST are off, even with the control document on: no sign-in lookup, no writes, no provider call",
      outcomes.every((o) => o === "503FEATURE_OFF,503FEATURE_OFF,503FEATURE_OFF0") && signInLookups === lookupsBefore && untouched, outcomes.join(" | "));
  }

  // ============ 2. Sellers ============
  {
    await fresh();
    const people: [string, Record<string, unknown>[], string][] = [
      ["none", [], "SELLER_REQUIRED"],
      ["two", [{}, {}], "SELLER_REQUIRED"],
      ["pending", [{ status: "Pending", kycStatus: "Pending" }], "SELLER_NOT_APPROVED"],
      ["rejected", [{ status: "Rejected", kycStatus: "Rejected" }], "SELLER_NOT_APPROVED"],
      ["blocked", [{ status: "Blocked" }], "SELLER_NOT_APPROVED"],
      ["nostatus", [{ status: null }], "SELLER_NOT_APPROVED"],
      ["lowercase", [{ status: "approved" }], "SELLER_NOT_APPROVED"],
      ["kycrejected", [{ kycStatus: "Rejected" }], "KYC_NOT_APPROVED"],
      ["kycpending", [{ kycStatus: "Pending" }], "KYC_NOT_APPROVED"],
      ["kycmissing", [{ kycStatus: null }], "KYC_NOT_APPROVED"],
      ["kycunknown", [{ kycStatus: "Verified" }], "KYC_NOT_APPROVED"],
      ["kycconflict", [{ kycstatus: "Rejected" }], "KYC_NOT_APPROVED"],
    ];
    for (const [uid, records] of people) for (const r of records) await vendor(`s_${uid}`, r);
    // All of them are on the trial list, so only the seller checks can refuse them.
    await control.set({ ...CONTROL, allowedSellerUids: [A, ...people.map(([uid]) => `s_${uid}`)] });
    const p = provider();
    const wrong: string[] = [];
    for (const [uid, , want] of people) {
      const post = await send({ uid: `s_${uid}` }, p), get = await status(`s_${uid}`);
      if (post.code !== want || get.code !== want || post.status !== 403) wrong.push(`${uid}: ${post.code}/${get.code}`);
    }
    const signedOut = [await send({ uid: null }, p), await send({ uid: null, headers: { authorization: "Bearer forged" } }, p), await status(null)];
    record("2a signed out, or with a token that isn't valid -> 401", signedOut.every((r) => r.status === 401 && r.code === "SIGN_IN"), signedOut.map((r) => r.code).join());
    record("2b no record, two records, Pending, Rejected, Blocked, missing or misspelt status -> 403; an Approved account with rejected, pending, missing, unknown or conflicting KYC -> 403 (GET and POST)",
      wrong.length === 0, wrong.join(" | "));
    record("2c none of them reached the provider or used a cutout", p.calls.length === 0 && (await db.collection("imageStudioUsage").get()).empty && (await db.collection("imageStudioRequests").get()).empty);
    record("2d recorded approved KYC is accepted in either spelling", hasApprovedKyc({ kycStatus: "Approved" }) && hasApprovedKyc({ kycstatus: "Approved" }) && !hasApprovedKyc({}));
    const spoof = await send({ uid: "s_blocked", headers: { "x-user-id": A, "x-vendor-id": A, "x-image-studio-provider": "real" } }, p);
    record("2e the seller is only ever the verified sign-in: headers naming another seller change nothing", spoof.code === "SELLER_NOT_APPROVED" && p.calls.length === 0);
    for (const d of (await db.collection("vendors").get()).docs) if (String(d.data().uid).startsWith("s_")) await d.ref.delete();
  }

  // ============ 3. The control document ============
  {
    const bad: [string, Record<string, unknown> | null][] = [
      ["missing", null], ["empty", {}], ["off", { ...CONTROL, enabled: false }], ["enabled as text", { ...CONTROL, enabled: "true" }],
      ["enabled as 1", { ...CONTROL, enabled: 1 }], ["no mode", { enabled: true, allowedSellerUids: [A] }], ["a live mode", { ...CONTROL, mode: "live" }],
      ["no list", { enabled: true, mode: "fake-test" }], ["empty list", { ...CONTROL, allowedSellerUids: [] }], ["list as text", { ...CONTROL, allowedSellerUids: A }],
      ["list as an object", { ...CONTROL, allowedSellerUids: { 0: A } }], ["one bad entry", { ...CONTROL, allowedSellerUids: [A, 5] }],
      ["a blank entry", { ...CONTROL, allowedSellerUids: [A, ""] }], ["a padded entry", { ...CONTROL, allowedSellerUids: [A, " x"] }],
      ["too many", { ...CONTROL, allowedSellerUids: Array.from({ length: 51 }, (_, i) => (i ? `u${i}` : A)) }],
    ];
    const p = provider();
    const wrong: string[] = [];
    for (const [name, data] of bad) {
      await fresh();
      if (data) await control.set(data); else await control.delete();
      const post = await send({}, p), get = await status();
      if (post.code !== "FEATURE_OFF" || get.code !== "FEATURE_OFF") wrong.push(`${name}: ${post.code}/${get.code}`);
    }
    record("3a a control document that is missing, off or malformed in any way turns the studio off (15 versions, GET and POST)", wrong.length === 0 && p.calls.length === 0, wrong.join(" | "));
    await fresh();
    await control.set({ ...CONTROL, allowedSellerUids: [B, `${A}x`, A.slice(1)] });
    const outsider = [await send({}, p), await status()];
    record("3b an approved seller who isn't on the list exactly -> 403", outsider.every((r) => r.status === 403 && r.code === "NOT_IN_TRIAL") && p.calls.length === 0);
    record("3c only a complete document gives a list", trialSellers(CONTROL)?.length === 2 && trialSellers(undefined) === null);

    // Switched off, or the seller blocked, AFTER the first checks but before the reservation.
    await fresh();
    const sellerDoc = (await db.collection("vendors").where("uid", "==", A).get()).docs[0].ref;
    const during = async (change: () => Promise<unknown>) => {
      let changed = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!changed) { changed = true; await change(); controller.enqueue(JPEG); } else controller.close();
        },
      }, { highWaterMark: 0 });
      return send({ body, duplex: true }, p);
    };
    const off = await during(() => control.update({ enabled: false }));
    await control.set(CONTROL);
    const removed = await during(() => control.update({ allowedSellerUids: [B] }));
    await control.set(CONTROL);
    const blocked = await during(() => sellerDoc.update({ status: "Blocked" }));
    await sellerDoc.update({ status: "Approved" });
    record("3d switching it off, removing the seller or blocking them DURING the upload stops the request before it is reserved",
      [off, removed, blocked].map((r) => r.code).join() === "FEATURE_OFF,NOT_IN_TRIAL,SELLER_NOT_APPROVED" && p.calls.length === 0 && (await counts()) === "0/0/0", [off, removed, blocked].map((r) => r.code).join());
  }

  // ============ 4. A cutout that works ============
  {
    await fresh();
    const id = crypto.randomUUID();
    const p = provider();
    const ok = await send({ id }, p);
    const mask = await sharp(ok.body).toColourspace("b-w").raw().toBuffer();
    record("4a an allowed seller gets a grey PNG mask of exactly the photo's size, with the fake outline's exact values",
      ok.status === 200 && ok.headers.get("content-type") === "image/png" && inspectImage(ok.body).isGrey8Png && Buffer.compare(mask, Buffer.from(fakeMaskPixels(W, H))) === 0,
      `${ok.status} ${ok.code}`);
    record("4b the answer is tied to the exact bytes sent, and is never cached",
      ok.headers.get(SOURCE_DIGEST_HEADER) === sha(JPEG) && ok.headers.get("cache-control") === "private, no-store");
    record("4c the provider is called once, with a new copy that isn't the bytes sent, has no metadata, and has the same size and its own digest",
      p.calls.length === 1 && Buffer.compare(p.calls[0].jpeg, JPEG) !== 0 && !inspectImage(p.calls[0].jpeg).hasMetadata &&
      inspectImage(p.calls[0].jpeg).width === W && p.calls[0].digest === sha(p.calls[0].jpeg) && Object.keys(p.calls[0]).sort().join() === "digest,height,jpeg,width");
    record("4d it is counted once, the lock is released and the request is recorded, without any image data",
      (await counts()) === "1/1/1" && (await lockOf()) === null && (await statusOf(id)) === "succeeded" &&
      Object.keys((await requestDoc(A, id).get()).data()!).sort().join() === "code,createdAt,day,month,status,totalMonth,uid,updatedAt");
    const left = await status();
    record("4e GET shows what's left and says it's a test, but not the total for all sellers",
      left.json.remainingToday === 4 && left.json.remainingThisMonth === 49 && left.json.testOnly === true && left.json.limitReached === null &&
      Object.keys(left.json).sort().join() === "available,limitReached,remainingThisMonth,remainingToday,testOnly", JSON.stringify(left.json));
    const real = await read(await POST(cutoutRequest()));
    record("4f the real route works the same way with its built-in fake provider", real.status === 200 && Buffer.compare(real.body, ok.body) === 0);
  }

  // ============ 5. Files ============
  {
    const segment = (marker: number, data: string) => join(JPEG.subarray(0, 2), new Uint8Array([0xff, marker, 0, data.length + 2]), bytes(Buffer.from(data, "latin1")), JPEG.subarray(2));
    const oriented = bytes(await picture(W, H).withMetadata({ orientation: 6 }).jpeg().toBuffer());
    // Structurally whole, but its image data is missing, so only decoding finds it.
    const scan = JPEG.lastIndexOf(0xda);
    const undecodable = join(JPEG.subarray(0, scan + 2 + ((JPEG[scan + 1] << 8) | JPEG[scan + 2]) - 1), new Uint8Array([0x00, 0xff, 0xd9]));
    const files: [string, SendOptions, string][] = [
      ["HTML called a JPEG", { body: "<html>SECRET-CONTENT</html>" }, "IMAGE_TYPE"],
      ["PNG called a JPEG", { body: PNG }, "IMAGE_TYPE"],
      ["animated WebP called a JPEG", { body: ANIMATED }, "IMAGE_TYPE"],
      ["a JPEG called a PNG", { type: "image/png" }, "IMAGE_TYPE"],
      ["form data", { type: "multipart/form-data; boundary=x" }, "IMAGE_TYPE"],
      ["no type", { type: "application/octet-stream" }, "IMAGE_TYPE"],
      ["no body", { body: null }, "IMAGE_TYPE"],
      ["cut short", { body: JPEG.slice(0, -20) }, "IMAGE_DAMAGED"],
      ["undecodable", { body: undecodable }, "IMAGE_DAMAGED"],
      ["EXIF with GPS", { body: segment(0xe1, "Exif\0\0SECRET-GPS") }, "WORKING_INVALID"],
      ["EXIF orientation", { body: oriented }, "WORKING_INVALID"],
      ["a comment", { body: segment(0xfe, "SECRET-COMMENT") }, "WORKING_INVALID"],
      ["data after the image", { body: join(JPEG, bytes(Buffer.from("SECRET-TRAILER"))) }, "WORKING_INVALID"],
      ["2,001 px", { body: bytes(await picture(2001, 100).jpeg().toBuffer()) }, "WORKING_INVALID"],
      ["63 px", { body: bytes(await picture(100, 63).jpeg().toBuffer()) }, "WORKING_INVALID"],
      ["over 3.5 MB", { body: new Uint8Array(MAX_WORKING_BYTES + 1) }, "WORKING_TOO_LARGE"],
      ["no request ID", { id: null }, "REQUEST_ID"],
      ["a bad request ID", { id: "SECRET-ID/../../products/p1" }, "REQUEST_ID"],
    ];
    const p = provider();
    const wrong: string[] = [];
    await fresh();
    for (const [name, options, want] of files) {
      await wipe("rateLimits");
      const r = await send(options, p);
      if (r.code !== want) wrong.push(`${name}: ${r.code}`);
    }
    record(`5a ${files.length} bad uploads are refused: fake types, damaged, undecodable, animated, metadata, rotation, too large or small, bad request IDs`, wrong.length === 0, wrong.join(" | "));
    // A huge body with no size, or a false one: reading must stop early.
    let sent = 0;
    const endless = (headers: Record<string, string>) => {
      const body = new ReadableStream<Uint8Array>({ pull(c) { sent += 65536; if (sent > 50_000_000) c.close(); else c.enqueue(new Uint8Array(65536)); } });
      return send({ body, duplex: true, headers }, p);
    };
    await wipe("rateLimits");
    const noSize = await endless({});
    const firstSent = sent;
    sent = 0;
    const falseSize = await endless({ "content-length": "100" });
    record("5b a body with no size, or a false one, stops being read just past 3.5 MB",
      noSize.code === "WORKING_TOO_LARGE" && falseSize.code === "WORKING_TOO_LARGE" && Math.max(firstSent, sent) < MAX_WORKING_BYTES + 4 * 65536, `read ${firstSent} and ${sent}`);
    record("5c none of them reached the provider or used a cutout", p.calls.length === 0 && (await counts()) === "0/0/0" && (await db.collection("imageStudioRequests").get()).empty);
  }

  // ============ 6. Masks ============
  {
    const box = (left: number, top: number, width: number, height: number) => {
      const m = new Uint8Array(W * H);
      for (let y = top; y < top + height; y++) m.fill(255, y * W + left, y * W + left + width);
      return greyPng(m, W, H);
    };
    const place = { left: 0, top: 0, width: W, height: H };
    const masks: [string, (r: Result, i: Input) => Partial<Result> | Promise<Partial<Result>>, string][] = [
      ["for another photo", () => ({ sourceDigest: sha(PNG) }), "MASK_MISALIGNED"],
      ["for the bytes sent, not the clean copy", () => ({ sourceDigest: sha(JPEG) }), "MASK_MISALIGNED"],
      ["moved 1 px right", () => ({ placement: { ...place, left: 1 } }), "MASK_MISALIGNED"],
      ["moved 1 px up", () => ({ placement: { ...place, top: -1 } }), "MASK_MISALIGNED"],
      ["cropped", () => ({ placement: { left: 10, top: 10, width: W - 20, height: H - 20 } }), "MASK_MISALIGNED"],
      ["stretched", () => ({ placement: { ...place, width: W + 1 } }), "MASK_MISALIGNED"],
      ["rotated", () => ({ orientation: 6 }), "MASK_MISALIGNED"],
      ["mirrored", () => ({ orientation: 2 }), "MASK_MISALIGNED"],
      ["for a photo with its sides swapped", () => ({ frame: { width: H, height: W } }), "MASK_MISALIGNED"],
      ["no placement", () => ({ placement: undefined as never }), "MASK_FORMAT"],
      ["1 px too wide", async () => ({ maskPng: await greyPng(fakeMaskPixels(W + 1, H), W + 1, H) }), "MASK_SIZE"],
      ["sides swapped", async () => ({ maskPng: await greyPng(fakeMaskPixels(H, W), H, W) }), "MASK_SIZE"],
      ["colour", () => ({ maskPng: PNG }), "MASK_FORMAT"],
      ["a JPEG", () => ({ maskPng: JPEG }), "MASK_FORMAT"],
      ["not bytes", () => ({ maskPng: "SECRET-MASK" as never }), "MASK_FORMAT"],
      ["cut short", (r) => ({ maskPng: bytes(r.maskPng).slice(0, -20) }), "MASK_FORMAT"],
      ["image data corrupted", (r) => { const m = bytes(r.maskPng); const at = Buffer.from(m).indexOf("IDAT") + 10; m.fill(0xaa, at, at + 40); return { maskPng: m }; }, "MASK_FORMAT"],
      ["over 4 MB", () => ({ maskPng: new Uint8Array(4 * 1024 * 1024 + 1) }), "MASK_FORMAT"],
      ["empty", async () => ({ maskPng: await greyPng(new Uint8Array(W * H), W, H) }), "MASK_EMPTY"],
      ["keeps everything", async () => ({ maskPng: await greyPng(new Uint8Array(W * H).fill(255), W, H) }), "MASK_FULL"],
      ["reaches the edge", async () => ({ maskPng: await box(0, 20, 80, 80) }), "MASK_TOUCHES_EDGE"],
      ["half-transparent", async () => ({ maskPng: await greyPng(new Uint8Array(W * H).fill(120).map((v, i) => (i % W > 20 && i % W < 120 && i > W * 10 && i < W * 100 ? 180 : 0)), W, H) }), "MASK_UNCLEAR"],
    ];
    const wrong: string[] = [];
    for (const [name, change, want] of masks) {
      await fresh();
      const id = crypto.randomUUID();
      const p = answering(change);
      const r = await send({ id }, p);
      const after = `${await counts()} ${await statusOf(id)} ${await lockOf()}`;
      if (r.code !== want || r.headers.get("content-type")?.includes("png") || p.calls.length !== 1 || after !== "1/1/1 failed null") wrong.push(`${name}: ${r.code} calls=${p.calls.length} ${after}`);
    }
    record(`6a ${masks.length} unusable masks are refused and no mask is returned: misaligned, wrong size or format, damaged, empty, full, reaching the edge, unclear`, wrong.length === 0, wrong.join(" | "));
    record("6b each was processed, so it stays counted, isn't retried and releases the lock", wrong.length === 0);
    const good = await greyPng(fakeMaskPixels(W, H), W, H);
    await fresh();
    // An optional chunk with a correct checksum, so the file is still a valid PNG.
    const chunkBody = Buffer.from("prVtSECRET-XX", "latin1");
    const hidden = Buffer.alloc(chunkBody.length + 8);
    hidden.writeUInt32BE(chunkBody.length - 4, 0);
    chunkBody.copy(hidden, 4);
    hidden.writeUInt32BE(zlib.crc32(chunkBody), chunkBody.length + 4);
    const rebuilt = await send({}, answering(() => ({ maskPng: join(good.subarray(0, 33), hidden, good.subarray(33)) })));
    record("6c the provider's own file is never passed on: hidden data in an unknown chunk is removed, and the mask's values are the same",
      rebuilt.status === 200 && !Buffer.from(rebuilt.body).includes("SECRET") &&
      Buffer.compare(await sharp(rebuilt.body).toColourspace("b-w").raw().toBuffer(), Buffer.from(fakeMaskPixels(W, H))) === 0, `${rebuilt.status} ${rebuilt.code}`);
    let caught = "ok";
    try { checkMaskPixels(await sharp(await box(40, 30, 60, 50)).toColourspace("b-w").raw().toBuffer(), W, H); } catch (e) { caught = (e as Error).message; }
    record("6d (known limit, for the report) a believable mask in slightly the wrong place can't be detected from the mask alone", caught === "ok");
  }

  // ============ 7. Limits ============
  {
    const { day, month } = periodsAt(NOON);
    const seed = (d: number, m: number, t: number, uid = A) => Promise.all([
      usage(`seller_${uid}`).set({ day: { period: day, count: d }, month: { period: month, count: m }, lock: null }),
      usage("total").set({ month: { period: month, count: t } }),
    ]);
    await fresh();
    const p = provider();
    const six: string[] = [];
    for (let i = 0; i < 6; i++) six.push((await send({}, p)).code);
    record("7a daily: 5 cutouts work and the 6th is refused without calling the provider", six.join() === "OK,OK,OK,OK,OK,DAILY_LIMIT" && p.calls.length === 5 && (await counts()) === "5/5/5", six.join());
    record("7b GET then shows 0 left today, and why", (await status()).json.remainingToday === 0 && (await status()).json.limitReached === "DAILY_LIMIT");
    time = Date.parse("2026-12-15T18:29:59Z");
    const beforeMidnight = (await send({}, p)).code;
    time = Date.parse("2026-12-15T18:30:00Z");
    const afterMidnight = (await send({}, p)).code;
    record("7c the day changes at midnight in India; the month's count carries on", beforeMidnight === "DAILY_LIMIT" && afterMidnight === "OK" && (await counts()) === "1/6/6", `${beforeMidnight}, ${afterMidnight}, ${await counts()}`);

    await fresh(); await seed(0, 49, 100);
    const monthly = [(await send({}, p)).code, (await send({}, p)).code];
    record("7d monthly: the 50th works and the 51st is refused", monthly.join() === "OK,MONTHLY_LIMIT" && (await counts()) === "1/50/101", monthly.join());
    time = Date.parse("2026-12-31T18:30:00Z");
    const newMonth = (await send({}, p)).code;
    record("7e a new month in India starts new seller and total counts", newMonth === "OK" && (await counts()) === "1/1/1" && periodsAt(time).month === "2027-01", `${newMonth} ${await counts()}`);

    await fresh(); await seed(0, 0, 999);
    const total = [(await send({}, p)).code, (await send({ uid: B }, p)).code];
    record("7f total: the 1,000th works, and then every seller is refused", total.join() === "OK,TOTAL_LIMIT" && (await status(B)).json.limitReached === "TOTAL_LIMIT", total.join());

    await fresh(); await seed(5, 5, 5);
    time = NOON - 24 * 60 * 60 * 1000;
    const clockBack = (await send({}, p)).code;
    record("7g a server whose clock is behind can't reset a limit", clockBack === "DAILY_LIMIT" && (await counts()) === "5/5/5", clockBack);

    const before = p.calls.length;
    const wrong: string[] = [];
    const count = (n: unknown) => ({ period: day, count: n }), okMonth = { period: month, count: 0 };
    for (const [name, data] of [["text", { day: count("0"), month: okMonth, lock: null }], ["negative", { day: count(-1), month: okMonth, lock: null }], ["a fraction", { day: count(0.5), month: okMonth, lock: null }],
      ["no day", { month: okMonth, lock: null }], ["bad period", { day: { period: "today", count: 0 }, month: okMonth, lock: null }], ["no lock field", { day: count(0), month: okMonth }],
      ["bad lock", { day: count(0), month: okMonth, lock: { requestId: "x", expiresAt: 1 } }], ["lock without a time", { day: count(0), month: okMonth, lock: { requestId: crypto.randomUUID() } }]] as const) {
      await fresh(); await usage(`seller_${A}`).set(data);
      const r = [(await send({}, p)).code, (await status()).code];
      if (r.join() !== "UNAVAILABLE,UNAVAILABLE") wrong.push(`${name}: ${r}`);
    }
    await fresh(); await usage("total").set({ month: { period: month } });
    const badTotal = (await send({}, p)).code;
    record("7h damaged usage records refuse requests instead of counting as 0 (9 versions)", wrong.length === 0 && badTotal === "UNAVAILABLE" && p.calls.length === before, `${wrong.join(" | ")} ${badTotal}`);
  }

  // ============ 8. Simultaneous requests ============
  {
    const { day, month } = periodsAt(NOON);
    /**
     * Sends the requests together and HOLDS whichever one reaches the provider
     * until all the others have their answers, so they must all overlap. (A
     * pause isn't enough: if the emulator makes the others wait for longer,
     * they simply run afterwards.) `most` is the most that ran at once.
     */
    async function overlapping(make: () => SendOptions, n: number) {
      let release = () => {}, running = 0, most = 0, answered = 0;
      const held = new Promise<void>((resolve) => { release = resolve; });
      const p = provider(async (i, s) => {
        most = Math.max(most, ++running);
        await held;
        running--;
        return fakeCutoutProvider.cutout(i, s);
      });
      const all = await Promise.all(Array.from({ length: n }, () => send(make(), p, 60_000).then((res) => {
        if (++answered === n - 1) release();
        return res;
      })));
      return { all, p, most };
    }
    const tally = (list: { code: string }[]) => Object.entries(list.reduce<Record<string, number>>((a, r) => ({ ...a, [r.code]: (a[r.code] ?? 0) + 1 }), {})).sort().map(([k, v]) => `${k}:${v}`).join();

    await fresh();
    const { all: different, p: p1, most } = await overlapping(() => ({}), 8);
    // Firestore may give up on a busy transaction. That refuses the request, which is safe.
    record("8a 8 different requests from one seller at once: exactly 1 is processed and counted",
      different.filter((r) => r.code === "OK").length === 1 && different.every((r) => ["OK", "ACTIVE_REQUEST", "UNAVAILABLE"].includes(r.code)) && most === 1 && p1.calls.length === 1 && (await counts()) === "1/1/1", `${tally(different)}; most at once=${most}`);

    await fresh();
    const id = crypto.randomUUID();
    const { all: same, p: p2 } = await overlapping(() => ({ id }), 8);
    const later = await send({ id }, p2);
    record("8b the same request ID 8 times at once, then again later: processed and counted exactly once",
      same.filter((r) => r.code === "OK").length === 1 && same.every((r) => ["OK", "DUPLICATE_REQUEST", "UNAVAILABLE"].includes(r.code)) && later.code === "DUPLICATE_REQUEST" && p2.calls.length === 1 && (await counts()) === "1/1/1", `${tally(same)} then ${later.code}`);
    record("8c request IDs belong to a seller: another seller using the same one isn't affected", (await send({ uid: B, id }, p2)).code === "OK");

    await fresh();
    await usage("total").set({ month: { period: month, count: 998 } });
    const uids = Array.from({ length: 8 }, (_, i) => `studio_many_${i}`);
    for (const uid of uids) await vendor(uid);
    await control.set({ ...CONTROL, allowedSellerUids: uids });
    const p3 = provider();
    const many = await Promise.all(uids.map((uid) => send({ uid }, p3)));
    // If a busy transaction gave up, try again in turn: the last places may then be filled, never passed.
    for (const uid of uids) await send({ uid }, p3);
    record("8d 8 sellers at once for the last 2 places in the total, then again: never more than 1,000",
      many.filter((r) => r.code === "OK").length <= 2 && p3.calls.length === 2 && (await usage("total").get()).data()?.month.count === 1000, `${tally(many)}; calls=${p3.calls.length}`);
    for (const d of (await db.collection("vendors").get()).docs) if (String(d.data().uid).startsWith("studio_many_")) await d.ref.delete();

    await fresh();
    await usage(`seller_${A}`).set({ day: { period: day, count: 4 }, month: { period: month, count: 4 }, lock: null });
    const p4 = provider();
    const last = await Promise.all(Array.from({ length: 6 }, () => send({}, p4)));
    await send({}, p4);
    record("8e 6 requests at once for a seller's last cutout of the day, then one more: never more than 5", p4.calls.length === 1 && (await usage(`seller_${A}`).get()).data()?.day.count === 5, tally(last));
  }

  // ============ 9. Locks ============
  {
    await fresh();
    const old = crypto.randomUUID();
    await reserveCutout(db, A, old, time); // as if the server crashed straight after this
    const p = provider();
    time = NOON + LOCK_MS - 1;
    const early = (await send({}, p)).code;
    const otherSeller = (await send({ uid: B }, p)).code;
    time = NOON + LOCK_MS;
    const next = crypto.randomUUID();
    const onTime = (await send({ id: next }, p)).code;
    record("9a a lock left by a crash blocks only that seller, until exactly when it expires", early === "ACTIVE_REQUEST" && otherSeller === "OK" && onTime === "OK", `${early}, ${otherSeller}, ${onTime}`);
    record("9b the abandoned request might have been processed: it's marked ambiguous, stays counted, and its ID can't be reused",
      (await statusOf(old)) === "ambiguous" && (await usage(`seller_${A}`).get()).data()?.day.count === 2 && (await send({ id: old }, p)).code === "DUPLICATE_REQUEST");

    // A slow request finishes after its lock expired and a new request took over.
    await fresh();
    const slow = crypto.randomUUID(), newer = crypto.randomUUID();
    let newerCode = "";
    const stale = await send({ id: slow }, provider(async (i, s) => {
      time = NOON + LOCK_MS + 1;
      newerCode = await refusedWith(reserveCutout(db, A, newer, time));
      return fakeCutoutProvider.cutout(i, s);
    }));
    record("9c a request that finishes after being replaced gets no result, and doesn't release the newer request's lock",
      newerCode === "ok" && stale.code === "OUTCOME_UNKNOWN" && (await lockOf())?.requestId === newer && (await statusOf(slow)) === "ambiguous" && (await statusOf(newer)) === "reserved", `${newerCode} ${stale.code}`);
    const lateRefund = await finishCutout(db, A, slow, "not-started", "NOT_STARTED", time);
    record("9d it can't give its cutout back late either", lateRefund === false && (await counts()) === "2/2/2");
    const twice = [await finishCutout(db, A, newer, "not-started", "NOT_STARTED", time), await finishCutout(db, A, newer, "not-started", "NOT_STARTED", time)];
    record("9e a cutout is only ever given back once", twice.join() === "true,false" && (await counts()) === "1/1/1", `${twice.join()} ${await counts()}`);
    record("9f the lock lasts much longer than the provider's timeout", LOCK_MS >= PROVIDER_TIMEOUT_MS * 5);
  }

  // ============ 10. Timeouts and unclear results ============
  {
    await fresh();
    let aborted = false;
    const never = provider((_, signal) => new Promise(() => signal.addEventListener("abort", () => { aborted = true; })));
    const id = crypto.randomUUID();
    const slow = await send({ id }, never, 100);
    record("10a a timeout -> 504. It might have been processed, so it stays counted, isn't retried, and the lock is kept until it expires",
      slow.status === 504 && slow.code === "TIMED_OUT" && aborted && never.calls.length === 1 && (await counts()) === "1/1/1" && (await statusOf(id)) === "ambiguous" && (await lockOf())?.requestId === id && (await send()).code === "ACTIVE_REQUEST", slow.code);
    const again = [(await send({ id }, never, 100)).code];
    time = NOON + LOCK_MS;
    again.push((await send({ id }, never, 100)).code);
    record("10a2 sending the same request ID again after a timeout, before or after the lock expires, is refused and never uses another cutout",
      again.join() === "DUPLICATE_REQUEST,DUPLICATE_REQUEST" && never.calls.length === 1 && (await counts()) === "1/1/1", `${again} ${await counts()}`);
    record("10b once the lock expires, the seller can try again with a new request", (await send()).code === "OK" && (await counts()) === "2/2/2");

    await fresh();
    const late = await send({}, provider(async (i, s) => { await new Promise((r) => setTimeout(r, 300)); return fakeCutoutProvider.cutout(i, s); }), 50);
    const lateFailure = await send({ uid: B }, provider(async () => { await new Promise((r) => setTimeout(r, 300)); throw new Error("SECRET-LATE-ERROR"); }), 50);
    await new Promise((r) => setTimeout(r, 500));
    record("10c an answer or error that arrives after the timeout is ignored", late.code === "TIMED_OUT" && lateFailure.code === "TIMED_OUT" && (await lockOf()) !== null);

    for (const [name, error] of [["10d an unknown provider error", new Error("SECRET-PROVIDER-ERROR data:image/png;base64,SECRETSECRET")], ["10e a provider error that claims a refundable code", new StudioError("NOT_STARTED")]] as const) {
      await fresh();
      const unclear = crypto.randomUUID();
      const p = provider(async () => { throw error; });
      const r = await send({ id: unclear }, p);
      record(`${name} is unclear: it stays counted, isn't retried, and the lock is kept`,
        r.code === "OUTCOME_UNKNOWN" && p.calls.length === 1 && (await counts()) === "1/1/1" && (await statusOf(unclear)) === "ambiguous" && (await lockOf()) !== null, r.code);
    }

    await fresh();
    const notStarted = crypto.randomUUID();
    const p = provider(async () => { throw new CutoutNotStartedError(); });
    const r = await send({ id: notStarted }, p);
    record("10f only when processing certainly didn't start is the cutout given back and the lock released. It isn't retried, and the ID stays used",
      r.code === "NOT_STARTED" && p.calls.length === 1 && (await counts()) === "0/0/0" && (await statusOf(notStarted)) === "not-started" && (await lockOf()) === null && (await send({ id: notStarted }, p)).code === "DUPLICATE_REQUEST", `${r.code} ${await counts()}`);

    // Reserved just before midnight at the end of the month, given back just after.
    await fresh();
    time = Date.parse("2026-12-31T18:29:59Z");
    const edge = await send({}, provider(async () => { time += 2000; throw new CutoutNotStartedError(); }));
    record("10g giving one back after the day and month change never takes it from the new ones", edge.code === "NOT_STARTED" && (await counts()) === "0/0/0" && (await usage("total").get()).data()?.month.period === "2027-01");

    // The outcome can't be saved.
    await fresh();
    const unsavedId = crypto.randomUUID();
    const unsaved = await send({ id: unsavedId }, provider(async (i, s) => { await usage("total").delete(); return fakeCutoutProvider.cutout(i, s); }));
    const retried = provider();
    record("10h2 sending that request ID again doesn't process it again", (await send({ id: unsavedId }, retried)).code === "DUPLICATE_REQUEST" && retried.calls.length === 0);
    record("10h if a success can't be recorded, no mask is returned", unsaved.code === "OUTCOME_UNKNOWN" && !unsaved.headers.get("content-type")?.includes("png"));
    await fresh();
    const unsavedRefund = await send({}, provider(async () => { await usage("total").delete(); throw new CutoutNotStartedError(); }));
    record("10i if a cutout can't be given back, the seller isn't told that it was", unsavedRefund.code === "OUTCOME_UNKNOWN", unsavedRefund.code);
  }

  // ============ 11. Request rate limits ============
  {
    await fresh();
    const p = provider();
    await db.collection("rateLimits").doc(`image-studio-cutout_${A}`).set({ windowStart: Date.now(), count: 20 });
    await db.collection("rateLimits").doc(`image-studio-status_${A}`).set({ windowStart: Date.now(), count: 60 });
    const limited = [await send({}, p), await status()];
    record("11 the request rate limits (20 cutout and 60 status requests in 10 minutes) -> 429, and the provider isn't called",
      limited.every((r) => r.status === 429 && r.code === "TOO_MANY_REQUESTS") && p.calls.length === 0);
  }

  // ============ 12. Firestore can't be read ============
  {
    await fresh();
    const p = provider();
    // A seller ID that can't be used in a Firestore path makes the first read fail.
    const r = await send({ uid: "bad/uid" }, p);
    record("12 an unexpected Firestore error refuses the request with a general message", r.status === 503 && r.code === "UNAVAILABLE" && p.calls.length === 0, `${r.status} ${r.code}`);
  }

  // ============ 13. Nothing else changed ============
  {
    await fresh();
    const elseBefore = await everythingElse();
    const controlBefore = await control.get();
    const p = provider();
    for (const uid of [A, B]) { await send({ uid }, p); await status(uid); }
    await send({ body: "bad" }, p);
    await send({}, answering(() => ({ orientation: 3 })));
    await send({}, provider(async () => { throw new Error("x"); }));
    record("13a products, sellers, orders, payouts, invoices and every other collection are exactly unchanged, including when they were last updated",
      (await everythingElse()) === elseBefore && elseBefore.includes("products/p1") && elseBefore.includes("invoices/kept"));
    const collections = (await db.listCollections()).map((c) => c.id).sort().join();
    record("13b no unexpected collection was created", collections === "imageStudioControl,imageStudioRequests,imageStudioUsage,invoices,orders,payouts,products,rateLimits,vendors", collections);
    record("13c Firebase Storage is unchanged: only the original file is there, untouched", (await storedFiles()) === filesBefore && JSON.parse(filesBefore).length === 1, await storedFiles());
    const controlAfter = await control.get();
    record("13d the control document was only read: same contents, and same last update",
      controlAfter.isEqual(controlBefore) && controlAfter.updateTime!.isEqual(controlBefore.updateTime!) && controlAfter.data()?.enabled === true);
  }

  // ============ 14. Logs and network ============
  {
    const studio = logged.filter((l) => l.startsWith("image-studio"));
    const shape = /^image-studio \{"requestId":(null|"[0-9a-f-]{36}"),"code":"[A-Z_]+","ms":\d+\}$/;
    const odd = studio.filter((l) => !shape.test(l));
    record("14a every studio log line has only a request ID, a fixed code and the time taken", studio.length > 100 && odd.length === 0, `${studio.length} lines ${odd.slice(0, 2).join(" | ")}`);
    const everything = logged.join("\n");
    const image = Buffer.from(JPEG).toString("base64").slice(0, 24), mask = Buffer.from(await greyPng(fakeMaskPixels(W, H), W, H)).toString("base64").slice(40, 64);
    const leaked = ["SECRET", "base64", "Bearer", A, B, image, mask].filter((s) => everything.includes(s));
    record("14b no log line from any code has a file name, token, image, mask, seller detail or provider error", leaked.length === 0, leaked.join());
    // A refusal is exactly a code and that code's fixed message.
    const refusals = responses.map((r) => JSON.parse(r)).filter((r) => r.available !== true);
    const unexpected = refusals.filter((r) => Object.keys(r).sort().join() !== "code,error" || r.error !== STUDIO_ERRORS[r.code as keyof typeof STUDIO_ERRORS]?.message);
    record("14c every refusal sent to the browser is exactly one of our codes and its fixed message", refusals.length > 100 && unexpected.length === 0, `${refusals.length} refusals ${JSON.stringify(unexpected.slice(0, 2))}`);
    record("14d nothing tried to leave this computer, and no image service key was set", outside.length === 0 && !process.env.GEMINI_API_KEY && !Object.keys(process.env).some((k) => /PHOTOROOM|REMOVE_?BG|BRIA/i.test(k)), outside.slice(0, 3).join());
  }
} catch (error) {
  record("HARNESS ERROR", false, (error as Error)?.stack || String(error));
}

try {
  for (const c of await db.listCollections()) await db.recursiveDelete(c);
  await getAdminBucket().file(`products/${A}/original.jpg`).delete();
} catch (error) {
  record("CLEANUP", false, String(error));
}

const failed = results.filter((r) => !r.pass);
realLog(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
