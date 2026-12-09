"use client";

import Image from "next/image";
import Link from "next/link";

export default function HeroSlider() {
  return (
    <Link
      href="/search"
      aria-label="Explore the YOMICO Fall Fashion Sale"
      className="relative block w-full aspect-[16/5] min-h-[150px] max-h-[420px] overflow-hidden rounded-2xl bg-[#f5f3ef] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-orange-500"
    >
      <Image
        src="/YOMICO Fall Fashion Sale Banner.png"
        alt="YOMICO Fall Fashion Sale"
        fill
        priority
        sizes="(max-width: 768px) 100vw, 1280px"
        className="object-contain"
      />
    </Link>
  );
}
