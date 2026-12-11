"use client";

// ==========================================
// YOMICO Marketplace
// lib/storefront/setAvailabilityClient.ts
// ==========================================
//
// The Set purchase-gate value for BROWSER storefront surfaces, read from the
// server (GET /api/storefront/set-availability). Pass it to
// isProductVisible(product, { setPurchasable }) so the browser hides or shows
// a set exactly as the server does.
//
// FAIL CLOSED: anything but an OK response whose body is exactly
// { purchasable: true } — loading, a network error, a non-200, malformed JSON,
// "true" as a string, a missing field — means false, and sets stay hidden.
// The server environment remains the only authority; this only decides what
// a browser displays, and every order is re-checked server-side.
//
// One request is shared by every caller (in-flight de-duplication) and the
// answer is cached briefly, so pages do not refetch it per product.

import { useEffect, useState } from "react";

export const SET_AVAILABILITY_PATH = "/api/storefront/set-availability";
const CACHE_MS = 60 * 1000;

let cached: { at: number; value: boolean } | null = null;
let inFlight: Promise<boolean> | null = null;

/** Strict reading of the endpoint's answer. */
export function parseSetAvailability(ok: boolean, body: unknown): boolean {
  return ok && !!body && typeof body === "object" && (body as { purchasable?: unknown }).purchasable === true;
}

export function fetchSetPurchasable(): Promise<boolean> {
  if (cached && Date.now() - cached.at < CACHE_MS) return Promise.resolve(cached.value);
  if (inFlight) return inFlight;
  inFlight = (async () => {
    let value = false;
    try {
      const res = await fetch(SET_AVAILABILITY_PATH, { cache: "no-store" });
      const body = await res.json().catch(() => null);
      value = parseSetAvailability(res.ok, body);
    } catch {
      value = false;
    }
    cached = { at: Date.now(), value };
    inFlight = null;
    return value;
  })();
  return inFlight;
}

/** Test-only: forget the cached answer. */
export function resetSetAvailabilityCache(): void {
  cached = null;
  inFlight = null;
}

/** The gate value for a component: false until (and unless) the server says true. */
export function useSetPurchasable(): boolean {
  const [value, setValue] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void fetchSetPurchasable().then((v) => {
      if (!cancelled) setValue(v);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return value;
}
