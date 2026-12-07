"use client";

import { useCallback, useEffect, useState } from "react";
import { useParams } from "next/navigation";

import {
  doc,
  getDoc,
  updateDoc,
} from "firebase/firestore";

import { db } from "@/lib/firebase";

import LoadErrorState from "@/components/LoadErrorState";

import ProductForm from "../../../components/ProductForm";

import type { Product } from "@/lib/products/product";

import {
  PRODUCT_TAX_PRIVATE_COLLECTION,
  comboEditorView,
} from "@/lib/products/comboTax";

// Stage 5A: a Combo's HSN codes and GST rates live in the private
// productTaxPrivate/{id} record, which firestore.rules let only the product's
// own seller (and admins) read. The edit form gets them merged back in
// (comboEditorView); no other page ever does. A Combo listed before Stage 5A
// has no private record yet (the read is refused for a missing record), so
// its legacy public values are used until its next save moves them.
async function readOwnComboTax(productId: string): Promise<unknown> {
  try {
    const snap = await getDoc(doc(db, PRODUCT_TAX_PRIVATE_COLLECTION, productId));
    return snap.exists() ? snap.data() : null;
  } catch (err) {
    if ((err as { code?: unknown })?.code === "permission-denied") return null;
    throw err;
  }
}

export default function EditProductPage() {

  const { id } = useParams();

  const [product, setProduct] =
    useState<Product | null>(null);

  const [loading, setLoading] =
    useState(true);

  const [loadError, setLoadError] =
    useState<string | null>(null);

  const loadProduct = useCallback(async () => {

    if (!id) return;

    setLoading(true);
    setLoadError(null);

    try {

      const ref = doc(
        db,
        "products",
        id as string
      );

      const snap = await getDoc(ref);

      // The seller's cost price is kept in productPrivate/{id} (readable by
      // the product's own seller and admins only), not on the public product
      // (PR #20). A missing or unreadable companion leaves costPrice out, so
      // the form's untouched default is never sent as an edit.
      let costPrice: unknown;
      if (snap.exists()) {
        try {
          const priv = await getDoc(doc(db, "productPrivate", snap.id));
          costPrice = priv.exists() ? priv.get("costPrice") : undefined;
        } catch {
          costPrice = undefined;
        }
      }

      if (!snap.exists()) {
        setProduct(null);
      } else {
        const data = {
          ...snap.data(),
          ...(typeof costPrice === "number" ? { costPrice } : {}),
          id: snap.id,
        } as Record<string, unknown>;
        // Stage 5A: a Combo's tax declarations come from productTaxPrivate.
        const taxDoc =
          data.listingType === "set" ? await readOwnComboTax(snap.id) : null;
        setProduct(comboEditorView(data, taxDoc) as unknown as Product);
      }

    } catch (err) {

      console.error("Failed to load product:", err);

      setLoadError(
        "We couldn't load this product. Please check your connection and try again."
      );

    } finally {

      setLoading(false);

    }

  }, [id]);

  useEffect(() => {

    loadProduct();

  }, [loadProduct]);

  if (loading) {

    return (

      <div className="p-10 text-center">

        Loading...

      </div>

    );

  }

  if (loadError) {

    return (

      <div className="mx-auto max-w-3xl p-4 sm:p-6">

        <LoadErrorState
          message={loadError}
          onRetry={loadProduct}
        />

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

  return (

    <div className="mx-auto max-w-7xl p-4 sm:p-6">

      <h1 className="mb-8 text-3xl font-bold">

        Edit Product

      </h1>

      <ProductForm

        vendorId={product.vendorId}

     vendorName={product.vendorName ?? ""}

        product={product as Product & { id: string }}

      />

    </div>

  );

}