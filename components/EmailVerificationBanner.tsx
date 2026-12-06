"use client";

import { useEffect, useState } from "react";
import { onAuthStateChanged, type User } from "firebase/auth";
import { auth } from "@/lib/firebase";
import {
  requestVerificationEmail,
  verificationEmailMessage,
} from "@/lib/sendVerificationEmail";
import { VERIFICATION_EMAIL_LIMITS } from "@/lib/verificationEmailPolicy";
import { toast } from "sonner";

// Non-blocking reminder for customers with an unverified email —
// verification is enforced for Admin/Seller, but customers keep full
// access; this is just a nudge, dismissible per-account so it doesn't
// nag every page load once seen.
export default function EmailVerificationBanner() {
  const [user, setUser] = useState<User | null>(null);
  const [dismissed, setDismissed] = useState(true);
  const [sending, setSending] = useState(false);
  // Presentation only: the server enforces the cooldown (retryAfterSec).
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (cooldownUntil <= Date.now()) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= cooldownUntil) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [cooldownUntil]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      if (firebaseUser) {
        setDismissed(
          localStorage.getItem(`emailVerifyDismissed_${firebaseUser.uid}`) === "1"
        );
      }
    });
    return () => unsub();
  }, []);

  if (!user || user.emailVerified || dismissed) return null;

  const dismiss = () => {
    localStorage.setItem(`emailVerifyDismissed_${user.uid}`, "1");
    setDismissed(true);
  };

  const cooldownLeft = Math.max(0, Math.ceil((cooldownUntil - now) / 1000));

  const resend = async () => {
    if (sending || cooldownUntil > Date.now()) return;
    setSending(true);
    try {
      // Goes through the same server endpoint as signup, so the customer gets
      // the branded YOMICO email rather than Firebase's default — one system,
      // not two. Never throws; the message comes from the result code only.
      const result = await requestVerificationEmail(user);
      const message = verificationEmailMessage(result);
      if (result.ok) toast.success(message);
      else toast.error(message);
      const waitSec =
        result.retryAfterSec ?? (result.code === "SENT" ? VERIFICATION_EMAIL_LIMITS.cooldownMs / 1000 : 0);
      if (waitSec > 0) {
        setNow(Date.now());
        setCooldownUntil(Date.now() + waitSec * 1000);
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="bg-amber-50 border-b border-amber-200 text-amber-800 text-sm">
      <div className="max-w-7xl mx-auto px-4 py-2 flex items-center justify-center gap-3 flex-wrap text-center">
        <span>📧 Please verify your email address to secure your account.</span>
        <button
          onClick={resend}
          disabled={sending || cooldownLeft > 0}
          className="py-2 -my-2 font-semibold underline hover:text-amber-900 disabled:opacity-60"
        >
          {sending ? "Sending…" : cooldownLeft > 0 ? `Resend in ${cooldownLeft}s` : "Resend email"}
        </button>
        <button onClick={dismiss} className="px-2 py-2 -my-2 text-amber-600 hover:text-amber-900" aria-label="Dismiss">
          ✕
        </button>
      </div>
    </div>
  );
}
