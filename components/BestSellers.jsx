"use client";

import { useQuery } from "@tanstack/react-query";
import { collection, getDocs, query, orderBy, limit } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { isProductVisible } from "@/lib/products/visibility";
import { fetchSetPurchasable } from "@/lib/storefront/setAvailabilityClient";
import { setBadgeText, setPresentationOf } from "@/lib/storefront/setPresentation";
import { getHiddenCategoryIds, isProductInHiddenCategory } from "@/lib/catalog/categoryVisibility";
import ProductCard from "./ProductCard";
import { motion } from "framer-motion";

// Was sorting by createdAt (making this a second "New Arrivals" row
// under a "Best Sellers" heading) even though `sales` is a real,
// live-tracked field â€” checkout increments it on every purchase.
const BEST_SELLERS_LIMIT = 12;

async function fetchBestSellers() {
  // Over-fetch, then drop products customers must not see (pending review,
  // rejected, blocked â€” lib/products/visibility.ts) BEFORE slicing, so the
  // row still fills when some top sellers are hidden.
  const q = query(
    collection(db, "products"),
    orderBy("sales", "desc"),
    limit(BEST_SELLERS_LIMIT * 4)
  );
  const snapshot = await getDocs(q);
// Sets only when the server reports the purchase gate ON (fails closed).
  const setPurchasable = await fetchSetPurchasable();
  const hiddenCategoryIds = await getHiddenCategoryIds();

  return snapshot.docs
    .filter((doc) => isProductVisible(doc.data(), { setPurchasable }) && !isProductInHiddenCategory(doc.data(), hiddenCategoryIds))
    .slice(0, BEST_SELLERS_LIMIT)
    .map((doc) => ({
      ...doc.data(),
      id: doc.id,
    }));
}

function ProductSkeleton() {
  return (
    <div className="bg-pink-200 rounded-3xl shadow-lg p-4 animate-pulse">
      <div className="h-56 bg-pink-100 rounded-xl mb-3" />
      <div className="h-4 bg-pink-100 rounded mb-2" />
      <div className="h-4 bg-pink-100 rounded w-2/3 mb-2" />
      <div className="h-6 bg-pink-100 rounded w-1/3" />
    </div>
  );
}

export default function BestSellers() {
  const { data: products, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ["best-sellers"],
queryFn: fetchBestSellers,
    staleTime: 1000 * 60 * 5,
    retry: 2,
  });

  return (
    <section className="max-w-7xl mx-auto px-2 py-2">
      <div className="flex flex-col md:flex-row items-center justify-between mb-4 gap-2">

  <div>

     <h2 className="text-2xl md:text-2xl font-bold text-gray-900">
     ðŸ† Best Sellers
    </h2>

    </div>

</div>

      {error && <div className="text-center py-10 bg-red-50 rounded-2xl border border-red-200">

  <p className="text-red-600 font-semibold">
   Failed to load best sellers.
  </p>

  <button
    onClick={() => refetch()}
    disabled={isFetching}
    className="mt-4 bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white px-6 py-2 rounded-xl font-semibold transition"
  >
    {isFetching ? "Retrying..." : "Retry"}
  </button>

</div>}

      {isLoading ? (
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3">
          {[...Array(8)].map((_, index) => (
            <ProductSkeleton key={index} />
          ))}
        </div>
      ) : products && products.length > 0 ? (
        <motion.div
  initial={{ opacity: 0, y: 30 }}
  whileInView={{ opacity: 1, y: 0 }}
  transition={{ duration: 0.6 }}
  viewport={{ once: true }}
  className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3"
>
 {products.map((product) => (
  <ProductCard
    key={product.id}
    id={product.id}
    name={product.shortTitle || product.title || product.name || "Product"}
    price={product.sellingPrice ?? product.price ?? 0}
    image={
      product.thumbnail ||
      product.images?.[0] ||
      product.image ||
      ""
    }
    stock={product.stock ?? 0}
    vendorId={product.vendorId}
    setLabel={setBadgeText(setPresentationOf(product)) || undefined}
  />
))}
    
        </motion.div>
      ) : (
        !error && (
          <div className="text-center py-10 md:py-16">

  <div className="text-6xl mb-4">
    ðŸ†
  </div>

  <h3 className="text-2xl font-bold text-gray-800">
   No Best Sellers Yet
  </h3>

  <p className="text-gray-500 mt-2">
    Top-selling products will appear here as orders come in.
  </p>

</div>
        )
      )}
    </section>
  );
}
