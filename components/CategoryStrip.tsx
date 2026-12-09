"use client";

import Image from "next/image";
import Link from "next/link";
import { motion } from "framer-motion";
import { useEffect, useState } from "react";
import { DEFAULT_HIDDEN_CATEGORY_IDS, getHiddenCategoryIds } from "@/lib/catalog/categoryVisibility";

const categories = [
  { name: "Grocery", categoryName: "Grocery", image: "/Grocery.jpg", rootId: "GROCERY" },
  { name: "Men Fashion", categoryName: "Men", image: "/man-fashion.jpg", rootId: "FASHION" },
  { name: "Women Fashion", categoryName: "Women", image: "/woman-fashion.jpg", rootId: "FASHION" },
  { name: "Beauty", categoryName: "Beauty", image: "/beauty.jpg", rootId: "BEAUTY" },
  { name: "Accessories", categoryName: "Accessories", image: "/categories/accessories.jpg", rootId: "ACCESSORIES" },
  { name: "Pet Supplies", categoryName: "Pet Supplies", image: "/categories/pet-supplies.jpg", rootId: "PET_SUPPLIES" },
  { name: "Toys", categoryName: "Toys", image: "/categories/toys.jpg", rootId: "TOYS" },
  { name: "Sports", categoryName: "Sports", image: "/categories/sports.jpg", rootId: "SPORTS" },
  { name: "Health Care", categoryName: "Health Care", image: "/categories/health-care.jpg", rootId: "HEALTH_CARE" },
  { name: "Stationery", categoryName: "Stationery", image: "/categories/stationery.jpg", rootId: "STATIONERY" },
];

export default function CategoryStrip() {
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
    <section className="border-b border-gray-200 bg-gradient-to-r from-green-50 via-white to-blue-50">
      <div className="mx-auto flex max-w-7xl items-start justify-start gap-4 overflow-x-auto px-3 py-3 scrollbar-hide sm:justify-center sm:gap-5 md:gap-6">
        {visibleCategories.map((category) => (
          <motion.div key={category.name} whileHover={{ y: -3 }} whileTap={{ scale: 0.97 }}>
            <Link
              href={`/category/${encodeURIComponent(category.categoryName)}`}
              className="group flex min-w-[68px] shrink-0 flex-col items-center"
            >
              <div className="relative h-12 w-12 overflow-hidden rounded-full bg-white shadow-sm ring-1 ring-gray-200 transition group-hover:shadow-md md:h-14 md:w-14">
                <Image
                  src={category.image}
                  alt=""
                  fill
                  sizes="56px"
                  className="object-cover transition duration-300 group-hover:scale-110"
                />
              </div>
              <span className="mt-1.5 whitespace-nowrap text-xs font-semibold text-gray-700 transition group-hover:text-green-700">
                {category.name}
              </span>
            </Link>
          </motion.div>
        ))}
      </div>
    </section>
  );
}
