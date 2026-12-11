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
  comboEditorViewForRead,
  comboTaxEditNotice,
  readSellerComboTax,
  type SellerTaxRead,
} from "@/lib/products/comboTax";

// Stage 5A: a Combo's HSN codes and GST rates live in the private
// productTaxPrivate/{id} record, which firestore.rules let only the product's
// own seller (and admins) read. The edit form gets them merged back in
// (comboEditorViewForRead); no other page ever does. The read is classified
// (lib/products/comboTax readSellerComboTax). firestore.rules refuse a
// seller's read of a MISSING record exactly like one of another seller or with
// no vendorId (permission-denied), so a refused read never shows the legacy
// public values as the declaration: the tax fields stay empty and the seller
// is told the details are unavailable. Only a read that succeeded and found
// no document uses the legacy values. Any other failure is a load error.
async function readOwnComboTax(productId: string): Promise<SellerTaxRead> {
  const read = await readSellerComboTax(() => getDoc(doc(db, PRODUCT_TAX_PRIVATE_COLLECTION, productId)));
  if (read.kind === "failed") throw new Error("Could not load the Combo's tax details.");
  return read;
}

export default function EditProductPage() {

  const { id } = useParams();

  const [product, setProduct] =
    useState<Product | null>(null);

  const [loading, setLoading] =
    useState(true);

  const [loadError, setLoadError] =
    useState<string | null>(null);

  // A notice above the form when the Combo's private tax record was read but
  // fails the strict check (a save is refused by the server, 409), or could
  // not be read (permission-denied). Its values are not shown in either case.
  const [taxNotice, setTaxNotice] =
    useState<string | null>(null);

  // The Combo's private tax record could not be read (permission-denied): the
  // form neither shows nor SENDS its HSN / GST fields, so a save keeps the
  // stored declaration unchanged (never cleared or replaced by empty values).
  const [taxWithheld, setTaxWithheld] =
    useState(false);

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
        const taxRead: SellerTaxRead =
          data.listingType === "set" ? await readOwnComboTax(snap.id) : { kind: "missing" };
        setTaxNotice(comboTaxEditNotice(data, taxRead));
        setTaxWithheld(data.listingType === "set" && taxRead.kind === "unavailable");
        setProduct(comboEditorViewForRead(data, taxRead) as unknown as Product);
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

      {taxNotice ? (
        <div className="mb-6 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm font-medium text-amber-900">
          {taxNotice}
        </div>
      ) : null}

      <ProductForm

        vendorId={product.vendorId}

     vendorName={product.vendorName ?? ""}

        product={product as Product & { id: string }}

        comboTaxWithheld={taxWithheld}

      />

    </div>

  );

}