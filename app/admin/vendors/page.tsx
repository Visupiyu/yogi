"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { collection, getDocs, updateDoc, doc, setDoc } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import { toast } from "sonner";
import {
  MAX_STATUS_UIDS,
  adminResendMessage,
  type SellerEmailState,
} from "@/lib/adminSellerVerification";
import { logAdminAction } from "@/lib/auditLog";
import { kycStatusOf } from "@/lib/sellerKyc";
import { publicProfileFromVendor } from "@/lib/sellerPublicProfile";

type Vendor = {
  id: string;
  uid: string;
  fullName: string;
  businessName: string;
  email: string;
  businessPhone: string;
  gstNumber: string;
  city: string;
  state: string;
  status: string;
  kycStatus: string;
};

export default function AdminVendorsPage() {
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [backfilling, setBackfilling] = useState(false);
  // Firebase Auth email-verification state per seller uid (server-checked,
  // no addresses), the uid whose resend is in flight, and the last resend
  // outcome per uid.
  const [emailStates, setEmailStates] = useState<Record<string, SellerEmailState>>({});
  const [emailStatesError, setEmailStatesError] = useState(false);
  const [resendingUid, setResendingUid] = useState<string | null>(null);
  const [resendResults, setResendResults] = useState<Record<string, { ok: boolean; text: string }>>({});

  useEffect(() => {
    loadVendors();
  }, []);

  const adminToken = async () => {
    const token = await auth.currentUser?.getIdToken();
    if (!token) throw new Error("not signed in");
    return token;
  };

  const loadEmailStates = async (uids: string[]) => {
    const unique = [...new Set(uids.filter(Boolean))];
    if (unique.length === 0) return;
    try {
      const token = await adminToken();
      const merged: Record<string, SellerEmailState> = {};
      for (let i = 0; i < unique.length; i += MAX_STATUS_UIDS) {
        const res = await fetch("/api/admin/sellers/verification-status", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ uids: unique.slice(i, i + MAX_STATUS_UIDS) }),
        });
        if (!res.ok) throw new Error(`status ${res.status}`);
        const data = (await res.json()) as { statuses?: Record<string, SellerEmailState> };
        Object.assign(merged, data.statuses ?? {});
      }
      setEmailStates(merged);
      setEmailStatesError(false);
    } catch (error) {
      console.error("Email verification status failed:", error instanceof Error ? error.message : "error");
      setEmailStatesError(true);
    }
  };

  const resendVerification = async (vendor: Vendor) => {
    if (!vendor.uid || resendingUid) return;
    setResendingUid(vendor.uid);
    try {
      const token = await adminToken();
      const res = await fetch(
        `/api/admin/sellers/${encodeURIComponent(vendor.uid)}/verification-email`,
        { method: "POST", headers: { Authorization: `Bearer ${token}` } }
      );
      const data = (await res.json().catch(() => ({}))) as { code?: string; retryAfterSec?: number };
      const code = data.code ?? "INTERNAL_ERROR";
      const ok = code === "SENT" || code === "ALREADY_VERIFIED";
      const text = adminResendMessage(code, data.retryAfterSec);
      setResendResults((prev) => ({ ...prev, [vendor.uid]: { ok, text } }));
      if (code === "ALREADY_VERIFIED") {
        setEmailStates((prev) => ({ ...prev, [vendor.uid]: "VERIFIED" }));
      }
      if (ok) toast.success(text);
      else toast.error(text);
    } catch {
      const text = adminResendMessage("INTERNAL_ERROR");
      setResendResults((prev) => ({ ...prev, [vendor.uid]: { ok: false, text } }));
      toast.error(text);
    } finally {
      setResendingUid(null);
    }
  };

  const emailBadge = (state: SellerEmailState | undefined) => {
    switch (state) {
      case "VERIFIED":
        return { text: "Email verified", cls: "bg-green-100 text-green-700" };
      case "UNVERIFIED":
        return { text: "Email not verified", cls: "bg-orange-100 text-orange-700" };
      case "NO_ACCOUNT":
        return { text: "No sign-in account", cls: "bg-gray-200 text-gray-700" };
      case "NO_EMAIL":
        return { text: "No email on account", cls: "bg-gray-200 text-gray-700" };
      case "DISABLED":
        return { text: "Account disabled", cls: "bg-gray-200 text-gray-700" };
      default:
        return emailStatesError
          ? { text: "Email status unavailable", cls: "bg-gray-100 text-gray-500" }
          : { text: "Checking email…", cls: "bg-gray-100 text-gray-500" };
    }
  };

  const loadVendors = async () => {
    try {
      const snapshot = await getDocs(collection(db, "vendors"));
      const items: Vendor[] = [];
      snapshot.forEach((docSnap) => {
        const data: any = docSnap.data();
        items.push({
          id: docSnap.id,
          uid: data.uid || "",
          fullName: data.fullName || "-",
          businessName: data.businessName || data.storeName || "-",
          email: data.email || "-",
          businessPhone: data.businessPhone || "-",
          gstNumber: data.gstNumber || "-",
          city: data.city || "-",
          state: data.state || "-",
          status: data.status || "Pending",
          kycStatus: kycStatusOf(data),
        });
      });
      setVendors(items);
      // Not awaited: the table renders at once; badges fill in after.
      void loadEmailStates(items.map((v) => v.uid));
    } catch (error) {
      console.error(error);
      toast.error("Couldn't load this page's data. Please check your connection and refresh to try again.");
    } finally {
      setLoading(false);
    }
  };

  const filtered = vendors.filter(
    (vendor) =>
      vendor.fullName.toLowerCase().includes(search.toLowerCase()) ||
      vendor.businessName.toLowerCase().includes(search.toLowerCase()) ||
      vendor.email.toLowerCase().includes(search.toLowerCase())
  );

  // Block / Unblock only. Approving or rejecting a seller is a KYC decision
  // and goes through Admin -> Vendor KYC (app/api/admin/kyc/decision), which
  // records the reviewer and the rejection reason the seller then sees and
  // can resubmit against. This page never writes kycStatus. Unblocking
  // restores the status that matches the seller's KYC state (the same
  // pairing lib/sellerKyc.ts#accountStatusFor uses), so it can never approve a
  // seller whose KYC was not approved. firestore.rules enforces both.
  const updateVendorStatus = async (vendor: Vendor, status: string) => {
    try {
      await updateDoc(doc(db, "vendors", vendor.id), { status });
      if (vendor.uid) {
        await setDoc(
          doc(db, "vendors_public", vendor.uid),
          { status },
          { merge: true }
        );
      }
      await logAdminAction("vendor_status_change", vendor.id, {
        oldStatus: vendor.status,
        newStatus: status,
      });
      toast.success(`Vendor ${status}.`);
      loadVendors();
    } catch (error) {
      console.error(error);
      toast.error("Update failed.");
    }
  };

  const backfillPublicProfiles = async () => {
    // One-time migration: vendors registered before the vendors_public
    // mirror existed have no public-safe profile yet, so they're invisible
    // on /store, /seller/[id] and the homepage Top Vendors strip. Safe to
    // re-run any time (idempotent merge writes).
    setBackfilling(true);
    try {
      const snapshot = await getDocs(collection(db, "vendors"));
      let count = 0;
      for (const vendorDoc of snapshot.docs) {
        const data: any = vendorDoc.data();
        if (!data.uid) continue;
        // Public fields only (lib/sellerPublicProfile.ts): the profile is
        // world-readable, so the owner's name, email, phone and the sales /
        // revenue counters stay in the private vendors record. A merge write
        // does not remove fields an older profile may still hold — see the
        // H1 cleanup plan.
        await setDoc(
          doc(db, "vendors_public", data.uid),
          publicProfileFromVendor(data, {
            uid: data.uid,
            status: data.status || "Pending",
            rating: data.rating || 0,
            createdAt: data.createdAt || null,
          }),
          { merge: true }
        );
        count++;
      }
      toast.success(`Backfilled ${count} vendor public profiles.`);
    } catch (error) {
      console.error(error);
      toast.error("Backfill failed.");
    } finally {
      setBackfilling(false);
    }
  };

  const exportCSV = () => {
    const rows = [
      ["Vendor", "Business", "Email", "Phone", "GST", "City", "State", "Status"],
      ...filtered.map((v) => [
        v.fullName,
        v.businessName,
        v.email,
        v.businessPhone,
        v.gstNumber,
        v.city,
        v.state,
        v.status,
      ]),
    ];
    const csv = rows.map((r) => r.join(",")).join("\n");
    const blob = new Blob([csv], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "vendors.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  const badge = (status: string) =>
    status === "Approved"
      ? "bg-green-100 text-green-700"
      : status === "Rejected"
      ? "bg-red-100 text-red-700"
      : status === "Blocked"
      ? "bg-gray-200 text-gray-700"
      : "bg-yellow-100 text-yellow-700";

  const count = (s: string) => vendors.filter((v) => v.status === s).length;

  return (
    <div className="min-h-screen bg-gray-100 p-6">
      <div className="max-w-7xl mx-auto">
        <div className="bg-gradient-to-r from-green-600 to-blue-600 text-white rounded-3xl p-8 mb-8">
          <h1 className="text-4xl font-bold">🏪 Vendor Management</h1>
          <p className="mt-2 opacity-90">Manage all marketplace vendors</p>
        </div>

        <div className="flex justify-end gap-3 mb-6">
          <button
            onClick={backfillPublicProfiles}
            disabled={backfilling}
            className="bg-blue-600 hover:bg-blue-700 disabled:opacity-50 transition text-white px-6 py-3 rounded-xl"
            title="One-time: populate public storefront profiles for vendors that registered before this existed"
          >
            {backfilling ? "Backfilling..." : "🔄 Backfill Public Profiles"}
          </button>
          <button
            onClick={exportCSV}
            className="bg-green-600 hover:bg-green-700 transition text-white px-6 py-3 rounded-xl"
          >
            📥 Export CSV
          </button>
        </div>

        <div className="grid grid-cols-2 md:grid-cols-4 gap-5 mb-8">
          <div className="bg-white rounded-2xl p-6 shadow">
            <p>Total Vendors</p>
            <h2 className="text-3xl font-bold">{vendors.length}</h2>
          </div>
          <div className="bg-white rounded-2xl p-6 shadow">
            <p>Approved</p>
            <h2 className="text-3xl font-bold text-green-600">
              {count("Approved")}
            </h2>
          </div>
          <div className="bg-white rounded-2xl p-6 shadow">
            <p>Pending</p>
            <h2 className="text-3xl font-bold text-yellow-600">
              {count("Pending")}
            </h2>
          </div>
          <div className="bg-white rounded-2xl p-6 shadow">
            <p>Rejected</p>
            <h2 className="text-3xl font-bold text-red-600">
              {count("Rejected")}
            </h2>
          </div>
        </div>

        <input
          placeholder="Search vendor..."
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="w-full border rounded-xl p-4 mb-6"
        />

        {loading ? (
          <div className="bg-white rounded-2xl p-10 text-center">Loading...</div>
        ) : (
          <div className="bg-white rounded-2xl shadow overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b bg-gray-100">
                  <th className="p-4 text-left">Vendor</th>
                  <th className="p-4 text-left">Business</th>
                  <th className="p-4 text-left">Email</th>
                  <th className="p-4 text-left">Phone</th>
                  <th className="p-4 text-left">GST</th>
                  <th className="p-4 text-left">Location</th>
                  <th className="p-4 text-left">Status</th>
                  <th className="p-4 text-left">Actions</th>
                </tr>
              </thead>
              <tbody>
                {filtered.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="text-center py-10 text-gray-500">
                      No vendors found.
                    </td>
                  </tr>
                ) : (
                  filtered.map((vendor) => (
                    <tr
                      key={vendor.id}
                      className="border-b align-top hover:bg-gray-50"
                    >
                      <td className="p-4">{vendor.fullName}</td>
                      <td>{vendor.businessName}</td>
                      <td>{vendor.email}</td>
                      <td>{vendor.businessPhone}</td>
                      <td>{vendor.gstNumber}</td>
                      <td>
                        {vendor.city}, {vendor.state}
                      </td>
                      <td>
                        <span
                          className={`px-3 py-1 rounded-full text-sm font-semibold ${badge(
                            vendor.status
                          )}`}
                        >
                          {vendor.status}
                        </span>
                        <div className="text-xs text-gray-500 mt-1">
                          KYC: {vendor.kycStatus}
                        </div>
                        {vendor.uid && (
                          <span
                            className={`inline-block mt-1 px-2 py-0.5 rounded-full text-xs font-semibold ${emailBadge(emailStates[vendor.uid]).cls}`}
                          >
                            {emailBadge(emailStates[vendor.uid]).text}
                          </span>
                        )}
                      </td>
                      <td>
                        <div className="flex flex-wrap gap-2">
                          <Link
                            href="/admin/kyc"
                            className="bg-blue-600 hover:bg-blue-700 transition text-white px-3 py-1 rounded-lg"
                          >
                            Review KYC
                          </Link>
                          <button
                            onClick={() =>
                              updateVendorStatus(
                                vendor,
                                vendor.status === "Blocked"
                                  ? vendor.kycStatus
                                  : "Blocked"
                              )
                            }
                            className="bg-gray-700 hover:bg-gray-800 transition text-white px-3 py-1 rounded-lg"
                          >
                            {vendor.status === "Blocked" ? "Unblock" : "Block"}
                          </button>
                          {/* Only for sellers the server reports as not yet
                              verified; never shown for verified accounts. */}
                          {vendor.uid && emailStates[vendor.uid] === "UNVERIFIED" && (
                            <button
                              onClick={() => resendVerification(vendor)}
                              disabled={resendingUid !== null}
                              className="bg-orange-600 hover:bg-orange-700 disabled:opacity-50 transition text-white px-3 py-1 rounded-lg"
                            >
                              {resendingUid === vendor.uid
                                ? "Sending..."
                                : "Resend Verification Email"}
                            </button>
                          )}
                        </div>
                        {vendor.uid && resendResults[vendor.uid] && (
                          <p
                            className={`text-xs mt-2 max-w-xs ${resendResults[vendor.uid].ok ? "text-green-700" : "text-red-700"}`}
                          >
                            {resendResults[vendor.uid].text}
                          </p>
                        )}

                        <div className="flex gap-3 mt-3 text-sm">
                          <Link
                            href={`/store/${vendor.uid}`}
                            className="text-blue-600 font-semibold hover:underline"
                          >
                            Products
                          </Link>
                          <Link
                            href={`/admin/payouts`}
                            className="text-green-600 font-semibold hover:underline"
                          >
                            Earnings
                          </Link>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
