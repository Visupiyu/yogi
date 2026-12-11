// SERVER-SIDE resolution of the customer's delivery address for a web order.
//
// The checkout sends ONLY the id of the saved address the customer selected.
// The server loads that document with the Admin SDK, proves the signed-in
// customer owns it, validates it, and derives the canonical delivery address
// and GST state from it. Nothing the request says about the name, phone,
// address, state or customer is trusted as proof of anything.
//
// Ownership matches firestore.rules (addresses) and lib/account/accountServer:
//   - userId equal to the verified uid, or
//   - userEmail equal to the verified token email AND no userId naming a
//     different account.
// Another customer's address and a missing address get the SAME answer, so an
// address id cannot be probed.
//
// The snapshot is immutable once written: COD stores it on the order, an
// online payment stores it on its payment intent and the order is finalised
// from that copy — a later edit of the saved address never reaches the order.

import type { Firestore } from "firebase-admin/firestore";
import { validateAddressForm } from "@/lib/addressForm";
import { gstStateCodeFromName, gstStateName } from "@/lib/tax/gstStateCodes";

export const ADDRESS_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export type DeliveryAddressSnapshot = {
  source: "saved-address";
  addressId: string;
  fullName: string;
  phone: string;
  addressLine1: string;
  addressLine2: string;
  landmark: string;
  city: string;
  /** As the customer's address has it. */
  state: string;
  pincode: string;
  /** GST state code derived on the server; null when the state is not recognised. */
  stateCode: string | null;
  stateName: string | null;
  /** The single-line form the order's legacy `address` field has always held. */
  formatted: string;
};

export type ResolvedAddress =
  | { ok: true; address: DeliveryAddressSnapshot }
  | { ok: false; status: number; error: string };

type Who = { uid: string; email: string | null | undefined };
type Doc = Record<string, unknown>;
const str = (v: unknown, max = 300) => (typeof v === "string" ? v.trim().slice(0, max) : "");

const NOT_FOUND: ResolvedAddress = {
  ok: false,
  status: 404,
  error: "That delivery address was not found. Please choose an address from your address book.",
};

/** Whether `who` owns this address document (same test as the rules). */
export function ownsAddress(doc: Doc, who: Who): boolean {
  const userId = typeof doc.userId === "string" ? doc.userId : "";
  if (userId) return userId === who.uid;
  const email = typeof doc.userEmail === "string" ? doc.userEmail : "";
  return !!email && !!who.email && email === who.email;
}

/** Pure: ownership + validation + the canonical snapshot. */
export function deliveryAddressFromDoc(addressId: string, doc: Doc | null | undefined, who: Who): ResolvedAddress {
  if (!doc || !ownsAddress(doc, who)) return NOT_FOUND;
  const fields = {
    fullName: str(doc.fullName, 100),
    phone: str(doc.phone, 15),
    addressLine1: str(doc.addressLine1),
    addressLine2: str(doc.addressLine2),
    landmark: str(doc.landmark),
    city: str(doc.city, 100),
    state: str(doc.state, 100),
    pincode: str(doc.pincode, 10),
    type: "Home",
  };
  const problem = validateAddressForm(fields);
  if (problem) {
    return { ok: false, status: 400, error: `This address is incomplete: ${problem} Please edit it in your address book.` };
  }
  const stateCode = gstStateCodeFromName(fields.state);
  const formatted = [fields.addressLine1, fields.addressLine2, fields.landmark, fields.city, fields.state, fields.pincode]
    .filter((p) => p)
    .join(", ");
  return {
    ok: true,
    address: {
      source: "saved-address",
      addressId,
      fullName: fields.fullName,
      phone: fields.phone,
      addressLine1: fields.addressLine1,
      addressLine2: fields.addressLine2,
      landmark: fields.landmark,
      city: fields.city,
      state: fields.state,
      pincode: fields.pincode,
      stateCode,
      stateName: stateCode ? gstStateName(stateCode) : null,
      formatted,
    },
  };
}

/** Loads and resolves the saved address for an authenticated customer. */
export async function resolveDeliveryAddress(db: Firestore, who: Who, addressId: unknown): Promise<ResolvedAddress> {
  if (typeof addressId !== "string" || !ADDRESS_ID_PATTERN.test(addressId)) {
    return { ok: false, status: 400, error: "Please choose a delivery address." };
  }
  const snap = await db.collection("addresses").doc(addressId).get();
  return deliveryAddressFromDoc(addressId, snap.exists ? (snap.data() as Doc) : null, who);
}
