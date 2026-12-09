"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useState } from "react";
import { DEFAULT_HIDDEN_CATEGORY_IDS, getHiddenCategoryIds } from "@/lib/catalog/categoryVisibility";

const categories = [
  { name: "Men Fashion", categoryName: "Men", rootId: "FASHION", image: "/man-fashion.jpg" },
  { name: "Women Fashion", categoryName: "Women", rootId: "FASHION", image: "/woman-fashion.jpg" },
  { name: "Grocery", categoryName: "Grocery", rootId: "GROCERY", image: "/Grocery.jpg" },
  { name: "Beauty", categoryName: "Beauty", rootId: "BEAUTY", image: "/beauty.jpg" },
  { name: "Accessories", categoryName: "Accessories", rootId: "ACCESSORIES", image: "/categories/accessories.jpg" },
  { name: "Pet Supplies", categoryName: "Pet Supplies", rootId: "PET_SUPPLIES", image: "/categories/pet-supplies.jpg" },
  { name: "Toys", categoryName: "Toys", rootId: "TOYS", image: "/categories/toys.jpg" },
  { name: "Sports", categoryName: "Sports", rootId: "SPORTS", image: "/categories/sports.jpg" },
  { name: "Health Care", categoryName: "Health Care", rootId: "HEALTH_CARE", image: "/categories/health-care.jpg" },
  { name: "Stationery", categoryName: "Stationery", rootId: "STATIONERY", image: "/categories/stationery.jpg" },
];

export default function FeaturedCategories() {
  const [hiddenIds, setHiddenIds] = useState<string[]>([...DEFAULT_HIDDEN_CATEGORY_IDS]);

  useEffect(() => {
    let active = true;
    getHiddenCategoryIds()
      .then((ids) => { if (active) setHiddenIds(ids); })
      .catch((error) => console.error("Unable to load category visibility", error));
    return () => { active = false; };
  }, []);

  const visibleCategories = categories.filter((category) => !hiddenIds.includes(category.rootId));

  return (
    <section className="mx-auto max-w-7xl px-3 py-5 sm:px-4">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
        {visibleCategories.map((category) => (
          <Link
            key={category.name}
            href={`/category/${encodeURIComponent(category.categoryName)}`}
            className="group overflow-hidden rounded-xl bg-white shadow-sm transition duration-300 hover:-translate-y-1 hover:shadow-lg"
          >
            <div className="relative aspect-[4/3] overflow-hidden bg-gray-100">
              <Image
                src={category.image}
                alt={category.name}
                fill
                sizes="(max-width: 640px) 50vw, (max-width: 1024px) 33vw, 20vw"
                className="object-cover transition duration-500 group-hover:scale-105"
              />
            </div>
            <div className="px-2 py-3 text-center">
              <h3 className="text-sm font-semibold text-gray-800">{category.name}</h3>
            </div>
          </Link>
        ))}
      </div>
    </section>
  );
}
