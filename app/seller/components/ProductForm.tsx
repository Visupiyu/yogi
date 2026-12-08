"use client";
import { MAX_RETURN_DAYS, MIN_RETURN_DAYS } from "@/lib/returnEligibility";
import { GST_RATE_OPTIONS } from "@/lib/tax/gstRates";
import { comboHsnInputError, normalizeHsn } from "@/lib/products/comboTax";
import { useState, useMemo, useEffect, useRef } from "react";
import { Product } from "@/lib/products/product";
import { generateSKU, generateSlug } from "@/lib/products/helpers";
import {
  loadLastUpload,
  saveLastUpload,
  clearLastUpload,
  type LastUploadDraft,
} from "@/lib/products/lastUpload";
import CategorySelector from "./CategorySelector";
import ListingAssistant from "./ListingAssistant";
import { findNodeById } from "@/lib/catalog/categoryUtils";
import BrandSelector from "./BrandSelector";
import VariantSelector from "./VariantSelector";
import SpecificationForm from "./SpecificationForm";
import ProductPreview from "./ProductPreview";
import SetContentsEditor from "./SetContentsEditor";
import {
  COMBO_CATEGORY_BLOCKED_MESSAGE,
  comboCategoryBlocked,
  listingTypeOf,
  type ListingType,
} from "@/lib/products/setContents";
import {
  applyListingFields,
  emptySetRow,
  setContentsForSubmit,
  setContentsToRows,
  type SetContentsRow,
} from "@/lib/products/setContentsForm";
import { isApprovedForSale } from "@/lib/products/visibility";
import {validateProduct} from "@/lib/products/validation";
import { findDuplicateVariantGroups } from "@/lib/products/variantSelection";
import {
  MIN_SELLING_PRICE,
  deriveDiscountPercent,
  validateSellerProductMoney,
  validateSellerProductPricing,
} from "@/lib/products/sellerProductValidation";
import {
  PRODUCT_FORM_MONEY_DEFAULTS,
  editTouchesPricing,
  formValidationView,
  sellerEditPayload,
} from "@/lib/products/sellerProductEdit";
import { auth, storage } from "@/lib/firebase";
import { productImagePath } from "@/lib/storagePaths";
import { pickSellerProductFields } from "@/lib/products/sellerProductFields";
import { serverTimestamp } from "firebase/firestore";
import {ref,uploadBytes,getDownloadURL,} from "firebase/storage";
import { useRouter } from "next/navigation";

interface ProductFormProps {
  vendorId: string;
  vendorName: string;
  product?: Product & { id: string }; // pass to edit an existing product
  // Editing a Combo whose private tax record the page could not read
  // (permission-denied): its HSN / GST rate are not shown, not editable here
  // and NOT sent, so the save keeps the stored declaration unchanged
  // (lib/products/sellerProductEdit sellerEditPayload).
  comboTaxWithheld?: boolean;
}
export default function ProductForm({ vendorId,vendorName,product: existingProduct,comboTaxWithheld = false,}: ProductFormProps) {
  const isEditing = Boolean(existingProduct?.id);
  // Only ever for an existing Combo (a single product's GST fields are its own).
  const taxFieldsWithheld =
    comboTaxWithheld && isEditing &&
    (existingProduct as { listingType?: unknown } | undefined)?.listingType === "set";

  // ==========================================
  // Initial Product
  // ==========================================
const [imageFiles, setImageFiles] = useState<File[]>([]);

const [imagePreviews, setImagePreviews] = useState<string[]>(
  existingProduct?.images && existingProduct.images.length > 0
    ? existingProduct.images
    : []
);
  const defaultProduct = useMemo<Product>(() => ({

    // Identity

    id: "",

    sku: "",

    slug: "",

    // Category

    categoryId: "",

    subCategoryId: "",

    leafCategoryId: "",

    // Basic

    title: "",

    shortTitle: "",

    description: "",

    brand: "",

    model: "",

    // Pricing (mrp, sellingPrice, costPrice, discount, and variants below —
    // lib/products/sellerProductEdit.ts, which an edit compares against)

    ...PRODUCT_FORM_MONEY_DEFAULTS,

    currency: "INR",

    // Tax / GST — the seller must classify each product (no 18% default).
    hsn: "",

    // Inventory

    stock: 0,

    minStock: 5,

    maxStock: 1000,

    // Images

    thumbnail: "",

    images: [],

    video: "",

    // Specifications

    specifications: {},

    // Variants

    variants: [...PRODUCT_FORM_MONEY_DEFAULTS.variants] as Product["variants"],

    // Shipping

    weight: 0,

    length: 0,

    width: 0,

    height: 0,

    // Warranty

    warranty: "",

    returnDays: 7,

    // Seller

    vendorId,

    vendorName,

    // SEO

    metaTitle: "",

    metaDescription: "",

    keywords: [],

    // Status

    active: true,

    featured: false,

    approved: false,

    // Ratings

    rating: 0,

    reviewCount: 0,

    // Analytics

    views: 0,

    sales: 0,

    wishlistCount: 0,

    // Dates

    createdAt: new Date(),

    updatedAt: new Date(),

  }), [vendorId, vendorName]);

  // Read once, when the form mounts. Deliberately not a useEffect: the
  // form's state is seeded from this, and a later write would overwrite
  // whatever the seller had already typed.
  const [restoredDraft] = useState<LastUploadDraft | null>(() =>
    existingProduct ? null : loadLastUpload(vendorId)
  );

  // Whether the form is currently showing values carried over from the
  // previous upload. Turned off by Start Fresh; never true while editing.
  const [prefilled, setPrefilled] = useState(Boolean(restoredDraft));

  // Bumped by Start Fresh to remount the file input and the variant
  // selector. Both hold internal state that resetting the product object
  // cannot reach: <input type="file"> keeps its own FileList, and
  // VariantSelector hydrates colour and per-size stock exactly once behind
  // a hydratedRef that is never reset. Remounting clears both without
  // reaching inside either component.
  const [formInstance, setFormInstance] = useState(0);

  const initialProduct = useMemo<Product>(() => {

    if (existingProduct) {
      return {
        ...defaultProduct,
        ...existingProduct,
        vendorId,
        vendorName,
      };
    }

    // Start the next product from the last one this seller uploaded. The
    // stored draft carries no image fields, so defaultProduct's empty
    // thumbnail/images/video win and the photos start blank.
    if (restoredDraft) {
      return {
        ...defaultProduct,
        ...restoredDraft,

        // A SKU is a stock-keeping code for one product; carrying the
        // previous one over verbatim would give two listings the same
        // code. Regenerated from the retained category and brand, exactly
        // as updateBrand does it, and editable like any other field.
        sku: generateSKU(
          restoredDraft.categoryId,
          restoredDraft.brand
        ),

        vendorId,
        vendorName,
      };
    }

    return defaultProduct;

  }, [defaultProduct, existingProduct, restoredDraft, vendorId, vendorName]);

  // ==========================================
  // State
  // ==========================================

  const [product, setProduct] =

    useState<Product>(initialProduct);

  const [loading, setLoading] =

    useState(false);

  const [error, setError] =

    useState("");

  const [success, setSuccess] =

    useState("");
    const router = useRouter();

  // AI Listing Assistant panel (./ListingAssistant). Suggestions are applied
  // into the form only when the seller chooses; nothing is saved by it.
  const [showAssistant, setShowAssistant] = useState(false);

  // ==========================================
  // Set / Combo listing (lib/products/setContents.ts)
  // ==========================================
  //
  // The listing type is chosen ONCE, on a new product, and only when the
  // server reports that set creation is switched on (GET
  // /api/seller/set-products-availability — display only; create-product
  // enforces the switch itself). An existing product's type is fixed and
  // shown read-only. A single product never sends listingType/setContents.
  const storedListingType: ListingType = isEditing ? listingTypeOf(existingProduct) : "single";
  const [setCreationAvailable, setSetCreationAvailable] = useState(false);
  const [setRows, setSetRows] = useState<SetContentsRow[]>(() =>
    storedListingType === "set"
      ? setContentsToRows((existingProduct as { setContents?: unknown } | undefined)?.setContents)
      : [emptySetRow(), emptySetRow()]
  );
  const listingType: ListingType = isEditing
    ? storedListingType
    : product.listingType === "set"
      ? "set"
      : "single";

  useEffect(() => {
    if (isEditing) return;
    let cancelled = false;
    (async () => {
      try {
        const user = auth.currentUser;
        if (!user) return;
        const res = await fetch("/api/seller/set-products-availability", {
          headers: { Authorization: `Bearer ${await user.getIdToken()}` },
        });
        const data = (await res.json().catch(() => ({}))) as { enabled?: unknown };
        if (!cancelled) setSetCreationAvailable(res.ok && data.enabled === true);
      } catch {
        // Unavailable means "single products only" — the existing form.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isEditing]);

  const chooseListingType = (type: ListingType) => {
    if (isEditing) return; // fixed after creation
    setProduct((current) => {
      const next = { ...current } as Product;
      if (type === "set") next.listingType = "set";
      else delete next.listingType;
      delete next.setContents;
      return next;
    });
    setError("");
  };

  // ==========================================
  // Start Fresh
  // ==========================================

  // Drops the carried-over values and returns the form to a blank state,
  // so a seller moving on to a genuinely different product is not fighting
  // the previous one's category and specifications.
  const startFresh = () => {

    clearLastUpload();

    imagePreviews.forEach((preview) => {
      if (preview.startsWith("blob:")) URL.revokeObjectURL(preview);
    });

    setImageFiles([]);
    setImagePreviews([]);

    setProduct(defaultProduct);
    setSetRows([emptySetRow(), emptySetRow()]);
    setPrefilled(false);

    setError("");
    setSuccess("");

    setFormInstance((instance) => instance + 1);

  };

  // Keeps the Inventory section's aggregate stock number equal to the
  // sum of the variant stocks whenever variants are in use, so "Available
  // Stock" always matches what VariantSelector's per-size stock inputs
  // actually add up to, instead of being a second, separately-editable
  // number that could drift out of sync.
  // Guards the derive-product.stock-from-variants effect below against
  // overwriting a stored live stock the moment an EDIT form hydrates its
  // variants. Under Strategy 1 variants[].stock is the authoritative per-variant
  // ledger and product.stock is derived, but the stored product.stock is the
  // LIVE remaining quantity (sales have decremented it since listing). Deriving
  // it from the loaded variant values on hydration would silently resurrect or
  // reduce inventory — exactly the corruption this must prevent. See Phase 1/2A
  // audit of this file.
  const variantStockHydratedRef = useRef(false);

  useEffect(() => {
    if (product.variants.length === 0) return;

    // On an EDIT, the first time variants populate is hydration from the stored
    // document — do NOT overwrite the stored (live) product.stock then. Only a
    // genuine seller change to the variants afterwards re-derives it. On CREATE
    // there is no stored stock to protect, so derive from the first variant on.
    if (isEditing && !variantStockHydratedRef.current) {
      variantStockHydratedRef.current = true;
      return;
    }

    const total = product.variants.reduce(
      (sum, variant) => sum + (Number(variant.stock) || 0),
      0
    );

    if (total !== product.stock) {
      setProduct((previous) => ({ ...previous, stock: total }));
    }
    // Intentionally re-runs only when the variants themselves change —
    // not on every unrelated product-state edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product.variants]);

  // ==========================================
  // Auto Generate
  // ==========================================

  const updateTitle = (

    value: string

  ) => {

    setProduct(prev => ({

      ...prev,

      title: value,

      slug: generateSlug(value),

    }));

  };

  // What the AI Listing Assistant may change: title (through updateTitle, so
  // the slug follows exactly as when typing), short title and description.
  // Nothing else — price, stock, SKU, GST, category, images, variants — is
  // reachable from here.
  const applyAssistantSuggestion = (patch: {
    title?: string;
    shortTitle?: string;
    description?: string;
  }) => {
    if (typeof patch.title === "string") updateTitle(patch.title);
    setProduct((prev) => ({
      ...prev,
      ...(typeof patch.shortTitle === "string" ? { shortTitle: patch.shortTitle } : {}),
      ...(typeof patch.description === "string" ? { description: patch.description } : {}),
    }));
  };

  // The category's readable name for the assistant (most specific level chosen).
  const assistantCategoryName = (() => {
    const id = product.leafCategoryId || product.subCategoryId || product.categoryId || "";
    if (!id) return "";
    if (id.startsWith("CUSTOM:")) return id.slice("CUSTOM:".length);
    return findNodeById(id)?.name || "";
  })();

  const updateBrand = (

    value: string

  ) => {

    setProduct(prev => ({

      ...prev,

      brand: value,

      sku: generateSKU(

        prev.categoryId,

        value

      ),

    }));

  };
  const handleImageChange = (

  e: React.ChangeEvent<HTMLInputElement>

) => {

  const picked = Array.from(

    e.target.files || []

  );

  // Let the same filename be chosen again after it has been removed —
  // otherwise the input's value is unchanged and onChange never fires.
  e.target.value = "";

  if (picked.length === 0) return;

  // Picking again adds to the selection instead of discarding it, so a
  // seller can build up to five photos over several trips to the file
  // dialog and drop individual ones in between.
  const combined = [...imageFiles, ...picked];

  if (combined.length > 5) {

    setError("Maximum 5 images allowed.");

    return;

  }

  setError("");

  // The first pick supersedes any previews still showing a saved
  // product's images: the upload path already treats a non-empty
  // selection as the complete replacement set.
  const kept = imageFiles.length > 0 ? imagePreviews : [];

  setImageFiles(combined);

  setImagePreviews([
    ...kept,
    ...picked.map(file => URL.createObjectURL(file)),
  ]);

};

// Removes one photo without making the seller re-pick the rest. Only
// previews backed by a picked file can go this way; when editing, previews
// that are saved image URLs are still replaced by choosing new files.
const removeImage = (index: number) => {

  if (imageFiles.length !== imagePreviews.length) return;

  const preview = imagePreviews[index];

  if (preview?.startsWith("blob:")) URL.revokeObjectURL(preview);

  setImageFiles(files => files.filter((_, i) => i !== index));

  setImagePreviews(previews => previews.filter((_, i) => i !== index));

  setError("");

};
// ==========================================
// Validate Product
// ==========================================

const validateForm = (): boolean => {

setError("");

setSuccess("");

const result = validateProduct(product);

if(!result.valid){

setError(

result.errors.join("\n")

);

return false;

}

return true;

};
// ==========================================
// Submit
// ==========================================

const handleSubmit = async (
  e: React.FormEvent
) => {

  e.preventDefault();

  setError("");
  setSuccess("");

  const hasExistingImages =
    isEditing && (product.thumbnail || (product.images?.length ?? 0) > 0);

  // Whether this save edits pricing — exactly what update-product will see:
  // always for a new product; on an edit, a price field that is sent (an
  // untouched legacy default is left out, lib/products/sellerProductEdit.ts)
  // and differs from what is stored. Only then do the MRP/price checks run,
  // so a stock/content save of a legacy product without an MRP still works.
  const priceFieldsEdited =
    !isEditing ||
    !existingProduct ||
    editTouchesPricing(
      existingProduct as unknown as Record<string, unknown>,
      sellerEditPayload(
        existingProduct as unknown as Record<string, unknown>,
        product as unknown as Record<string, unknown>,
        { comboTaxWithheld }
      )
    );

  // Basic validation first
  const result = validateProduct({
    ...product,
    vendorId: vendorId,
    vendorName: vendorName,
    thumbnail: imageFiles.length > 0 ? "pending" : product.thumbnail,
    images:
      imageFiles.length > 0
        ? ["pending"]
        : hasExistingImages
        ? product.images
        : [],
  }, { checkPricing: priceFieldsEdited });

  if (!result.valid) {
    setError(result.errors.join("\n"));
    return;
  }

  // GST classification is required per product — the seller must pick a slab.
  // (Not for a Combo whose tax fields are withheld: they are not part of this
  // save, and the server validates the stored Combo rate.)
  if (!taxFieldsWithheld && !GST_RATE_OPTIONS.includes(Number(product.gstRate))) {
    setError("Select the product's GST rate.");
    return;
  }

  // A Combo's own HSN: required for a new Combo; a changed one must be 4, 6
  // or 8 digits — the same rule the server applies (lib/products/comboTax
  // comboHsnInputError), checked here before any image is uploaded. Not for
  // a Combo whose tax fields are withheld (they are not sent).
  if (listingType === "set" && !taxFieldsWithheld) {
    const hsnError = comboHsnInputError(
      typeof product.hsn === "string" ? product.hsn : "",
      isEditing ? normalizeHsn((existingProduct as { hsn?: unknown } | undefined)?.hsn) ?? "" : null
    );
    if (hsnError) {
      setError(hsnError);
      return;
    }
  }

  // Same price/stock/GST rule the server enforces (lib/products/
  // sellerProductValidation) — checked here too so images are not uploaded
  // for a product the server will refuse. The server remains the authority.
  const moneyCheck = validateSellerProductMoney(
    formValidationView(
      product as unknown as Record<string, unknown>,
      existingProduct as unknown as Record<string, unknown> | undefined,
      { comboTaxWithheld }
    )
  );
  if (!moneyCheck.ok) {
    setError(moneyCheck.errors.join("\n"));
    return;
  }
  // The MRP / selling-price policy, exactly as the server applies it.
  if (priceFieldsEdited) {
    const pricingCheck = validateSellerProductPricing(
      product as unknown as Record<string, unknown>,
      { checkLegacyPrice: false }
    );
    if (!pricingCheck.ok) {
      setError(pricingCheck.errors.join("\n"));
      return;
    }
  }

  // Two variants with identical values on every dimension cannot be told
  // apart by a customer, and the order would not record which one was
  // bought. Refused rather than merged: merging would silently discard the
  // per-variant stock the seller entered against one of them.
  const duplicateGroups = findDuplicateVariantGroups(product.variants);

  if (duplicateGroups.length > 0) {
    setError(
      "This product has the same variant more than once:\n" +
        duplicateGroups
          .map((group) => `  • ${group.label}  (added ${group.count} times)`)
          .join("\n") +
        "\nRemove the extra copies, then save again."
    );
    return;
  }

  // Set contents — checked with the server's own validator before any image
  // is uploaded (lib/products/setContentsForm.ts). Contents an edit did not
  // touch are sent exactly as stored and not re-checked, matching the
  // server's unchanged-contents rule. The server remains the authority.
  let setContentsPayload: unknown = undefined;
  if (listingType === "set") {
    // Temporary Grocery restriction — the server enforces the same rule
    // (lib/products/setContents.ts comboCategoryBlocked); checked here so the
    // seller is told before any image is uploaded.
    const categoryChanged =
      !isEditing ||
      product.categoryId !== (existingProduct as { categoryId?: unknown } | undefined)?.categoryId;
    if (categoryChanged && comboCategoryBlocked(product.categoryId)) {
      setError(COMBO_CATEGORY_BLOCKED_MESSAGE);
      return;
    }
    const setCheck = setContentsForSubmit(
      setRows,
      isEditing ? (existingProduct as { setContents?: unknown } | undefined)?.setContents : undefined
    );
    if (!setCheck.ok) {
      setError(setCheck.errors.join("\n"));
      return;
    }
    setContentsPayload = setCheck.setContents;
  }

  // At least one image is required for a brand-new product; when editing,
  // the existing images are kept unless the seller selects new ones.
  if (imageFiles.length === 0 && !hasExistingImages) {
    setError("Please select at least one product image.");
    return;
  }

  setLoading(true);

  try {

    const uploadedImages: string[] = [];

    // ==========================================
    // Upload Images (only if new ones were picked)
    // ==========================================

    if (imageFiles.length > 0) {
      // Uploads now land under the uploader's own uid, which is what
      // storage.rules matches request.auth.uid against — another vendor can
      // no longer overwrite these objects even knowing the exact path from a
      // product's public download URL.
      //
      // The uid comes from the live session rather than the vendorId prop so
      // the path provably matches the token the write is made with.
      const uploaderUid = auth.currentUser?.uid;

      if (!uploaderUid) {
        alert("Your session expired. Please sign in again to upload images.");
        return;
      }

      for (const file of imageFiles) {

        // productImagePath() also fixes a latent collision: the old
        // `${Date.now()}-${file.name}` was built inside this loop, so two
        // files picked with the same name in the same millisecond produced
        // one object path and the second overwrote the first.
        const storageRef = ref(
          storage,
          productImagePath(uploaderUid, file)
        );

        await uploadBytes(
          storageRef,
          file
        );

        const url =
          await getDownloadURL(storageRef);

        uploadedImages.push(url);
      }
    }

    // ==========================================
    // Final Product Data
    // ==========================================

    const finalProduct = {
      ...product,

      vendorId,
      vendorName,

      thumbnail:
        uploadedImages[0] || product.thumbnail || "",

      images:
        uploadedImages.length > 0 ? uploadedImages : product.images || [],

      // Preview only: the server derives and stores the discount itself
      // (lib/products/sellerProductValidation.ts deriveDiscountPercent).
      discount: deriveDiscountPercent(product.mrp, product.sellingPrice),

      updatedAt:
        serverTimestamp(),
    };

    // ==========================================
    // Save Product
    // ==========================================

    if (isEditing && existingProduct) {
      // active/approved/featured are admin-controlled moderation fields —
      // never send them back here. This form only ever holds whatever
      // value was loaded when the page opened, so if admin changes any of
      // them in the meantime, submitting a stale copy fails Firestore's
      // unchanged('active'/'approved'/'featured') rule with a permission
      // error. Omitting them lets Firestore's partial-update semantics
      // preserve whatever the current stored value actually is.
      //
      // Saved through /api/seller/update-product, not updateDoc(): price,
      // stock, variants and GST fields are validated server-side there, and
      // firestore.rules now refuses any direct seller write to them.
      // updatedAt is stamped by the server (a serverTimestamp() sentinel
      // cannot be sent as JSON).
      //
      // Only the seller product fields are sent (lib/products/
      // sellerProductFields.ts); the server refuses anything else, including
      // vendorName, which it takes from the seller's own record.
      // A legacy product's money fields the seller left untouched (form
      // defaults for values it never had, e.g. mrp 0 / variants []) are not
      // sent — update-product would otherwise treat them as edits and refuse
      // them. Anything the seller did enter is sent and validated strictly.
      const updatePayload = sellerEditPayload(
        existingProduct as unknown as Record<string, unknown>,
        // The stored listing type (re-sent unchanged for a set; never for a
        // single product) and the set contents from the editor.
        applyListingFields(finalProduct as unknown as Record<string, unknown>, {
          listingType,
          setContents: setContentsPayload,
        }),
        // A Combo whose tax record the page could not read: its HSN / GST
        // fields are not sent, so the stored declaration is kept unchanged.
        { comboTaxWithheld }
      );
      const editUser = auth.currentUser;
      if (!editUser) {
        setError("Please sign in again.");
        setLoading(false);
        return;
      }
      const editToken = await editUser.getIdToken();
      const editResponse = await fetch("/api/seller/update-product", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${editToken}`,
        },
        body: JSON.stringify({
          productId: existingProduct.id,
          product: updatePayload,
        }),
      });
      const editData = await editResponse.json().catch(() => ({}));
      if (!editResponse.ok) {
        setError(editData?.error || "Failed to update product.");
        setLoading(false);
        return;
      }

      setSuccess(
        editData?.reReview
          ? "Product updated. Your changes were sent for review — the product is hidden until YOMICO approves them."
          : "Product Updated Successfully."
      );
      if (editData?.reReview) {
        alert("Your changes were sent for review. The product is hidden until YOMICO approves them.");
      }
    } else {
      // `id` is just local form state (always "" for a new product) —
      // Firestore assigns the real document ID; never write this
      // placeholder into the document itself.
      const { id: _unusedId, ...newProductPayload } = finalProduct as typeof finalProduct & {
        id?: string;
      };
      // Server-authoritative creation: the productNumber (PCT…) is minted
      // server-side in the same transaction that writes the product. The
      // browser can no longer create a product directly (firestore.rules).
      const currentUser = auth.currentUser;
      if (!currentUser) {
        setError("Please sign in again.");
        setLoading(false);
        return;
      }
      const idToken = await currentUser.getIdToken();
      const response = await fetch("/api/seller/create-product", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        // Only the seller product fields: vendorId/vendorName, counters and
        // moderation flags are server-owned and would be refused.
        body: JSON.stringify({
          product: pickSellerProductFields(
            // A set carries listingType "set" and its contents; a single
            // product carries neither key.
            applyListingFields(newProductPayload as unknown as Record<string, unknown>, {
              listingType,
              setContents: setContentsPayload,
            })
          ),
        }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        setError(data?.error || "Failed to save product.");
        setLoading(false);
        return;
      }

      // Remember these values so the next Add Product form starts from
      // them. saveLastUpload strips the image fields — the next product
      // needs its own photos.
      saveLastUpload(vendorId, product);

      setSuccess(
        "Product Added Successfully."
      );
    }

    router.push(
      "/seller/products"
    );

  } catch (error) {

    console.error(error);

    setError(
      "Failed to save product."
    );

  } finally {

    setLoading(false);

  }
};
  // ==========================================
  // UI
  // ==========================================
 return(

<form

onSubmit={handleSubmit}

className="space-y-8"
>

{/* ========================================== */}
{/* Carried over from the previous upload */}
{/* ========================================== */}

{prefilled && (
  <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-blue-200 bg-blue-50 p-4">

    <p className="text-sm text-blue-900">
      Prefilled from your last upload. Photos were not carried over — add
      this product&apos;s own, then change whatever else differs.
    </p>

    <button
      type="button"
      onClick={startFresh}
      className="shrink-0 rounded-lg border border-blue-600 px-4 py-2 text-sm font-medium text-blue-700 hover:bg-blue-100"
    >
      Start Fresh
    </button>

  </div>
)}

{/* ========================================== */}
{/* Listing type (Single Product / Combo Product) — shown only when it applies */}
{/* Stored value for a Combo stays listingType "set". */}
{/* ========================================== */}

{(isEditing ? listingType === "set" : setCreationAvailable) && (
  <div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">
    <h2 className="mb-4 text-2xl font-bold">What are you listing?</h2>
    {isEditing ? (
      <p className="text-sm text-gray-700">
        <span className="font-semibold">Combo Product.</span> The listing type is fixed once a product is
        created. To sell these items separately, create a new Single Product listing.
      </p>
    ) : (
      <div className="space-y-3">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2" role="radiogroup" aria-label="Listing type">
          {(
            [
              {
                type: "single" as ListingType,
                title: "Single Product",
                body: "One item sold on its own. Selling price ₹499 or more.",
              },
              {
                type: "set" as ListingType,
                title: "Combo Product",
                body:
                  "Several items sold together as ONE product with its own price, variants, images and stock. " +
                  "Items may be worth less than ₹499 each; the complete Combo price must be ₹499 or more.",
              },
            ]
          ).map((option) => {
            const selected = listingType === option.type;
            return (
              <button
                key={option.type}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => chooseListingType(option.type)}
                className={`rounded-xl border-2 p-4 text-left transition ${
                  selected ? "border-blue-600 bg-blue-50 shadow" : "border-gray-200 bg-white hover:border-gray-400"
                }`}
              >
                <span className="block text-lg font-bold">{option.title}</span>
                <span className="mt-1 block text-sm text-gray-600">{option.body}</span>
              </button>
            );
          })}
        </div>
        <p className="text-xs text-gray-500">This can&apos;t be changed after the product is created.</p>
      </div>
    )}
  </div>
)}

{listingType === "set" && (
  <div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">
    <h2 className="mb-6 text-2xl font-bold">Combo Contents</h2>
    <SetContentsEditor
      rows={setRows}
      onChange={setSetRows}
      showReReviewNote={isEditing && isApprovedForSale(existingProduct)}
    />
  </div>
)}

{/* ========================================== */}
{/* Basic Information */}
{/* ========================================== */}

<div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">

<div className="mb-6 flex flex-wrap items-center justify-between gap-3">

<h2 className="text-2xl font-bold">

Basic Information

</h2>

<button
  type="button"
  onClick={() => setShowAssistant((open) => !open)}
  className="rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-2 text-sm font-semibold text-indigo-700 hover:bg-indigo-100"
>
  ✨ AI Listing Assistant
</button>

</div>

{showAssistant && (
  <ListingAssistant
    context={{
      title: product.title || "",
      brand: product.brand || "",
      model: product.model || "",
      category: assistantCategoryName,
      description: product.description || "",
    }}
    onApply={applyAssistantSuggestion}
    onClose={() => setShowAssistant(false)}
    isEditing={isEditing}
  />
)}

<div className="grid grid-cols-1 gap-6 lg:grid-cols-2">

{/* Product Name */}

<div>

<label className="mb-2 block text-sm font-semibold">

Product Name *

</label>

<input

type="text"

value={product.title}

onChange={(e)=>updateTitle(e.target.value)}

placeholder="e.g., Men's Regular Fit Cotton Casual Shorts – Navy Blue"

className="w-full rounded-lg border p-3 outline-none focus:border-blue-600"

/>

<p className="mt-1 text-xs text-gray-500">

Full official name. Shown on the Product Details page.

</p>

</div>

{/* Short Name */}

<div>

<label className="mb-2 block text-sm font-semibold">

Short Name

</label>

<input

type="text"

value={product.shortTitle}

onChange={(e)=>

setProduct({

...product,

shortTitle:e.target.value,

})

}

placeholder="e.g., Men Cotton Shorts"

className="w-full rounded-lg border p-3"

/>

<p className="mt-1 text-xs text-gray-500">

Short, concise name shown on homepage, category, and search cards. Uses Product Name if left blank.

</p>

</div>

<div>

<label className="mb-2 block text-sm font-semibold">

Model

</label>

<input

type="text"

value={product.model}

onChange={(e)=>

setProduct({

...product,

model:e.target.value,

})

}

placeholder="Manufacturer model number (optional)"

className="w-full rounded-lg border p-3"

/>

</div>

{/* SKU */}

<div>

<label className="mb-2 block text-sm font-semibold">

SKU

</label>

<input

readOnly

value={product.sku}

className="w-full rounded-lg border bg-gray-100 p-3"

/>

<p className="mt-1 text-xs text-gray-500">

Auto-generated stock identifier, based on category and brand.

</p>

</div>

{/* Slug */}

<div>

<label className="mb-2 block text-sm font-semibold">

Slug

</label>

<input

readOnly

value={product.slug}

className="w-full rounded-lg border bg-gray-100 p-3"

/>

<p className="mt-1 text-xs text-gray-500">

Auto-generated URL-friendly version of the Product Name.

</p>

</div>

</div>

</div>

{/* Description */}

<div className="mt-6">

<label className="mb-2 block text-sm font-semibold">

Description *

</label>

<textarea

rows={6}

value={product.description}

onChange={(e)=>

setProduct({

...product,

description:e.target.value,

})

}

placeholder="Write complete product description..."

className="w-full rounded-lg border p-3"

/>

</div>


{/* Error */}

{

error && (

<div className="whitespace-pre-line rounded-lg bg-red-100 p-4 text-red-700">

{error}

</div>

)

}

{/* Success */}

{

success && (

<div className="rounded-lg bg-green-100 p-4 text-green-700">

{success}

</div>

)

}

{/* ========================================== */}
{/* Category */}
{/* ========================================== */}

<div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">

<h2 className="mb-6 text-2xl font-bold">

Category

</h2>

<div className="grid grid-cols-1 gap-6 lg:grid-cols-2">

{/* Category */}

<div>

<CategorySelector
  value={product.categoryId}
  onChange={(category, path) => {
    setProduct({
      ...product,

      // Top-level category
      categoryId: path[0] || "",

      // First sub-category
      subCategoryId: path[1] || "",

      // Last selected category
      leafCategoryId:
        path[path.length - 1] || "",

      // SKU based on top-level category
      sku: generateSKU(
        path[0] || category,
        product.brand
      ),
    });
  }}
/>
</div>

{/* Brand */}

<div>
  <label className="mb-2 block font-medium">
    Brand Name
  </label>

  <input
    type="text"
    value={product.brand}
    onChange={(e) => updateBrand(e.target.value)}
    placeholder="Enter brand name"
    className="w-full rounded-xl border p-3"
  />
</div>

</div>

</div>

{/* ========================================== */}
{/* Variants */}
{/* ========================================== */}

<div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">

<h2 className="mb-6 text-2xl font-bold">

Variants

</h2>

<VariantSelector
  key={formInstance}
  categoryId={product.categoryId}
  subCategoryId={product.subCategoryId}
  leafCategoryId={product.leafCategoryId}
  variants={product.variants}
  onChange={(variants) =>
    setProduct({
      ...product,
      variants,
    })
  }
/>

</div>

{/* ========================================== */}
{/* Specifications */}
{/* ========================================== */}

<div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">

<h2 className="mb-6 text-2xl font-bold">

Specifications

</h2>

<SpecificationForm

categoryId={product.categoryId}

subCategoryId={product.subCategoryId}

leafCategoryId={product.leafCategoryId}

specifications={product.specifications}

onChange={(specifications)=>

setProduct({

...product,

specifications,

})

}

/>

</div>
{/* ========================================== */}
{/* Pricing */}
{/* ========================================== */}

<div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">

<h2 className="mb-6 text-2xl font-bold">

Pricing

</h2>

{listingType === "set" && (
  <p className="mb-4 rounded-lg bg-blue-50 p-3 text-sm text-blue-800">
    The complete Combo selling price (and every variant&apos;s price) must be ₹499 or more. Individual
    items may be worth less. Delivery charges do not count towards the ₹499.
  </p>
)}

<div className="grid grid-cols-1 gap-6 md:grid-cols-2 lg:grid-cols-4">

{/* MRP */}

<div>

<label className="mb-2 block text-sm font-semibold">

MRP *

</label>

<input

type="number"

value={product.mrp}

onChange={(e)=>

setProduct({

...product,

mrp:Number(e.target.value),

})

}

className="w-full rounded-lg border p-3"

/>

</div>

{/* GST rate + HSN — per-product classification (no assumed rate). */}
{taxFieldsWithheld ? (
  <p className="md:col-span-2 text-sm text-amber-900">
    This Combo&apos;s GST rate and HSN code are unavailable here and are not changed when you save.
  </p>
) : null}
<div>
  <label className="block mb-1 font-semibold">GST Rate (%)</label>
  <select
    disabled={taxFieldsWithheld}
    value={product.gstRate ?? ""}
    onChange={(e) =>
      setProduct({
        ...product,
        gstRate: e.target.value === "" ? undefined : Number(e.target.value),
      })
    }
    className="w-full rounded-lg border p-3"
  >
    <option value="">Select GST rate</option>
    {GST_RATE_OPTIONS.map((r) => (
      <option key={r} value={r}>
        {r}%
      </option>
    ))}
  </select>
</div>

<div>
  <label className="block mb-1 font-semibold">HSN / SAC Code</label>
  <input
    type="text"
    disabled={taxFieldsWithheld}
    value={product.hsn || ""}
    onChange={(e) => setProduct({ ...product, hsn: e.target.value })}
    className="w-full rounded-lg border p-3"
    placeholder="e.g. 6109"
  />
</div>

{/* Selling Price */}

<div>

<label className="mb-2 block text-sm font-semibold">

Selling Price *

<span className="ml-1 font-normal text-gray-500">
(₹{MIN_SELLING_PRICE} minimum, not above MRP)
</span>

</label>

<input

type="number"

value={product.sellingPrice}

onChange={(e)=>

setProduct({

...product,

sellingPrice:Number(e.target.value),

})

}

className="w-full rounded-lg border p-3"

/>

</div>

{/* Currency */}

<div>

<label className="mb-2 block text-sm font-semibold">

Currency

</label>

<select

value={product.currency}

onChange={(e)=>

setProduct({

...product,

currency:e.target.value,

})

}

className="w-full rounded-lg border p-3"

>

<option value="INR">INR ₹</option>

<option value="USD">USD $</option>

<option value="EUR">EUR €</option>

</select>

</div>

</div>

<div className="mt-6 rounded-lg bg-green-50 p-4">

<p className="font-semibold">

Discount :

{deriveDiscountPercent(product.mrp, product.sellingPrice)} %

</p>

</div>

</div>

{/* ========================================== */}
{/* Inventory */}
{/* ========================================== */}

<div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">

<h2 className="mb-6 text-2xl font-bold">

Inventory

</h2>

<div className="grid grid-cols-1 gap-6 md:grid-cols-3">

{/* Stock */}

<div>

<label className="mb-2 block text-sm font-semibold">

Available Stock

</label>

<input

type="number"

readOnly={product.variants.length > 0}

value={product.stock}

onChange={(e)=>

setProduct({

...product,

stock:Number(e.target.value),

})

}

className={`w-full rounded-lg border p-3 ${product.variants.length > 0 ? "bg-gray-100" : ""}`}

/>

{product.variants.length > 0 && (

<p className="mt-1 text-xs text-gray-500">

Auto-calculated as the sum of stock across all sizes.

</p>

)}

</div>

{/* Minimum Stock */}

<div>

<label className="mb-2 block text-sm font-semibold">

Minimum Stock

</label>

<input

type="number"

value={product.minStock}

onChange={(e)=>

setProduct({

...product,

minStock:Number(e.target.value),

})

}

className="w-full rounded-lg border p-3"

/>

</div>

{/* Maximum Stock */}

<div>

<label className="mb-2 block text-sm font-semibold">

Maximum Stock

</label>

<input

type="number"

value={product.maxStock}

onChange={(e)=>

setProduct({

...product,

maxStock:Number(e.target.value),

})

}

className="w-full rounded-lg border p-3"

/>

</div>

</div>

<div className="mt-6 rounded-lg bg-blue-50 p-4">

<p>

Current Status :

{

product.stock<=0

?

" Out of Stock"

:

product.stock<=product.minStock

?

" Low Stock"

:

" In Stock"

}

</p>

</div>

</div>
{/* ========================================== */}
{/* Shipping */}
{/* ========================================== */}

<div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">

<h2 className="mb-6 text-2xl font-bold">

Shipping

</h2>

<div className="grid grid-cols-2 md:grid-cols-4 gap-6">

<div>

<label className="mb-2 block text-sm font-semibold">

Weight (kg)

</label>

<input

type="number"

step="0.01"

value={product.weight}

onChange={(e)=>

setProduct({

...product,

weight:Number(e.target.value),

})

}

className="w-full rounded-lg border p-3"

/>

</div>

<div>

<label className="mb-2 block text-sm font-semibold">

Length (cm)

</label>

<input

type="number"

value={product.length}

onChange={(e)=>

setProduct({

...product,

length:Number(e.target.value),

})

}

className="w-full rounded-lg border p-3"

/>

</div>

<div>

<label className="mb-2 block text-sm font-semibold">

Width (cm)

</label>

<input

type="number"

value={product.width}

onChange={(e)=>

setProduct({

...product,

width:Number(e.target.value),

})

}

className="w-full rounded-lg border p-3"

/>

</div>

<div>

<label className="mb-2 block text-sm font-semibold">

Height (cm)

</label>

<input

type="number"

value={product.height}

onChange={(e)=>

setProduct({

...product,

height:Number(e.target.value),

})

}

className="w-full rounded-lg border p-3"

/>

</div>

</div>

</div>

{/* ========================================== */}
{/* Warranty */}
{/* ========================================== */}

<div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">

<h2 className="mb-6 text-2xl font-bold">

Warranty & Return

</h2>

<div className="grid grid-cols-1 md:grid-cols-2 gap-6">

<div>

<label className="mb-2 block text-sm font-semibold">

Warranty

</label>

<input

type="text"

placeholder="1 Year Manufacturer Warranty"

value={product.warranty}

onChange={(e)=>

setProduct({

...product,

warranty:e.target.value,

})

}

className="w-full rounded-lg border p-3"

/>

</div>

<div>

<label className="mb-2 block text-sm font-semibold">

Return Days

</label>

<p className="mb-2 text-xs text-gray-500">

Whole days after delivery, {MIN_RETURN_DAYS}–{MAX_RETURN_DAYS}. Shown to customers; each order keeps the window it was placed with.

</p>

<input

type="number"

min={MIN_RETURN_DAYS}

max={MAX_RETURN_DAYS}

step={1}

value={product.returnDays}

onChange={(e)=>

setProduct({

...product,

returnDays:Number(e.target.value),

})

}

className="w-full rounded-lg border p-3"

/>

</div>

</div>

</div>

{/* ========================================== */}
{/* SEO */}
{/* ========================================== */}

<div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">

<h2 className="mb-6 text-2xl font-bold">

SEO

</h2>

<div className="space-y-6">

<div>

<label className="mb-2 block text-sm font-semibold">

Meta Title

</label>

<input

type="text"

value={product.metaTitle}

onChange={(e)=>

setProduct({

...product,

metaTitle:e.target.value,

})

}

className="w-full rounded-lg border p-3"

/>

</div>

<div>

<label className="mb-2 block text-sm font-semibold">

Meta Description

</label>

<textarea

rows={4}

value={product.metaDescription}

onChange={(e)=>

setProduct({

...product,

metaDescription:e.target.value,

})

}

className="w-full rounded-lg border p-3"

/>

</div>

<div>

<label className="mb-2 block text-sm font-semibold">

Keywords

</label>

<input

type="text"

placeholder="mobile, samsung, 5g, smartphone"

value={(product.keywords ?? []).join(", ")}

onChange={(e)=>

setProduct({

...product,

keywords:e.target.value

.split(",")

.map(item=>item.trim())

.filter(Boolean),

})

}

className="w-full rounded-lg border p-3"

/>

</div>

</div>

</div>
{/* ========================================== */}
{/* Product Images */}
{/* ========================================== */}

<div className="rounded-xl border bg-white p-4 sm:p-6 shadow-sm">

<h2 className="mb-6 text-2xl font-bold">

Product Images

</h2>

<input

key={formInstance}

type="file"

multiple

accept="image/*"

onChange={handleImageChange}

className="mb-6"

/>

<p className="mb-4 text-sm text-gray-500">

Upload up to 5 product images.

</p>

<div className="grid grid-cols-2 gap-4 md:grid-cols-3 lg:grid-cols-5">

{imagePreviews.map((image, index) => (

  <div
    key={index}
    className="relative overflow-hidden rounded-lg border"
  >

    <img
      src={image}
      alt={`Preview ${index + 1}`}
      className="h-40 w-full object-cover"
    />

    {imageFiles.length === imagePreviews.length && (
      <button
        type="button"
        onClick={() => removeImage(index)}
        aria-label={`Remove image ${index + 1}`}
        className="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-full bg-black/60 text-lg leading-none text-white hover:bg-black/80"
      >
        &times;
      </button>
    )}

    {index === 0 && (
      <span className="absolute bottom-2 left-2 rounded bg-black/60 px-2 py-0.5 text-xs text-white">
        Main photo
      </span>
    )}

  </div>

))}

</div>   {/* closes image grid */}

</div>   

{/* ========================================== */}
{/* Product Preview */}
{/* ========================================== */}

<div className="mt-8">

<h2 className="mb-6 text-2xl font-bold">

Live Preview

</h2>

<ProductPreview
  product={product}
  previewImages={imagePreviews}
/>
</div>
<div className="flex justify-end mt-8">

  <button
      type="submit"
      disabled={loading}
      className="rounded-lg bg-blue-600 px-8 py-3 text-white"
    >
      {loading ? "Saving..." : isEditing ? "Update Product" : "Save Product"}
    </button>



</div>

</form>

);

}