// UPI VPA (payee address) policy for the PUBLIC settings/global document.
//
// settings/global is publicly readable. A VPA belongs there only while
// Pay-on-Delivery UPI collection is switched ON (customers / riders need it to
// pay). When UPI is OFF the VPA is removed from the public document — not kept
// "inactive" — and readers never surface it. When ON, it must be a
// well-formed VPA. firestore.rules (settings) enforces the same pair, and the
// cleanup tool removes a VPA left on a disabled document.
//
// Dependency-free: admin page, readers, scripts and tests share it.

/** name@handle — mirrors the regex in firestore.rules isValidPublicUpiSettings(). */
export const UPI_VPA_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._-]{1,255}@[A-Za-z][A-Za-z0-9]{1,63}$";
const VPA = new RegExp(UPI_VPA_PATTERN);

export function isValidUpiVpa(value: unknown): value is string {
  return typeof value === "string" && VPA.test(value);
}

/** The VPA a reader may use: only when UPI is enabled and the VPA is valid. */
export function activeUpiVpa(data: { upiEnabled?: unknown; upiVpa?: unknown } | null | undefined): string {
  return data?.upiEnabled === true && isValidUpiVpa(data.upiVpa) ? data.upiVpa : "";
}
