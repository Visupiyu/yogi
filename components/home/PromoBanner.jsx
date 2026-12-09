"use client";

import Link from "next/link";
import Image from "next/image";

type PromoBannerProps = {
  badge?: string;
  title?: string;
  subtitle?: string;
  image?: string;
  button1?: string;
  button2?: string;
  link1?: string;
  link2?: string;
};

export default function PromoBanner({
  badge = "YOMICO MARKETPLACE",
  title = "Discover more. Shop everything in one place.",
  subtitle = "Explore products from independent sellers across the categories you love.",
  image = "/banners/fashion.jpg",
  button1 = "Shop Collection",
  button2 = "Browse Stores",
  link1 = "/store",
  link2 = "/store",
}: PromoBannerProps) {
  return (
    <section className="mx-auto max-w-7xl px-3 py-5 sm:px-4 sm:py-7">
      <div className="relative isolate min-h-[270px] overflow-hidden rounded-2xl bg-[#14213d] shadow-lg sm:min-h-[300px] lg:min-h-[340px]">
        <Image
          src={image}
          alt=""
          fill
          sizes="(max-width: 768px) 100vw, 1280px"
          className="object-cover object-center"
        />
        <div className="absolute inset-0 bg-gradient-to-r from-[#101b36]/95 via-[#101b36]/75 to-[#101b36]/15" />
        <div className="relative z-10 flex min-h-[270px] max-w-2xl flex-col justify-center px-6 py-8 text-white sm:min-h-[300px] sm:px-10 lg:min-h-[340px] lg:px-14">
          <span className="w-fit rounded-full border border-white/35 bg-white/10 px-3 py-1 text-[10px] font-bold uppercase tracking-[0.18em] text-orange-200 backdrop-blur-sm sm:text-xs">
            {badge}
          </span>
          <h2 className="mt-4 max-w-xl text-2xl font-extrabold leading-tight sm:text-3xl lg:text-5xl">
            {title}
          </h2>
          <p className="mt-3 max-w-lg text-sm leading-relaxed text-white/90 sm:text-base">
            {subtitle}
          </p>
          <div className="mt-6 flex flex-wrap gap-3">
            <Link
              href={link1}
              className="rounded-full bg-[#f97316] px-5 py-3 text-sm font-bold text-white shadow-md transition hover:bg-[#ea580c]"
            >
              {button1}
            </Link>
            <Link
              href={link2}
              className="rounded-full border border-white/80 bg-white/10 px-5 py-3 text-sm font-bold text-white backdrop-blur-sm transition hover:bg-white hover:text-[#14213d]"
            >
              {button2}
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}
