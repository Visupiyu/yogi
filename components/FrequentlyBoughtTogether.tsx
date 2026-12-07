"use client";

import { readJsonArray } from "@/lib/safeStorage";
import { useEffect, useState } from "react";
import Link from "next/link";
import { collection, getDocs, limit, query, where } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { isProductVisible } from "@/lib/products/visibility";
import { comboBadgeLabel } from "@/lib/storefront/setPresentation";
import ComboBadge from "@/components/products/ComboBadge";
import { fetchSetPurchasable } from "@/lib/storefront/setAvailabilityClient";
import { hasStockBearingVariants } from "@/lib/products/inventory";
import ProductImage from "@/components/ProductImage";

type Product = {
  id: string;
  name: string;
  /** Combo badge text ("" for a single product); display only. */
  setLabel?: string;
  image: string;
  price: number;
  stock: number;
  category?: string;
  // Stock lives on its variants (the server's own test): such a product can only
  // be ordered with a chosen variantId, which this bundle has no way to pick.
  needsOptions?: boolean;
};

type Props = {
  currentProductId: string;
  category?: string;
};

export default function FrequentlyBoughtTogether({
  currentProductId,
  category,
}: Props) {
  const [products, setProducts] = useState<Product[]>([]);

  useEffect(() => {
    const loadProducts = async () => {
      try {
        // Sets only when the server reports the purchase gate ON (fails closed).
        const setPurchasable = await fetchSetPurchasable();
        const snapshot = await getDocs(
          query(
            collection(db, "products"),
            where("categoryId", "==", category),
            limit(10)
          )
        );

        const items: Product[] = [];

        snapshot.forEach((doc) => {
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
                data.image ||
                "",
              price:
                typeof data.sellingPrice === "number"
                  ? data.sellingPrice
                  : Number(data.price || 0),
              stock: Number(data.stock || 0),
              category: data.categoryId || "",
              needsOptions: hasStockBearingVariants(data.variants),
            });
          }
        });

        setProducts(items.slice(0, 3));
      } catch (error) {
        console.error(error);
      }
    };

    if (category) {
      loadProducts();
    }
  }, [currentProductId, category]);

  const addAllToCart = () => {
    const cart = readJsonArray("cart");

    let needOptions = 0;
    products.forEach((product) => {
      // A variant product cannot be added without a chosen variant (the server
      // refuses the line) and this bundle never invents one — leave it for the
      // customer to open and choose.
      if (product.needsOptions) {
        needOptions += 1;
        return;
      }
      const { needsOptions: _needsOptions, ...line } = product;
      const exists = cart.find(
        (item: any) => item.id === product.id
      );

      if (!exists) {
        cart.push({
          ...line,
          qty: 1,
        });
      }
    });

    localStorage.setItem(
      "cart",
      JSON.stringify(cart)
    );

    window.dispatchEvent(
      new Event("cartUpdated")
    );

    alert(
      needOptions > 0
        ? `Products added to cart. ${needOptions} item(s) need an option (such as size or colour) — open them to choose.`
        : "Products added to cart"
    );
  };

  if (products.length === 0) {
    return null;
  }

  const total = products.reduce(
    (sum, item) => sum + item.price,
    0
  );

  return (
    <section className="max-w-7xl mx-auto py-8">

      <h2 className="text-2xl font-bold mb-6">
        🛒 Frequently Bought Together
      </h2>

      <div className="grid md:grid-cols-3 gap-5">

        {products.map((product) => (
          <Link
            key={product.id}
            href={`/product/${product.id}`}
          >
            <div className="border rounded-2xl p-4 hover:shadow-lg transition">

             <ProductImage
  src={product.image}
  alt={product.name}
  width={300}
  height={300}
/>

              <h3 className="font-semibold mt-3 line-clamp-2">
                {product.name}
              </h3>
              <ComboBadge product={product} />

              <p className="text-green-600 font-bold mt-2">
                ₹{product.price}
              </p>

            </div>
          </Link>
        ))}

      </div>

      <div className="flex flex-col md:flex-row justify-between items-center mt-6 bg-gray-50 rounded-2xl p-5">

        <div>
          <p className="text-lg font-semibold">
            Total:
          </p>

          <p className="text-2xl font-bold text-green-600">
            ₹{total.toLocaleString("en-IN")}
          </p>
        </div>

        <button
          onClick={addAllToCart}
          className="mt-4 md:mt-0 bg-green-600 hover:bg-green-700 text-white px-8 py-3 rounded-xl font-semibold"
        >
          Add All to Cart
        </button>

      </div>

    </section>
  );
}