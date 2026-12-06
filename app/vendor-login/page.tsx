"use client";

import { useEffect, useState } from "react";
import { signInWithEmailAndPassword, signOut } from "firebase/auth";
import { collection, getDocs, query, where } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import {
  requestVerificationEmail,
  verificationEmailMessage,
} from "@/lib/sendVerificationEmail";
import { VERIFICATION_EMAIL_LIMITS } from "@/lib/verificationEmailPolicy";
import { useRouter } from "next/navigation";
import Link from "next/link";
import Image from "next/image";
import { kycStatusOf } from "@/lib/sellerKyc";

// Sign-out that never throws, so a failure here can't skip the rest of a
// gate. An unverified seller must never be left signed in.
async function safeSignOut() {
  try {
    await signOut(auth);
  } catch (error) {
    console.error("Seller sign-out failed:", error instanceof Error ? error.name : "error");
  }
}

export default function VendorLoginPage() {
  const router = useRouter();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  // Email-verification gate. Logging in while unverified never sends an email
  // by itself (that used to fire on every attempt and could trip Firebase's
  // throttling); the seller asks for one explicitly. The server enforces the
  // cooldown — the countdown here only mirrors it.
  const [verifyPending, setVerifyPending] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendNotice, setResendNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());

 useEffect(() => {
  const vendor = localStorage.getItem("vendor");

  if (vendor && auth.currentUser) {
    router.push("/seller");
  }
}, [router]);

  useEffect(() => {
    if (cooldownUntil <= Date.now()) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= cooldownUntil) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownUntil]);

  const cooldownLeft = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));

  // Explicit resend. The seller is NOT kept signed in while the panel is
  // shown, so this signs in again with the entered credentials, asks the
  // server for one email, and always signs out again.
  const resendVerification = async () => {
    if (resending || cooldownUntil > Date.now()) return;
    if (!email || !password) {
      setResendNotice({ ok: false, text: "Enter your email and password above, then request the email." });
      return;
    }
    setResending(true);
    setResendNotice(null);
    try {
      const cred = await signInWithEmailAndPassword(auth, email.trim().toLowerCase(), password.trim());
      if (cred.user.emailVerified) {
        setVerifyPending(false);
        setResendNotice({ ok: true, text: "Your email address is verified. Please log in." });
        return;
      }
      const result = await requestVerificationEmail(cred.user);
      setResendNotice({ ok: result.ok, text: verificationEmailMessage(result) });
      const waitSec =
        result.retryAfterSec ?? (result.code === "SENT" ? VERIFICATION_EMAIL_LIMITS.cooldownMs / 1000 : 0);
      if (waitSec > 0) {
        setNow(Date.now());
        setCooldownUntil(Date.now() + waitSec * 1000);
      }
    } catch (err: any) {
      setResendNotice({
        ok: false,
        text:
          err?.code === "auth/invalid-credential"
            ? "Invalid email or password."
            : "We couldn't send the verification email right now. Please try again later.",
      });
    } finally {
      await safeSignOut();
      setResending(false);
    }
  };

  const loginVendor = async () => {
    if (!email || !password) {
      alert("Fill All Fields");
      return;
    }

    try {
      setLoading(true);

      const userCredential = await signInWithEmailAndPassword(
  auth,
  email.trim().toLowerCase(),
  password.trim()
);

      if (!userCredential.user.emailVerified) {
        // Verification gate: always signed out, whatever happens. No email
        // is sent automatically — the panel offers an explicit resend.
        try {
          setResendNotice(null);
          setVerifyPending(true);
        } finally {
          await safeSignOut();
        }
        return;
      }
      setVerifyPending(false);

      // firestore.rules gates vendors reads on resource.data.uid, not
      // email -- a query filtered on a different field than what the
      // rule checks makes Firestore reject the whole query as unprovably
      // safe ("Missing or insufficient permissions"), even for the
      // vendor's own document.
      const vendorQuery = query(
        collection(db, "vendors"),
        where("uid", "==", userCredential.user.uid)
      );

      const snapshot = await getDocs(vendorQuery);

      if (snapshot.empty) {
        // Verified sign-in account, but no seller record: usually a
        // registration that failed after the account was created. The gate
        // is unchanged (signed out, no access) — only the message explains
        // what to do instead of a bare "not found".
        await safeSignOut();
        alert(
          "We couldn't find a seller registration for this account.\n\nIf your seller registration did not finish, please contact YOMICO support with this email address."
        );
        return;
      }

      const vendorData = snapshot.docs[0].data();

      const kycStatus = kycStatusOf(vendorData);

      // Blocked always wins: KYC review never lifts a block.
      if (vendorData.status === "Blocked") {
        await signOut(auth);
        alert("Your vendor account has been blocked. Please contact support.");
        return;
      }

      // Pending or Rejected KYC: stay signed in and go to the KYC status page,
      // where a rejected seller sees the reason and can correct and resubmit
      // (app/seller-kyc). The seller dashboard itself stays closed until an
      // admin approves (app/seller/layout.js re-checks on every load).
      if (kycStatus !== "Approved") {
        localStorage.removeItem("vendor");
        router.replace("/seller-kyc");
        return;
      }

      if (vendorData.status === "Pending") {
        await signOut(auth);
        alert("Vendor Approval Pending");
        return;
      }

      if (vendorData.status === "Rejected") {
        await signOut(auth);
        alert("Vendor Account Rejected");
        return;
      }


     // Clear previous customer/admin session
localStorage.removeItem("user");
localStorage.removeItem("admin");

// Save seller session
localStorage.setItem(
  "vendor",
  JSON.stringify({
    uid: userCredential.user.uid,
    email: userCredential.user.email,
    vendorId: snapshot.docs[0].id,
    businessName: vendorData.businessName,
    commissionRate: 0, // YOMICO charges sellers 0% commission
    pendingPayout: vendorData.pendingPayout || 0,
    totalSales: vendorData.totalSales || 0,
    totalOrders: vendorData.totalOrders || 0,
    totalRevenue: vendorData.totalRevenue || 0,
  })
);

      alert("Vendor Login Successful");
     router.replace("/seller");
    } catch (err: any) {
      // A failure after sign-in must not leave a half-checked session behind.
      await safeSignOut();
      if (err?.code === "auth/invalid-credential") {
        alert("Invalid email or password");
      } else {
        // Never show raw error text; the code is enough to diagnose.
        console.error("Seller login failed:", err?.code || (err instanceof Error ? err.name : "error"));
        alert("Unable to sign in. Please try again.");
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-gray-50 pb-16">

      {/* HERO */}
      <div className="bg-gradient-to-r from-green-600 to-blue-600 text-white">
        <div className="max-w-5xl mx-auto px-6 py-12">

          <Link href="/sell" className="text-sm text-white/80 hover:text-white hover:underline">
            ← Sell on YOMICO
          </Link>

          <div className="mt-4 flex items-center gap-5">
            <Image
              src="/logo.png"
              alt="YOMICO"
              width={90}
              height={90}
              className="h-16 w-16 md:h-20 md:w-20 object-contain rounded-2xl bg-white p-2"
            />

            <div>
              <p className="text-sm uppercase tracking-widest opacity-80">
                YOMICO Seller Portal
              </p>
              <h1 className="text-3xl md:text-4xl font-bold">
                Seller Login
              </h1>
            </div>
          </div>

          <p className="mt-4 max-w-xl opacity-90">
            Login to your YOMICO seller account and manage your business.
          </p>

        </div>
      </div>

      {/* LOGIN FORM */}
      <div className="max-w-5xl mx-auto px-6 -mt-8">
        <div className="max-w-xl mx-auto bg-white rounded-2xl shadow-lg p-8">

          <div className="space-y-5">
            <div>
              <label className="block text-sm font-semibold text-gray-700 mb-2">
                Email Address
              </label>
              <input
                type="email" autoComplete="email" autoCapitalize="none" autoCorrect="off"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setVerifyPending(false);
                  setResendNotice(null);
                }}
                className="w-full p-4 border rounded-xl outline-none focus:ring-2 focus:ring-green-500"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-2">
                <label className="text-sm font-semibold text-gray-700">
                  Password
                </label>

                <Link
                  href="/vendor-forgot-password"
                  className="text-sm py-2 -my-2 text-blue-600 hover:text-blue-700 hover:underline"
                >
                  Forgot Password?
                </Link>
              </div>

              <div className="relative">
                <input
                  type={showPassword ? "text" : "password"}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full p-4 border rounded-xl outline-none focus:ring-2 focus:ring-green-500 pr-16"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-1 top-1/2 -translate-y-1/2 px-3 py-2 text-sm text-gray-500 hover:text-gray-700"
                >
                  {showPassword ? "Hide" : "Show"}
                </button>
              </div>
            </div>
          </div>

          <button
            onClick={loginVendor}
            disabled={loading}
            className={`w-full text-white py-4 rounded-xl mt-8 text-lg font-bold ${
              loading
                ? "bg-gray-400"
                : "bg-gradient-to-r from-green-600 to-blue-600 hover:from-green-500 hover:to-blue-500"
            }`}
          >
            {loading ? "Authenticating..." : "Login to Seller Account"}
          </button>

          {verifyPending && (
            <div role="status" className="mt-6 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
              <p className="font-semibold">Please verify your email address</p>
              <p className="mt-1">
                Your seller account&apos;s email isn&apos;t verified yet. Open the verification link we
                emailed you (check your spam or junk folder too), then log in again here.
              </p>
              <button
                type="button"
                onClick={resendVerification}
                disabled={resending || cooldownLeft > 0}
                className="mt-3 rounded-lg bg-amber-600 px-4 py-2 font-semibold text-white hover:bg-amber-700 disabled:opacity-60"
              >
                {resending
                  ? "Sending…"
                  : cooldownLeft > 0
                    ? `Resend available in ${cooldownLeft}s`
                    : "Resend verification email"}
              </button>
            </div>
          )}

          {resendNotice && (
            <p
              role="status"
              className={`mt-3 text-sm ${resendNotice.ok ? "text-green-700" : "text-red-700"}`}
            >
              {resendNotice.text}
            </p>
          )}

          <div className="flex items-center gap-4 my-6">
            <div className="h-px flex-1 bg-gray-200" />
            <span className="text-xs font-semibold text-gray-400">OR</span>
            <div className="h-px flex-1 bg-gray-200" />
          </div>

          <Link
            href="/vendor-register"
            className="block w-full text-center border-2 border-blue-600 text-blue-600 py-4 rounded-xl font-bold hover:bg-blue-50"
          >
            Create Seller Account
          </Link>

          <div className="mt-6 flex items-start gap-3 rounded-xl bg-gray-50 p-4">
            <span className="text-lg">🔒</span>
            <div>
              <p className="font-semibold text-gray-800 text-sm">
                Secure Seller Login
              </p>
              <p className="text-sm text-gray-500">
                Your account information is protected using secure authentication.
              </p>
            </div>
          </div>

          <p className="text-center mt-6 text-sm text-gray-500">
            Need help?{" "}
            <Link href="/sell#contact" className="font-semibold text-blue-600 hover:underline">
              Contact Seller Support
            </Link>
          </p>

        </div>
      </div>

    </div>
  );
}
