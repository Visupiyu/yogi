// Cursor + ordering for the seller question list (app/api/seller/questions).
//
// The list is newest-first by (createdAt DESC, document id DESC) — the order
// Firestore returns for orderBy("createdAt","desc").orderBy(__name__,"desc").
// It is read from TWO streams with that identical order:
//   - productQuestionsPrivate where vendorId == seller (new + migrated questions;
//     the companion id IS the question id), and
//   - productQuestions where vendorId == seller (legacy questions the cleanup
//     tool has not migrated yet; the public vendorId is removed on migration).
// Both are cursored with the same opaque cursor and merged here.
//
// createdAt is normally a Timestamp; a legacy value may be null (indexed with
// null by the cleanup tool), a number or a string. Firestore orders mixed
// types null < number < timestamp < string, so the merge does the same.
//
// Dependency-free apart from the Timestamp class passed in by the caller.

export const SELLER_QUESTION_PAGE_DEFAULT = 25;
export const SELLER_QUESTION_PAGE_MAX = 50;

type Ts = { seconds: number; nanoseconds: number };
export type SortValue = null | number | string | Ts;
export type CursorValue = { t: "null" } | { t: "num"; v: number } | { t: "str"; v: string } | { t: "ts"; s: number; n: number };
export type Cursor = { c: CursorValue; id: string };

const isTs = (v: unknown): v is Ts =>
  !!v && typeof v === "object" && typeof (v as Ts).seconds === "number" && typeof (v as Ts).nanoseconds === "number";

/** The value Firestore sorts by, normalised; anything else (map, array, bool) is unsupported -> null. */
export function sortValue(v: unknown): SortValue {
  if (v === null || v === undefined) return null;
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") return v;
  if (isTs(v)) return { seconds: v.seconds, nanoseconds: v.nanoseconds };
  return null;
}

const rank = (v: SortValue) => (v === null ? 0 : typeof v === "number" ? 1 : typeof v === "string" ? 3 : 2);

/** Ascending comparison of two sort values in Firestore's type order. */
export function compareSortValues(a: SortValue, b: SortValue): number {
  const ra = rank(a), rb = rank(b);
  if (ra !== rb) return ra - rb;
  if (a === null || b === null) return 0;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  const x = a as Ts, y = b as Ts;
  return x.seconds !== y.seconds ? x.seconds - y.seconds : x.nanoseconds - y.nanoseconds;
}

/** Newest-first order: createdAt DESC, then id DESC (Firestore's __name__ order for one collection). */
export function newestFirstCompare(a: { createdAt: SortValue; id: string }, b: { createdAt: SortValue; id: string }): number {
  const c = compareSortValues(b.createdAt, a.createdAt);
  if (c !== 0) return c;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

export function encodeCursor(createdAt: SortValue, id: string): string {
  const c: CursorValue =
    createdAt === null ? { t: "null" }
      : typeof createdAt === "number" ? { t: "num", v: createdAt }
      : typeof createdAt === "string" ? { t: "str", v: createdAt }
      : { t: "ts", s: createdAt.seconds, n: createdAt.nanoseconds };
  return Buffer.from(JSON.stringify({ c, id }), "utf8").toString("base64url");
}

const DOC_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Strict decode; null for anything malformed (the route answers 400). */
export function decodeCursor(raw: string): Cursor | null {
  if (raw.length > 600) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const p = parsed as { c?: Record<string, unknown>; id?: unknown };
  if (!p || typeof p !== "object" || typeof p.id !== "string" || !DOC_ID.test(p.id) || !p.c || typeof p.c !== "object") return null;
  const c = p.c;
  if (c.t === "null" && Object.keys(c).length === 1) return { c: { t: "null" }, id: p.id };
  if (c.t === "num" && typeof c.v === "number" && Number.isFinite(c.v)) return { c: { t: "num", v: c.v }, id: p.id };
  if (c.t === "str" && typeof c.v === "string" && c.v.length <= 300) return { c: { t: "str", v: c.v }, id: p.id };
  if (c.t === "ts" && Number.isInteger(c.s) && Number.isInteger(c.n) && (c.n as number) >= 0 && (c.n as number) < 1e9) {
    return { c: { t: "ts", s: c.s as number, n: c.n as number }, id: p.id };
  }
  return null;
}

/** The page size from ?limit= : default 25, at most 50; anything else is invalid (null). */
export function parsePageLimit(raw: string | null): number | null {
  if (raw === null || raw === "") return SELLER_QUESTION_PAGE_DEFAULT;
  if (!/^\d{1,3}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= SELLER_QUESTION_PAGE_MAX ? n : null;
}
