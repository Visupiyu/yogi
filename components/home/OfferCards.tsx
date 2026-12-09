"use client";

import Image from "next/image";
import Link from "next/link";

const offers = [
  {
    title: "Accessories",
    subtitle: "Mobile, computer and camera accessories and parts",
    badge: "NEW CATEGORY",
    image: "/categories/accessories.jpg",
    link: "/category/Accessories",
  },
  {
    title: "Pet Supplies & Toys",
    subtitle: "Discover everyday pet essentials and playtime favourites",
    badge: "EXPLORE MORE",
    image: "/categories/pet-supplies.jpg",
    link: "/category/Pet Supplies",
  },
];

export default function OfferCards() {
  return (
    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
      {offers.map((offer) => (
        <Link
          key={offer.title}
          href={offer.link}
          className="group relative block h-[170px] overflow-hidden rounded-3xl shadow-lg transition-all duration-300 hover:shadow-2xl"
        >
          <Image
            src={offer.image}
            alt={offer.title}
            fill
            sizes="(max-width: 768px) 100vw, 50vw"
            className="object-cover transition duration-500 group-hover:scale-105"
          />
          <div className="absolute inset-0 bg-gradient-to-r from-black/80 via-black/45 to-transparent" />
          <div className="relative z-10 flex h-full flex-col justify-center p-4 text-white">
            <span className="mb-3 inline-block w-fit rounded-full bg-yellow-400 px-3 py-1 text-xs font-bold text-black">
              {offer.badge}
            </span>
            <h2 className="mb-1 text-2xl font-bold">{offer.title}</h2>
            <p className="mb-3 text-sm font-semibold">{offer.subtitle}</p>
            <span className="w-fit rounded-xl bg-gradient-to-r from-green-600 to-blue-600 px-5 py-3 font-semibold text-white shadow-lg transition group-hover:from-green-500 group-hover:to-blue-500">
              Shop Now →
            </span>
          </div>
        </Link>
      ))}
    </div>
  );
}
