"use client";

import Image from "next/image";
import Link from "next/link";

export default function PromoBanner({
  image = "/YOMICO Everyday Essentials Banner.png",
  link = "/search",
  alt = "YOMICO Everyday Essentials",
}) {
  return (
    <section className="mx-auto max-w-7xl px-3 py-5 sm:px-4 sm:py-7">
      <Link
        href={link}
        aria-label={alt}
        className="relative block aspect-[16/5] min-h-[150px] max-h-[360px] overflow-hidden rounded-2xl bg-[#f5f3ef] shadow-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-orange-500"
      >
        <Image
          src={image}
          alt={alt}
          fill
          sizes="(max-width: 768px) 100vw, 1280px"
          className="object-contain"
        />
      </Link>
    </section>
  );
}
