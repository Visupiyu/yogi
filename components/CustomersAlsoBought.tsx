"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { collection, getDocs, limit, query, where } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { isProductVisible } from "@/lib/products/visibility";
import { comboBadgeLabel } from "@/lib/storefront/setPresentation";
import ComboBadge from "@/components/products/ComboBadge";
import { fetchSetPurchasable } from "@/lib/storefront/setAvailabilityClient";
import ProductImage from "@/components/ProductImage";

type Product = {
  id: string;
  name: string;
  /** Combo badge text ("" for a single product); display only. */
  setLabel?: string;
  image?: string;
  price: number;
  category?: string;
};

type Props = {
  currentProductId: string;
  category?: string;
};

export default function CustomersAlsoBought({
  currentProductId,
  category,
}: Props) {
  const [products, setProducts] = useState<Product[]>([]);

  useEffect(() => {
    async function loadProducts() {
      // Sets only when the server reports the purchase gate ON (fails closed).
      const setPurchasable = await fetchSetPurchasable();
      const snap = await getDocs(
        query(
          collection(db, "products"),
          where("categoryId", "==", category),
          limit(10)
        )
      );

      const items: Product[] = [];

      snap.forEach((doc) => {
        const data = doc.data();

        // Only customer-visible products (lib/products/visibility.ts).
        if (doc.id !== currentProductId && isProductVisible(data, { setPurchasable })) {
          items.push({
            id: doc.id,
            name: data.shortTitle || data.title || data.name || "",
            setLabel: comboBadgeLabel(data),
            image:
              data.thumbnail ||
              (Array.isArray(data.images) ? data.images[0] : "") ||
              data.image,
            price:
              typeof data.sellingPrice === "number"
                ? data.sellingPrice
                : Number(data.price || 0),
            category: data.categoryId,
          });
        }
      });

      items.sort(() => Math.random() - 0.5);

      setProducts(items.slice(0, 4));
    }

    if (category) {
      loadProducts();
    }
  }, [currentProductId, category]);

  if (!products.length) return null;

  return (
    <section className="mt-10">

      <h2 className="text-3xl font-bold mb-6">
        👥 Customers Also Bought
      </h2>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4">

        {products.map((product) => (

          <Link
            key={product.id}
            href={`/product/${product.id}`}
          >
            <div className="bg-white rounded-2xl shadow-sm hover:shadow-lg transition overflow-hidden">

              <ProductImage loading="lazy" decoding="async"
                src={product.image}
                alt={product.name}
                className="w-full h-40 object-contain p-3"
              />

              <div className="p-3">

                <h3 className="font-semibold text-sm line-clamp-2">
                  {product.name}
                </h3>
                <ComboBadge product={product} />

                <p className="text-green-600 font-bold mt-2">
                  ₹{product.price.toLocaleString("en-IN")}
                </p>

              </div>

            </div>
          </Link>

        ))}

      </div>

    </section>
  );
}