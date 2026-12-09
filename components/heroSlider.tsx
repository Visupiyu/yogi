"use client";

import Link from "next/link";
import Image from "next/image";
import { motion } from "framer-motion";

export default function HeroSlider() {
  return (
    <div className="relative w-full aspect-[3/1] min-h-[220px] max-h-[420px] overflow-hidden rounded-2xl bg-[#f5f3ef]">
      <Image
        src="/banners/fashion.jpg"
        alt="Discover fashion and everyday shopping at YOMICO"
        fill
        priority
        sizes="100vw"
        className="object-cover object-center"
      />

      <div className="absolute inset-0 bg-gradient-to-r from-[#101b36]/65 via-[#101b36]/20 to-transparent" />

      <motion.div
        initial={{ opacity: 0, x: -12 }}
        animate={{ opacity: 1, x: 0 }}
        transition={{ duration: 0.45 }}
        className="absolute inset-y-0 left-0 z-10 flex w-[62%] flex-col justify-center px-5 text-white sm:px-8 md:px-12"
      >
        <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-orange-200 sm:text-xs">
          YOMICO Marketplace
        </p>
        <h1 className="mt-2 max-w-xl text-xl font-extrabold leading-tight sm:text-3xl md:text-5xl">
          Everyday shopping, made simple.
        </h1>
        <p className="mt-2 max-w-md text-xs text-white/90 sm:mt-3 sm:text-sm md:text-base">
          Discover fashion, essentials and more from one place.
        </p>
        <Link
          href="/store"
          className="mt-4 inline-flex w-fit items-center rounded-full bg-[#f97316] px-4 py-2 text-xs font-bold text-white shadow-lg transition hover:bg-[#ea580c] sm:mt-6 sm:px-6 sm:py-3 sm:text-sm"
        >
          Shop Now
        </Link>
      </motion.div>
    </div>
  );
}
