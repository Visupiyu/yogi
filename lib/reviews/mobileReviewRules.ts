// Input limits for the Customer App's reviews (app/api/mobile/reviews/route.ts).
// Kept out of the route file: a Next.js route may only export its HTTP
// handlers and route segment config.

export const MAX_REVIEW_CHARS = 2000;
export const MAX_REVIEW_PHOTOS = 10;
const PHOTO_NAME = /^[A-Za-z0-9._-]{1,100}\.jpg$/;

/** The photo upload paths a caller may attach: only their own reviews/{uid}/<name>.jpg. */
export function ownPhotoPath(uid: string, path: unknown): string | null {
  if (typeof path !== "string") return null;
  const prefix = `reviews/${uid}/`;
  if (!path.startsWith(prefix)) return null;
  return PHOTO_NAME.test(path.slice(prefix.length)) ? path : null;
}
