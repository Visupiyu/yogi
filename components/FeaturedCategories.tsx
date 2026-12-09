"use client";

import Link from "next/link";
import { PRODUCT_IMAGE_PLACEHOLDER } from "@/lib/productImage";
import { useEffect, useState } from "react";
import { DEFAULT_HIDDEN_CATEGORY_IDS, getHiddenCategoryIds } from "@/lib/catalog/categoryVisibility";

// `name` is shown to the user; `categoryName` is the real catalog node
// name used to resolve products (Men/Women are sub-categories of Fashion,
// not their own top-level category).
const categories = [
  { name: "Men Fashion", categoryName: "Men", image: "/man-fashion.jpg" },
  { name: "Women Fashion", categoryName: "Women", image: "/woman-fashion.jpg" },
  { name: "Electronics", categoryName: "Electronics", image: "/Electronics.jpg" },
  { name: "Grocery", categoryName: "Grocery", image: "/Grocery.jpg" },
  { name: "Kids Fashion", categoryName: "Kids Fashion", image: "/Kids-fashion.jpg" },
  { name: "Beauty", categoryName: "Beauty", image: "/beauty.jpg" },
  { name: "Accessories", categoryName: "Accessories", image: "/categories/accessories.jpg" },
  { name: "Pet Supplies", categoryName: "Pet Supplies", image: "/categories/pet-supplies.jpg" },
  { name: "Toys", categoryName: "Toys", image: "/categories/toys.jpg" },
];

export default function FeaturedCategories() {
  const [hiddenIds, setHiddenIds] = useState<string[]>([...DEFAULT_HIDDEN_CATEGORY_IDS]);
  useEffect(() => {
    let active = true;
    getHiddenCategoryIds().then((ids) => { if (active) setHiddenIds(ids); }).catch((error) => console.error("Unable to load category visibility", error));
    return () => { active = false; };
  }, []);
  const visibleCategories = categories.filter((category) => {
    const idByName: Record<string, string> = {
      "Electronics": "ELECTRONICS", "Kids Fashion": "KIDS_FASHION",
      "Accessories": "ACCESSORIES", "Pet Supplies": "PET_SUPPLIES", "Toys": "TOYS",
    };
    return !hiddenIds.includes(idByName[category.categoryName] || "");
  });
  return (
    <section className="max-w-7xl mx-auto px-2 py-3">
      
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-2">
        {visibleCategories.map((category) => (
          <Link
            key={category.name}
            href={`/category/${encodeURIComponent(category.categoryName)}`}
          >
            
   <div className="relative bg-white rounded-xl overflow-hidden shadow-lg hover:shadow-2xl transition duration-300 group cursor-pointer">

  <div className="absolute top-2 right-2 bg-white/90 backdrop-blur-md px-2 py-0.5 rounded-full text-[10px] font-bold text-gray-800 shadow-lg z-10">
    Popular
  </div>

  <div className="overflow-hidden rounded-t-3xl">
                <img loading="lazy" decoding="async"
                  src={category.image}
                  alt={category.name}
                  onError={(e) => {
                    e.currentTarget.src = PRODUCT_IMAGE_PLACEHOLDER;
                  }}
                  className="w-full h-24 object-cover group-hover:scale-110 group-hover:rotate-1 transition duration-500"
                />
              </div>
              <div className="p-2 text-center">
                <h3 className="font-semibold text-sm">{category.name}</h3>
               
              </div>
            </div>
          </Link>
        ))}
      </div>
    </section>
  );
}
