"use client";

import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";

import {
  doc,
  getDoc,
} from "firebase/firestore";

import { db } from "@/lib/firebase";

import type { Product } from "@/lib/products/product";
import ProductImage from "@/components/ProductImage";
import SetContentsList from "@/components/products/SetContentsList";
import { setBadgeLabel, setDisplayOf } from "@/lib/products/setContentsForm";
import {
  COMBO_TAX_RESPONSIBILITY_NOTICE,
  PRODUCT_TAX_PRIVATE_COLLECTION,
  comboTaxDisplayOf,
} from "@/lib/products/comboTax";

export default function ViewProductPage() {

  const { id } = useParams();

  const [product, setProduct] =
    useState<Product | null>(null);

  const [loading, setLoading] =
    useState(true);

  // Stage 5A: the seller's own Combo tax declarations, from the private
  // productTaxPrivate/{id} record (readable by this seller and admins only).
  const [taxDoc, setTaxDoc] =
    useState<unknown>(null);

  useEffect(() => {

    const loadProduct = async () => {

      if (!id) return;

      try {

        const ref = doc(
          db,
          "products",
          id as string
        );

        const snap = await getDoc(ref);

        if (snap.exists()) {

          setProduct({
            ...snap.data(),
            id: snap.id,
          } as Product);

          if (snap.data()?.listingType === "set") {
            try {
              const taxSnap = await getDoc(doc(db, PRODUCT_TAX_PRIVATE_COLLECTION, snap.id));
              setTaxDoc(taxSnap.exists() ? taxSnap.data() : null);
            } catch {
              // No private record yet (a Combo listed before Stage 5A) or no
              // access: show the declarations as not available.
              setTaxDoc(null);
            }
          }

        }

      } finally {

        setLoading(false);

      }

    };

    loadProduct();

  }, [id]);

  if (loading) {

    return (

      <div className="p-10 text-center">

        Loading...

      </div>

    );

  }

  if (!product) {

    return (

      <div className="p-10 text-center">

        Product not found.

      </div>

    );

  }

  const setDisplay = setDisplayOf(product);
  const taxDisplay = comboTaxDisplayOf(product, taxDoc);

  return (

    <div className="mx-auto max-w-7xl p-4 sm:p-6">

      <div className="mb-8 flex items-center justify-between">

        <div>

          <h1 className="text-3xl font-bold">

            Product Details

          </h1>

          <p className="text-gray-600">

            View complete product information.

          </p>

        </div>

        <Link

          href="/seller/products"

          className="rounded-lg bg-gray-700 px-5 py-3 text-white"

        >

          Back

        </Link>

      </div>

      <div className="grid grid-cols-1 gap-8 lg:grid-cols-2">

        <div>

          <ProductImage

            src={product}

            alt={product.title}

            className="w-full rounded-xl border"

          />

        </div>

        <div className="space-y-4 min-w-0">

          <h2 className="text-2xl font-bold break-words">

            {product.title}

          </h2>

          <p>

            <strong>Brand:</strong> {product.brand}

          </p>

          <p>

            <strong>Category:</strong> {product.categoryId}

          </p>

          <p>

            <strong>SKU:</strong> {product.sku}

          </p>

          <p>

            <strong>Price:</strong> ₹{product.sellingPrice}

          </p>

          <p>

            <strong>Stock:</strong> {product.stock}

          </p>

          <p>

            <strong>Status:</strong>

            {product.active ? " Active" : " Inactive"}

          </p>

          <p>

            <strong>Description:</strong>

          </p>

          <div className="rounded-lg bg-gray-50 p-4 break-words">

            {product.description}

          </div>

          {/* Combo listing (stored listingType "set"): what one Combo
              contains. Stock counts complete Combos. */}
          {setDisplay.isSet ? (
            <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-4">
              <p className="mb-2 font-semibold text-indigo-800">{setBadgeLabel(setDisplay)}</p>
              <SetContentsList display={setDisplay} />
              <p className="mt-2 text-xs text-gray-600">Stock is the number of complete Combos. Customers buy the complete Combo only.</p>
            </div>
          ) : null}

          {/* Stage 5A: the seller's own HSN / GST declarations (private —
              never shown to customers). No review status is shown: GST
              classification review is not available yet. */}
          {taxDisplay.isSet ? (
            <div className="rounded-lg border p-4">
              <p className="mb-2 font-semibold">Your HSN and GST declarations (private)</p>
              <p className="text-sm">
                Combo: HSN {taxDisplay.combo.hsn} · GST {taxDisplay.combo.gstRate}
              </p>
              <ul className="mt-2 space-y-1 text-sm">
                {taxDisplay.items.map((item, i) => (
                  <li key={i} className="break-words">
                    {item.name}: HSN {item.hsn} · GST {item.gstRate}
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-xs text-gray-600">{COMBO_TAX_RESPONSIBILITY_NOTICE}</p>
            </div>
          ) : null}

        </div>

      </div>

    </div>

  );

}