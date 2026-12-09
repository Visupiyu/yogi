"use client";

import Link from "next/link";
import { motion } from "framer-motion";
import { useEffect, useState } from "react";
import { DEFAULT_HIDDEN_CATEGORY_IDS, getHiddenCategoryIds } from "@/lib/catalog/categoryVisibility";

// `name` is shown to the user; `categoryName` is the real catalog node
// name used to resolve products (Men/Women are sub-categories of Fashion
// in the catalog, not their own top-level category — "Men Fashion" and
// "Women Fashion" don't exist as real category names, so linking to them
// directly always shows zero products).
const categories = [
  { name: "Grocery", categoryName: "Grocery", image: "https://cdn-icons-png.flaticon.com/512/3082/3082037.png", bg: "bg-green-100" },
  { name: "Men Fashion", categoryName: "Men", image: "https://cdn-icons-png.flaticon.com/512/892/892458.png", bg: "bg-blue-100" },
  { name: "Women Fashion", categoryName: "Women", image: "https://cdn-icons-png.flaticon.com/512/1785/1785210.png", bg: "bg-pink-100" },
  { name: "Kids Fashion", categoryName: "Kids Fashion", image: "https://cdn-icons-png.flaticon.com/512/3468/3468378.png", bg: "bg-orange-100" },
  { name: "Beauty", categoryName: "Beauty", image: "https://cdn-icons-png.flaticon.com/512/3050/3050153.png", bg: "bg-purple-100" },
  { name: "Electronics", categoryName: "Electronics", image: "https://cdn-icons-png.flaticon.com/512/1041/1041916.png", bg: "bg-cyan-100" },
  { name: "Furniture", categoryName: "Furniture", image: "https://cdn-icons-png.flaticon.com/512/3081/3081559.png", bg: "bg-yellow-100" },
  { name: "Mobiles", categoryName: "Mobiles", image: "https://cdn-icons-png.flaticon.com/512/545/545245.png", bg: "bg-red-100" },
  { name: "Appliances", categoryName: "Appliances", image: "https://cdn-icons-png.flaticon.com/512/3659/3659898.png", bg: "bg-gray-100" },
  { name: "Books", categoryName: "Books", image: "https://cdn-icons-png.flaticon.com/512/3145/3145765.png", bg: "bg-indigo-100" },
  { name: "Accessories", categoryName: "Accessories", image: "https://cdn-icons-png.flaticon.com/512/1183/1183672.png", bg: "bg-slate-100" },
  { name: "Pet Supplies", categoryName: "Pet Supplies", image: "https://cdn-icons-png.flaticon.com/512/616/616408.png", bg: "bg-orange-100" },
  { name: "Toys", categoryName: "Toys", image: "https://cdn-icons-png.flaticon.com/512/3082/3082060.png", bg: "bg-purple-100" },
  { name: "Sports", categoryName: "Sports", image: "https://cdn-icons-png.flaticon.com/512/857/857455.png", bg: "bg-lime-100" },
  { name: "Health Care", categoryName: "Health Care", image: "https://cdn-icons-png.flaticon.com/512/2966/2966327.png", bg: "bg-teal-100" },
  { name: "Stationery", categoryName: "Stationery", image: "https://cdn-icons-png.flaticon.com/512/3534/3534033.png", bg: "bg-amber-100" },
];

export default function CategoryStrip() {
  const [hiddenIds, setHiddenIds] = useState<string[]>([...DEFAULT_HIDDEN_CATEGORY_IDS]);

  useEffect(() => {
    let active = true;
    getHiddenCategoryIds().then((ids) => { if (active) setHiddenIds(ids); }).catch((error) => console.error("Unable to load category visibility", error));
    return () => { active = false; };
  }, []);

  const visibleCategories = categories.filter((cat) => {
    const hidden = new Set(hiddenIds);
    const rootIds: Record<string, string> = {
      "Grocery": "GROCERY", "Men": "FASHION", "Women": "FASHION",
      "Kids Fashion": "KIDS_FASHION", "Beauty": "BEAUTY", "Electronics": "ELECTRONICS",
      "Furniture": "FURNITURE", "Mobiles": "MOBILES", "Appliances": "APPLIANCES",
      "Books": "BOOKS", "Sports": "SPORTS", "Health Care": "HEALTH_CARE",
      "Stationery": "STATIONERY", "Accessories": "ACCESSORIES",
      "Pet Supplies": "PET_SUPPLIES", "Toys": "TOYS",
    };
    return !hidden.has(rootIds[cat.categoryName] || "");
  });

  return (
    <section className="bg-gradient-to-r from-green-50 via-white to-blue-50 border-b border-gray-200">
      <div className="flex items-center justify-center gap-4 py-4 overflow-x-auto scrollbar-hide">
        {visibleCategories.map((cat) => (
          <motion.div
            key={cat.name}
            whileHover={{ y: -4, scale: 1.05 }}
            whileTap={{ scale: 0.96 }}
          >
            <Link
              href={`/category/${encodeURIComponent(cat.categoryName)}`}
              className="flex flex-col items-center min-w-[55px] shrink-0 group"
            >
              <div
                className={`w-10 h-10 md:w-12 md:h-12 rounded-full ${cat.bg} flex items-center justify-center shadow-sm group-hover:shadow-lg transition overflow-hidden`}
              >
                <img
                  src={cat.image}
                  alt={cat.name}
                  className="w-5 h-5 md:w-7 md:h-7 object-contain"
                />
              </div>
              <p className="mt-1 text-xs font-semibold text-gray-700 group-hover:text-green-600 transition text-center">
                {cat.name}
              </p>
            </Link>
          </motion.div>
        ))}
      </div>
    </section>
  );
}
