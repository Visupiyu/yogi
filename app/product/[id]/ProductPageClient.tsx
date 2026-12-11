"use client";

import { DEFAULT_RETURN_DAYS, effectiveReturnDays } from "@/lib/returnEligibility";
import { readJsonArray } from "@/lib/safeStorage";
import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { doc, getDoc, updateDoc, increment, collection, getDocs, query, where, addDoc, serverTimestamp,limit,} from "firebase/firestore";
import RecentlyViewed from "@/components/RecentlyViewed";
import LoadErrorState from "@/components/LoadErrorState";
import { useDialogA11y } from "@/components/hooks/useDialogA11y";
import FrequentlyBoughtTogether from "@/components/FrequentlyBoughtTogether";
import CustomersAlsoBought from "@/components/CustomersAlsoBought";
import { auth, db } from "@/lib/firebase";
import Link from "next/link";
import Image from "next/image";
import { addToCart as addToCartHelper, buildCartLine, type AddToCartOptions } from "@/lib/cart";
import { isProductVisible } from "@/lib/products/visibility";
import { fetchSetPurchasable, useSetPurchasable } from "@/lib/storefront/setAvailabilityClient";
import {
  lowStockText,
  setBadgeText,
  setPresentationOf,
  setPriceSuffix,
  setQuantityText,
} from "@/lib/storefront/setPresentation";
import {
  variantDimensions,
  optionsForDimension,
  isOptionInStock,
  isSelectionComplete,
  resolveVariant,
  variantAttributes,
  legacySizeColor,
} from "@/lib/products/variantSelection";
import { findNodeById } from "@/lib/catalog/categoryUtils";
import { getHiddenCategoryIds, isProductInHiddenCategory } from "@/lib/catalog/categoryVisibility";
import { specificationFieldsFor, specificationLabel } from "@/lib/catalog/specificationLabels";
import { customerLoginUrl } from "@/lib/authRedirect";
import { PRE_ORDER_DELIVERY_TEXT } from "@/lib/deliveryEstimate";
import ProductImage from "@/components/ProductImage";
import { PRODUCT_IMAGE_PLACEHOLDER, isOptimizableImageSrc, isUsableImageSrc, productImageAlt, productImageSrc } from "@/lib/productImage";

type Product = { id: string; name: string; returnDays?: number; active?: boolean; approvalStatus?: string; image?: string;  images?: string[];  price: number;  mrp?: number;
  discountPercent?: number;  stock: number;  category?: string;  description?: string;  vendorId: string;  vendorName: string;
  color?: string;  sizes?: string[];  material?: string;  brand?: string;  countryOfOrigin?: string;
  rating?: number;  reviewCount?: number;
  variants?: { id: string; attributes: Record<string, string>; stock: number; price: number }[];
  // Set / combo listing (lib/products/setContents.ts): displayed, never trusted
  // by the server (orders re-read the product).
  listingType?: string; setContents?: unknown;
  // Fashion
pattern?: string;fitType?: string;sleeveType?: string;neckType?: string;

// Mobiles
modelNumber?: string;ram?: string;storageCapacity?: string;processor?: string;displaySize?: string;battery?: string;camera?: string;
operatingSystem?: string;warranty?: string;

// Electronics / Appliances
powerSource?: string;voltage?: string;accessories?: string;

// Grocery
weight?: string;unit?: string;expiryDate?: string;fssaiNumber?: string;organic?: string;

// Beauty
skinType?: string;hairType?: string;ingredients?: string;netQuantity?: string;

// Furniture
dimensions?: string;weightCapacity?: string;assemblyRequired?: string;furnitureWarranty?: string;
// Books
author?: string;publisher?: string;language?: string;isbn?: string; edition?: string; pages?: string;
};
type ProductQuestion = {
  id: string;
  question: string;
  answer?: string;
  customerName: string;
};
type ProductReview = {
  id: string;
  customerName: string;
  review: string;
  rating: number;
  createdAt?: string | null;
  verifiedPurchase?: boolean;
};
type CartItem = {
  id: string;
  name: string;
  price: number;
  image?: string;
  stock: number;
  qty: number;
  size?: string;
  color?: string;
  vendorId: string;
  vendorName: string;
};

// Real product docs (written by the seller's ProductForm) use
// title/thumbnail/sellingPrice/categoryId â€” this page's UI was built against
// name/image/price/category. Normalize once here rather than rewriting every
// reference below.
function normalizeProduct(id: string, data: any): Product {
  return {
    id,
    // Admin blocks a product with active:false. Carried through so the
    // add-to-cart guard below can refuse it, and so related-product
    // listings can filter it out.
    active: data.active,
    // Publication gate state (lib/products/visibility.ts).
    approvalStatus: data.approvalStatus,
    name: data.title || data.name || "",
    image:
      data.thumbnail ||
      data.image ||
      (Array.isArray(data.images) ? data.images[0] : "") ||
      "",
    images: Array.isArray(data.images) ? data.images : [],
    price:
      typeof data.sellingPrice === "number" ? data.sellingPrice : data.price || 0,
    mrp: data.mrp,
    discountPercent: data.discount,
    stock: typeof data.stock === "number" ? data.stock : 0,
    category: data.categoryId || data.category || "",
    subCategoryId: data.subCategoryId || "",
    leafCategoryId: data.leafCategoryId || "",
    description: data.description || "",
    vendorId: data.vendorId || "",
    vendorName: data.vendorName || "",
    color: data.color,
    sizes: data.sizes,
    variants: Array.isArray(data.variants) ? data.variants : [],
    material: data.material,
    brand: data.brand,
    countryOfOrigin: data.countryOfOrigin,
    warranty: data.warranty,
    // The window this product sells with: the seller's value when valid, else
    // the platform default (lib/returnEligibility). The order snapshots it.
    returnDays: effectiveReturnDays(data),
    specifications: data.specifications || {},
    rating: typeof data.rating === "number" ? data.rating : 0,
    reviewCount: typeof data.reviewCount === "number" ? data.reviewCount : 0,
    listingType: data.listingType,
    setContents: data.setContents,
  } as Product;
}

export default function ProductPage() {
  const params = useParams();
  const router = useRouter();

  const [product, setProduct] = useState<Product | null>(null);
  const [relatedProducts, setRelatedProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  // Set when the product exists but is not customer-visible (pending review,
  // rejected or blocked) â€” rendered as "unavailable", never as a product.
  const [unavailable, setUnavailable] = useState(false);
  // A failed read is NOT "product not found": it gets its own error with Retry.
  const [loadError, setLoadError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [selectedImage, setSelectedImage] = useState("");
  const [selectedSize, setSelectedSize] = useState("");
  const [selectedColor, setSelectedColor] = useState("");

  // One entry per dimension the product actually varies on, e.g.
  // { Color: "Silver", Capacity: "1.5 L" }. Replaces the two-field
  // colour+size model for any product that has variants; products without
  // variants still use selectedSize/selectedColor above.
  const [selection, setSelection] = useState<Record<string, string>>({});
  const [showSizeChart, setShowSizeChart] = useState(false);
  const [question, setQuestion] = useState("");
  const [questions, setQuestions] = useState<ProductQuestion[]>([]);
  const [aiQuestion, setAiQuestion] = useState("");
  const [aiAnswer, setAiAnswer] = useState("");
  const [askingAI, setAskingAI] = useState(false);
 const [reviews, setReviews] = useState<ProductReview[]>([]);
  // Defaulted to 5 before, so a customer who forgot to pick a rating
  // and just typed a critical review would silently post a 5-star one.
  const [rating, setRating] = useState(0);
  const [reviewText, setReviewText] = useState("");
  const [pinCode, setPinCode] = useState("");
const [deliveryMessage, setDeliveryMessage] = useState("");
const [notifySuccess, setNotifySuccess] = useState(false);
const [showGallery, setShowGallery] = useState(false);
const galleryRef = useDialogA11y(showGallery, () => setShowGallery(false));
const [quantity, setQuantity] = useState(1);
  // The server-reported Set purchase gate (false until the server says true).
  const setPurchasable = useSetPurchasable();

  useEffect(() => {
    async function loadProduct() {
      setLoadError(false);
      setLoading(true);
      
      try {
        const snap = await getDoc(
          doc(db, "products", params.id as string)
        );

        // A set is shown only when the server reports the purchase gate ON
        // (lib/storefront/setAvailabilityClient.ts â€” fails closed).
        const setPurchasable = await fetchSetPurchasable();

        if (snap.exists()) {
          const productData = snap.data();

          // Pending review, rejected or blocked: not a customer product. No
          // product view, no view count, no recently-viewed entry.
if (
            !isProductVisible(productData, { setPurchasable }) ||
            isProductInHiddenCategory(productData, await getHiddenCategoryIds())
          ) {
            setUnavailable(true);
            return;
          }
         const fullProduct: Product = normalizeProduct(snap.id, productData);

setProduct(fullProduct);

// "Trending Products" on the homepage sorts by this field â€” nothing
// ever incremented it before, so that ordering was permanently
// frozen/meaningless. Best-effort and signed-in-only (matching
// firestore.rules' isViewIncrement()); a failed/skipped count isn't
// worth surfacing to the visitor.
if (auth.currentUser) {
  updateDoc(doc(db, "products", snap.id), {
    views: increment(1),
  }).catch((viewError) => {
    console.error("Failed to record product view:", viewError);
  });
}

// â­ Save Recently Viewed Product
const viewed = readJsonArray("recentlyViewed");

const filtered = viewed.filter(
  (item: any) => item.id !== fullProduct.id
);

filtered.unshift({
  id: fullProduct.id,
  name: fullProduct.name,
  image: fullProduct.image,
  price: fullProduct.price,
});

localStorage.setItem(
  "recentlyViewed",
  JSON.stringify(filtered.slice(0, 10))
);

// Shared fallback rule (lib/productImage.ts): first usable image, else the
// placeholder â€” never an empty/invalid src.
setSelectedImage(
  productImageSrc({ images: fullProduct.images, image: fullProduct.image })
);
          const relatedSnap = await getDocs(
            query(
              collection(db, "products"),
              where("categoryId", "==", productData.categoryId),
              limit(8)
            )
          );
          const related: Product[] = [];

relatedSnap.forEach((d) => {
  // Hidden products (pending/rejected/blocked) must not be recommended either.
  if (d.id !== snap.id && isProductVisible(d.data(), { setPurchasable })) {
    related.push(normalizeProduct(d.id, d.data()));
  }
});
          setRelatedProducts(related.slice(0, 4));

          // Q&A and reviews come from the server's public, allow-listed views
          // (app/api/products/[id]/questions and /reviews) â€” never the raw
          // documents, which carry the author's email and uid.
          try {
            const qRes = await fetch(`/api/products/${encodeURIComponent(snap.id)}/questions`);
            const qBody = await qRes.json().catch(() => ({}));
            setQuestions(qRes.ok && Array.isArray(qBody?.questions) ? qBody.questions : []);
          } catch (e) {
            console.error("Product Questions Error:", e);
          }

          try {
            const rRes = await fetch(`/api/products/${encodeURIComponent(snap.id)}/reviews`);
            const rBody = await rRes.json().catch(() => ({}));
            setReviews(rRes.ok && Array.isArray(rBody?.reviews) ? rBody.reviews : []);
          } catch (e) {
            console.error("Product Reviews Error:", e);
          }
    
         }
      } catch (error) {
  console.error("loadProduct error:", error);
      setLoadError(true);
      } finally {
        setLoading(false);
      }
    }

    if (params?.id) loadProduct();
  }, [params, reloadKey]);
  useEffect(() => {

  if (!showGallery) return;

  const handleKeyDown = (e: KeyboardEvent) => {

    const images =
      (product?.images?.length
        ? product.images
        : [product?.image]
      ).filter(Boolean) as string[];

    const index = images.indexOf(selectedImage);

    if (e.key === "Escape") {
      setShowGallery(false);
    }

    if (e.key === "ArrowLeft") {
      setSelectedImage(
        images[(index - 1 + images.length) % images.length]
      );
    }

    if (e.key === "ArrowRight") {
      setSelectedImage(
        images[(index + 1) % images.length]
      );
    }

  };

  window.addEventListener("keydown", handleKeyDown);

  return () =>
    window.removeEventListener(
      "keydown",
      handleKeyDown
    );

}, [showGallery, selectedImage, product]);

  // Colors/sizes come from the seller-entered variants (each variant is one
  // color+size combination â€” see VariantSelector) rather than the legacy
  // top-level color/sizes fields, which the current seller form never
  // writes. The legacy fields are kept as a fallback for any older product
  // that predates variants.
  const variantList = product?.variants || [];

  // Every dimension THIS product varies on, read from the seller's own
  // variants rather than from a hardcoded pair. Previously only Color/Shade
  // and Size were read, so Capacity, RAM, Storage, Processor, Material and
  // Pack Size were invisible to the customer â€” six of eight categories had
  // dimensions that could not be chosen at all.
  const dimensions = variantDimensions(variantList);
  const hasVariants = dimensions.length > 0;

  // The single variant matching the current choice, or null while the choice
  // is incomplete, impossible, or ambiguous.
  const selectedVariant = resolveVariant(variantList, selection);

  // Effective unit price for the current selection â€” the SAME rule the server
  // applies in lib/orderPricing.ts: a resolved variant priced > 0 is
  // authoritative, otherwise the main sellingPrice (product.price). The `> 0`
  // fallback is deliberate â€” the Color+Size seller flow stores variant.price
  // = 0 and relies on the main price. Drives the displayed price and the cart
  // line; the server re-derives and charges this same figure from the product
  // document, so this is UX only and never trusted for the final charge.
  const effectiveUnitPrice =
    selectedVariant &&
    typeof selectedVariant.price === "number" &&
    selectedVariant.price > 0
      ? selectedVariant.price
      : product?.price ?? 0;

  // Legacy path, unchanged: products predating variants carry a comma-joined
  // `color` string and a `sizes` array. Only used when there are no variants.
  const colors = hasVariants
    ? []
    : product?.color
    ? product.color.split(",").map((c: string) => c.trim()).filter(Boolean)
    : [];

  // Filter out empty entries â€” an empty sizes field can be stored as [""].
  const sizes = hasVariants
    ? []
    : (product?.sizes || []).filter((s: string) => s && s.trim());

  // Choosing a value can invalidate an earlier one â€” picking Black when only
  // Silver comes in 1.5 L must drop the 1.5 L. Rather than clear everything
  // (which would make a three-dimension product infuriating), only the
  // choices that are no longer offered are removed.
  const chooseDimension = (dimension: string, value: string) => {
    setSelection((previous) => {
      const next: Record<string, string> = { ...previous, [dimension]: value };

      for (const other of dimensions) {
        if (other === dimension || !next[other]) continue;
        if (!optionsForDimension(variantList, other, next).includes(next[other])) {
          delete next[other];
        }
      }

      return next;
    });
  };

   // Validates the current selection and returns the cart options for it, or null
  // (after telling the customer why). Shared by Add to Cart and Buy Now so both
  // apply exactly the same variant / size / colour / stock checks.
   const resolveCartOptions = (): AddToCartOptions | null => {
  if (!product) return null;

  // An admin-blocked product must not enter the cart. Until now this was
  // caught only at checkout (computeOrderPricing / validateStock), so the
  // customer could browse it, add it, and reach payment before being told
  // it was unavailable. Matches the server's own `active === false` test.
  if (!isProductVisible(product, { setPurchasable })) {
    alert("This product is currently unavailable.");
    return null;
  }

  if (hasVariants) {
    // Every dimension must be chosen. Naming the missing ones beats a generic
    // "please select an option" on a product varying three ways.
    if (!isSelectionComplete(variantList, selection)) {
      const missing = dimensions.filter((d) => !selection[d]);
      alert("Please select " + missing.join(" and ") + ".");
      return null;
    }

    // Complete but unresolvable means the combination was never listed, or
    // the seller saved a duplicate. Either way the customer must not be sold
    // an ambiguous variant â€” refuse rather than guess which one they meant.
    if (!selectedVariant) {
      alert("That combination isn't available. Please choose another.");
      return null;
    }

    // The chosen variant may have sold out since the page loaded (another order
    // took the last unit). product.stock is the TOTAL across variants and can
    // still be > 0, so it is not the right gate â€” check this variant's own
    // stock. The server re-checks and stays the final authority.
    if (!(Number(selectedVariant.stock) > 0)) {
      alert("This option is out of stock. Please choose another.");
      return null;
    }
  } else {
    if (sizes.length > 0 && !selectedSize) {
      alert("Please select a size");
      return null;
    }

    if (colors.length > 0 && !selectedColor) {
      alert("Please select a color");
      return null;
    }
  }

  const attributes = variantAttributes(selectedVariant);
  const legacy = legacySizeColor(attributes);

  return {
    qty: quantity,
    // size/color stay populated for the dimensions they have always meant, so
    // existing cart, checkout and order displays keep working untouched.
    size: hasVariants ? legacy.size : selectedSize,
    color: hasVariants ? legacy.color : selectedColor,
    // Identity and the full dimension set for everything else.
    ...(selectedVariant?.id ? { variantId: selectedVariant.id } : {}),
    ...(hasVariants ? { attributes } : {}),
    // Effective unit price for this selection (variant price > 0, else the
    // main sellingPrice). Display state only â€” the server re-prices from the
    // product document at checkout, so a tampered value can never be charged.
    unitPrice: effectiveUnitPrice,
  };
};

  const addItemToCart = (): boolean => {
    const options = resolveCartOptions();
    return !!options && !!product && addToCartHelper(product, options);
  };

  const addToCart = () => {
    if (addItemToCart()) alert("Added To Cart");
  };

  // Buy Now purchases ONLY this product/variant/quantity. It never reads or
  // writes the cart: checkout takes its lines from "checkoutItems", so a
  // one-line list is written there and the persistent cart stays untouched.
  // "checkoutSource" tells checkout not to clear the cart after this order.
  const buyNow = () => {
    const options = resolveCartOptions();
    if (!options || !product) return;
    localStorage.setItem(
      "checkoutItems",
      JSON.stringify([buildCartLine(product, options)])
    );
    localStorage.setItem("checkoutSource", "buyNow");
    router.push("/checkout");
  };

  const addToWishlist = () => {if (!product) return;
    const wishlist: Product[] = readJsonArray("wishlist");
    const exists = wishlist.find((item) => item.id === product.id);
    if (exists) {
      alert("Already In Wishlist");
      return;
    }
    wishlist.push(product);
    localStorage.setItem("wishlist", JSON.stringify(wishlist));
    window.dispatchEvent(new Event("wishlistUpdated"));
    alert("Added To Wishlist");
  };

  const askQuestion = async () => {if (!product) return;

    const currentUser = auth.currentUser;
    if (!currentUser) {
      alert("Please login first.");
      router.push(customerLoginUrl());
      return;
    }

    if (!question.trim()) {
      alert("Enter a question");
      return;
    }
    try {
      // The server records the question (asker = verified token, vendor = the
      // product's own, no answer): app/api/products/[id]/questions.
      const token = await currentUser.getIdToken();
      const response = await fetch(`/api/products/${encodeURIComponent(product.id)}/questions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ question }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        alert(result?.error || "Couldn't submit your question. Please try again.");
        return;
      }
      alert("Question submitted");
      setQuestion("");
      window.location.reload();
    } catch (error) {
      console.error(error);
      alert("Couldn't submit your question. Please try again.");
    }
  };

  const askAI = async () => {
    if (!product) return;

    // The Q&A endpoint costs real AI spend per call, so it now requires a
    // signed-in caller â€” same gate the neighbouring askQuestion() and
    // submitReview() actions on this page already apply.
    const currentUser = auth.currentUser;
    if (!currentUser) {
      alert("Please login first.");
      router.push(customerLoginUrl());
      return;
    }

    if (!aiQuestion.trim()) {
      alert("Enter a question");
      return;
    }

    setAskingAI(true);
    setAiAnswer("");

    try {
      const specRecord = specifications.reduce<Record<string, string>>(
        (acc, [label, value]) => {
          if (value) acc[label] = value;
          return acc;
        },
        {}
      );

      const idToken = await currentUser.getIdToken();

      const response = await fetch("/api/ai/product-qa", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          question: aiQuestion,
          productName: product.name,
          description: product.description,
          category: categoryDisplayName,
          brand: product.brand,
          price: product.price,
          specifications: specRecord,
        }),
      });

      const data = await response.json();

      if (!response.ok) {
        throw new Error(data?.error || "Failed to answer question.");
      }

      setAiAnswer(data.answer || "");
    } catch (error) {
      console.error(error);
      const message =
        error instanceof Error
          ? error.message
          : "Couldn't get an AI answer. Please try again.";
      setAiAnswer(message);
    } finally {
      setAskingAI(false);
    }
  };

  const submitReview = async () => {if (!product) return;

    const currentUser = auth.currentUser;
    if (!currentUser) {
      alert("Please login first.");
      router.push(customerLoginUrl());
      return;
    }

    if (!rating) {
      alert("Please select a rating");
      return;
    }

    if (!reviewText) {
      alert("Enter review");
      return;
    }
    try {
      // app/api/reviews records the review on the server: only for a product
      // delivered to this customer, one review per customer per product, the
      // customer's own name, and the product's rating recomputed in the same
      // step. The browser used to write it (any account, any product, any
      // number of times).
      const token = await currentUser.getIdToken();
      const response = await fetch("/api/reviews", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ productId: product.id, rating, review: reviewText }),
      });
      if (!response.ok) {
        const result = await response.json().catch(() => ({}));
        alert(result?.error || "Couldn't submit your review. Please try again.");
        return;
      }

      alert("Review Submitted");
      window.location.reload();
    } catch (error) {
      console.error(error);
      alert("Couldn't submit your review. Please try again.");
    }
  };

  const notifyWhenAvailable = async () => {

  if (!product) return;

  const currentUser = auth.currentUser;

  if (!currentUser) {
    alert("Please login first.");
    router.push(customerLoginUrl());
    return;
  }

  // app/api/stock-notifications records the request (customer = verified
  // token, vendor = the product's own, one per customer per product). The
  // seller sees only how many customers are waiting â€” never who.
  try {
    const token = await currentUser.getIdToken();
    const response = await fetch("/api/stock-notifications", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ productId: product.id }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      alert(result?.error || "Couldn't save your request. Please try again.");
      return;
    }
    if (result?.alreadySubscribed) {
      alert("You are already subscribed.");
      return;
    }
  } catch (error) {
    console.error(error);
    alert("Couldn't save your request. Please try again.");
    return;
  }

  setNotifySuccess(true);

};

  const startChat = async () => { if (!product) return;
    // The signed-in account, not a cached localStorage snapshot: the chat is
    // owned by this uid and email (firestore.rules check both).
    const currentUser = auth.currentUser;
    if (!currentUser?.email) {
      alert("Please Login First");
      router.push(customerLoginUrl());
      return;
    }
    const user = { email: currentUser.email, name: currentUser.displayName || "Customer" };

    const snapshot = await getDocs(
      query(
        collection(db, "chats"),
        where("customerEmail", "==", user.email),
        where("sellerId", "==", product.vendorId)
      )
    );

    if (!snapshot.empty) {
      router.push(`/chat/${snapshot.docs[0].id}`);
      return;
    }

    const docRef = await addDoc(collection(db, "chats"), {
      customerId: currentUser.uid,
      customerEmail: user.email,
      customerName: user.name,
      sellerId: product.vendorId ?? "",
      sellerName: product.vendorName ?? "",
      sellerImage: "",
      customerImage: "",
     productId: product.id,
    productName: product.name ?? "",
      lastMessage: "",
      customerUnread: 0,
      sellerUnread: 0,
      createdAt: serverTimestamp(),
      lastMessageAt: serverTimestamp(),
    });

    router.push(`/chat/${docRef.id}`);
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        Loading Product...
      </div>
    );
  }

  if (unavailable) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center gap-3 px-4 text-center">
        <p className="text-lg font-semibold text-gray-800">
          This product is currently unavailable.
        </p>
        <Link href="/" className="text-indigo-600 hover:underline">
          Continue shopping
        </Link>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <LoadErrorState
          className="max-w-md"
          message="We couldn't load this product. Please check your connection and try again."
          onRetry={() => setReloadKey((k) => k + 1)}
        />
      </div>
    );
  }

  if (!product) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        Product Not Found
      </div>
    );
  }

  const mrp = product.mrp ?? 0;
// The price shown is the effective unit price for the current selection
// (variant price > 0, else sellingPrice) â€” computed once above and reused so
// the display can never contradict what the server will charge.
const price = effectiveUnitPrice;

// MRP / discount / savings are modelled only at the product level â€” there is
// no per-variant MRP. When a distinct per-variant price is driving the
// display, striking the product-level MRP against it (e.g. the 5 kg MRP over a
// 1 kg pack's price) would be misleading and internally inconsistent with the
// stored discount %, so the strike-through and savings are suppressed and only
// the clean effective price is shown. When the effective price IS the base
// sellingPrice (no variant, variant price 0, or variant == base) the existing
// discount UI renders exactly as before.
const usingVariantPrice = price !== (product.price ?? 0);

const hasDiscount = !usingVariantPrice && mrp > price;

const discountPercent =
  hasDiscount
    ? product.discountPercent ??
      Math.round(((mrp - price) / mrp) * 100)
    : 0;

const savings = hasDiscount ? mrp - price : 0;

// Set / combo (P4): the price and stock are per COMPLETE SET; the pieces in
// one set are listed in "What's in the set". Single products: isSet false and
// every label below is unchanged.
const setInfo = setPresentationOf(product);

  const avgRating = reviews.length
    ? (
        reviews.reduce((s, r) => s + (r.rating || 0), 0) /
        reviews.length
      ).toFixed(1)
    : null;
  const starCount = avgRating ? Math.round(Number(avgRating)) : 0;
  const ratingCounts = [5, 4, 3, 2, 1].map(
  (star) => reviews.filter((r) => r.rating === star).length
);
  // The seller's specification form writes into product.specifications
  // (a plain {fieldId: value} map â€” predefined field IDs like "material"/
  // "fitType" for categories that have them defined, or free-text keys for
  // custom specs). Resolve field IDs back to their human-readable labels
  // where a matching category field definition exists; fall back to the
  // raw key for custom specs. Same rule as the form, including categories
  // whose definitions are grouped (lib/catalog/specificationLabels.ts).
  const specificationFields = specificationFieldsFor({
    leafCategoryId: (product as any).leafCategoryId,
    subCategoryId: (product as any).subCategoryId,
    categoryId: product.category,
  });

  const displayCategoryId =
    (product as any).leafCategoryId ||
    (product as any).subCategoryId ||
    product.category;
  // A seller-typed "Other" category is stored as "CUSTOM:<their text>" â€”
  // show their text directly rather than falling back to the real
  // top-level category, which would be misleading.
  const categoryDisplayName = displayCategoryId?.startsWith("CUSTOM:")
    ? displayCategoryId.slice("CUSTOM:".length)
    : findNodeById(displayCategoryId ?? "")?.name || product.category;

  const specifications: [string, string | undefined][] = [
    ["Brand", product.brand],
    ["Category", categoryDisplayName],
    ["Country of Origin", (product as any).countryOfOrigin],
    ...Object.entries((product as any).specifications || {}).map(
      ([key, value]): [string, string | undefined] => [
        specificationLabel(specificationFields, key),
        value as string,
      ]
    ),
  ];
const badges: string[] = [];

if ((product.discountPercent ?? 0) >= 40) {
  badges.push("ðŸ”¥ Best Deal");
}

if (product.stock <= 5 && product.stock > 0) {
  badges.push("âš¡ Limited Stock");
}

if (reviews.length >= 10 && Number(avgRating) >= 4.5) {
  badges.push("â­ Top Rated");
}

if (product.stock > 20) {
  badges.push("ðŸšš Ready to Ship");
}
  return (
    <>
      <div className="min-h-screen bg-gray-50 p-3 pb-32">
        <div className="max-w-7xl mx-auto">
          <Link
  href="/"
  className="inline-flex items-center text-green-600 hover:underline mb-4"
>
  â† Continue Shopping
</Link>
          {/* BREADCRUMB */}
          <div className="flex items-center gap-2 text-sm text-gray-500 mb-4 px-1">
            <Link href="/" className="hover:text-green-600">Home</Link>
            <span>/</span>
            <Link
              href={`/category/${encodeURIComponent(categoryDisplayName || "")}`}
              className="hover:text-green-600"
            >
              {categoryDisplayName}
            </Link>
            <span>/</span>
            <span className="text-gray-700 line-clamp-1">{product.name}</span>
          </div>

          <div className="bg-white rounded-2xl shadow-sm border border-gray-100 p-4 md:p-6">
            <div className="mb-6">
  <h1 className="text-3xl md:text-4xl font-bold">
    Product Details
  </h1>

  <p className="text-gray-500 mt-2">
    Explore complete product information, seller details, delivery options and customer reviews.
  </p>
</div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-8 lg:gap-12 items-start">
              {/* IMAGE GALLERY */}
              <div className="md:sticky md:top-24 self-start min-w-0">
               <div className="flex flex-col md:flex-row gap-4 min-w-0">

  {/* Thumbnails */}

 <div className="order-2 md:order-1 flex md:flex-col gap-3 overflow-x-auto md:overflow-visible min-w-0">

  {(product.images ?? [product.image])
    .filter((img): img is string => isUsableImageSrc(img))
    .map((img, index) => (
      <Image
  key={index}
  src={img}
  unoptimized={!isOptimizableImageSrc(img)}
  alt={`${product.name}-${index + 1}`}
  width={90}
  height={90}
  onClick={() => setSelectedImage(img)}
  className={`
    w-16
    h-16
    md:w-20
    md:h-20
    object-cover
    rounded-2xl
    border-2
    bg-white
    p-1
    shadow-sm
    cursor-pointer
    transition-all
    duration-300
    hover:shadow-lg
    hover:scale-105
    flex-shrink-0
    ${
      selectedImage === img
        ? "border-green-600 ring-2 ring-green-200"
        : "border-gray-200 hover:border-green-400"
    }
  `}
/>
    ))}

</div>

  {/* Main Image */}

  <div className="relative w-full h-[320px] sm:h-[420px] md:h-[520px] bg-white rounded-3xl border border-gray-200 shadow-md overflow-hidden group">
  <Image
  src={selectedImage || PRODUCT_IMAGE_PLACEHOLDER}
  unoptimized={!isOptimizableImageSrc(selectedImage || PRODUCT_IMAGE_PLACEHOLDER)}
  alt={productImageAlt(product.name)}
  fill
  onError={() => setSelectedImage(PRODUCT_IMAGE_PLACEHOLDER)}
  onClick={() => setShowGallery(true)}
  className="object-contain p-6 transition-transform duration-500 hover:scale-110 cursor-zoom-in"
  sizes="(max-width:768px) 100vw, 50vw"
/>
<div className="absolute bottom-4 right-4 pointer-events-none bg-black/70 text-white text-xs px-3 py-1 rounded-full">

  {
    (
      (product.images?.length
        ? product.images
        : [product.image]
      ).filter(Boolean).indexOf(selectedImage) + 1
    )
  }
  {" / "}
  {
    (
      product.images?.length
        ? product.images
        : [product.image]
    ).filter(Boolean).length
  }

</div>
</div>
<div
  className="
  absolute
  top-4
  right-4
  bg-white/90
  backdrop-blur-sm
  px-3
  py-2
  rounded-full
  shadow-md
  text-sm
  pointer-events-none
  opacity-0
  group-hover:opacity-100
  transition
  "
>
  ðŸ” Click to Zoom
</div>


</div>
 </div>
 {/* DETAILS */}
              <div>
               {/* Combo badge (stored listingType "set"); single products show nothing new. */}
               {setInfo.isSet && (
                 <span className="mb-2 inline-block rounded-full bg-indigo-50 px-3 py-1 text-sm font-semibold text-indigo-700">
                   {setBadgeText(setInfo)}
                 </span>
               )}
               <h1
  className="
  text-2xl
  sm:text-3xl
  lg:text-4xl
  font-extrabold
  text-gray-900
  leading-tight
  tracking-tight
  mb-3 break-words
  "
>
  {product.name}
</h1>
<div className="flex flex-wrap items-center gap-2 mb-4">

  {product.brand && (
    <span className="bg-blue-50 text-blue-700 px-3 py-1 rounded-full text-xs font-semibold">
      ðŸ· {product.brand}
    </span>
  )}

  {categoryDisplayName && (
    <span className="bg-green-50 text-green-700 px-3 py-1 rounded-full text-xs font-semibold">
      ðŸ“¦ {categoryDisplayName}
    </span>
  )}

</div>

                {/* RATING */}
                <div className="flex items-center gap-3 mb-3">
                  <span className="text-yellow-500 text-lg">
                    {"â˜…".repeat(starCount)}
                    <span className="text-gray-300">
                      {"â˜…".repeat(5 - starCount)}
                    </span>
                  </span>
                  <span className="text-gray-500 text-sm">
                    {avgRating
                      ? `${avgRating} â€¢ ${reviews.length} review${
                          reviews.length > 1 ? "s" : ""
                        }`
                      : "No ratings yet"}
                  </span>
                </div>
                <div
  className="
  inline-flex
  items-center
  gap-2
  bg-gradient-to-r
  from-red-600
  to-orange-500
  text-white
  px-5
  py-2
  rounded-full
  text-sm
  font-bold
  shadow-lg
  mb-5
  "
>
  ðŸ”¥ Best Deal
</div>
                {/* PRICE */}
 <div className="mb-6 bg-gradient-to-r from-green-50 to-emerald-50 border border-green-100 rounded-3xl p-5">

  <div className="flex items-center gap-3 flex-wrap">

    <span className="text-green-700 text-4xl md:text-5xl font-extrabold">
      â‚¹{price.toLocaleString("en-IN")}
    </span>

    {setInfo.isSet && (
      <span className="text-base font-semibold text-green-800">{setPriceSuffix(setInfo)}</span>
    )}

    {hasDiscount && (
      <>
        <span className="text-gray-400 line-through text-xl">
          â‚¹{Number(product.mrp).toLocaleString("en-IN")}
        </span>

        <span className="bg-red-600 text-white px-3 py-1 rounded-full text-sm font-bold">
          {discountPercent}% OFF
        </span>
      </>
    )}

  </div>

  {hasDiscount && (

    <p className="mt-3 text-green-700 font-semibold">
      ðŸŽ‰ You save â‚¹{savings.toLocaleString("en-IN")}
    </p>

  )}

  <div className="flex flex-wrap gap-4 mt-4 text-sm text-gray-600">

    <span>âœ… Inclusive of GST</span>

    <span>ðŸšš Free Delivery</span>

    <span>ðŸ’³ Secure Payment</span>

  </div>

</div>
                <div className="mt-4 rounded-2xl bg-gray-50 border p-4">

  <div className="flex justify-between items-center">

    <span className="text-gray-600">
      {setInfo.isSet ? "Price per Combo" : "Unit Price"}
    </span>

    <span className="font-semibold">
      â‚¹{price.toLocaleString("en-IN")}
    </span>

  </div>

  <div className="flex justify-between items-center mt-2">

    <span className="text-gray-600">
      Quantity
    </span>

    <span className="font-semibold">
      {setQuantityText(setInfo, quantity)}
    </span>

  </div>

  <div className="border-t my-3"></div>

  <div className="flex justify-between items-center">

    <span className="text-lg font-bold">
      Total
    </span>

    <span className="text-2xl font-bold text-green-600">
      â‚¹{(price * quantity).toLocaleString("en-IN")}
    </span>

  </div>

</div>
                {badges.length > 0 && (

  <div className="flex flex-wrap gap-2 mb-5">

    {badges.map((badge) => (

      <span
        key={badge}
        className="bg-yellow-100 text-yellow-800 px-3 py-1 rounded-full text-xs font-semibold"
      >
        {badge}
      </span>

    ))}

  </div>

)}

                {/* TRUST CHIPS */}
                <div className="grid grid-cols-2 gap-3 mt-5">
<div className="bg-green-50 rounded-2xl p-3 text-center">
ðŸ›¡
<p className="text-sm font-semibold">
Buyer Protection
</p>
</div>
<div className="bg-blue-50 rounded-2xl p-3 text-center">
ðŸ”’
<p className="text-sm font-semibold">
Secure Payment
</p>
</div>
<div className="bg-yellow-50 rounded-2xl p-3 text-center">
ðŸšš
<p className="text-sm font-semibold">
Fast Delivery
</p>
</div>
<div className="bg-purple-50 rounded-2xl p-3 text-center">
â†©
<p className="text-sm font-semibold">
Easy Returns
</p>
</div>
</div>
                <div className="flex flex-wrap gap-2 mb-5">
                  <span className="bg-green-50 text-green-700 px-3 py-1 rounded-full text-xs font-medium">
                    ðŸšš Free Delivery
                  </span>
                  <span className="bg-blue-50 text-blue-700 px-3 py-1 rounded-full text-xs font-medium">
                    ðŸ”’ Secure Payment
                  </span>
                  <span className="bg-orange-50 text-orange-700 px-3 py-1 rounded-full text-xs font-medium">
                    â†©ï¸ {product.returnDays ?? DEFAULT_RETURN_DAYS}-Day Returns
                  </span>
                </div>

                {/* STOCK */}
                <div
                  className={`rounded-2xl p-3 mb-5 ${
                    product.stock > 0 ? "bg-green-50" : "bg-red-50"
                  }`}
                >
                 {product.stock > 0 ? (
  <p className="text-green-700 font-semibold text-sm">
    âœ“ In stock
    {product.stock <= 5 ? ` â€” ${lowStockText(setInfo, product.stock)}` : ""}
  </p>
) : (
  <div className="space-y-3">

    <p className="text-red-600 font-semibold text-sm">
      âŒ Out of Stock
    </p>

    {notifySuccess ? (

      <div className="bg-green-100 text-green-700 px-4 py-3 rounded-xl text-sm font-medium">
        âœ… We'll notify you when this product is back in stock.
      </div>

    ) : (

      <button
        onClick={notifyWhenAvailable}
        className="
          bg-orange-500
          hover:bg-orange-600
          text-white
          px-5
          py-3
          rounded-2xl
          font-semibold
          transition
        "
      >
        ðŸ“§ Notify Me When Available
      </button>

    )}

  </div>
)}
                </div>

                {/* VARIANT SELECTORS â€” one per dimension the seller created */}
                {hasVariants && (
                  <div className="mb-5 space-y-5">
                    {dimensions.map((dimension) => {
                      const options = optionsForDimension(
                        variantList,
                        dimension,
                        selection
                      );
                      if (options.length === 0) return null;

                      return (
                        <div key={dimension}>
                          <div className="flex justify-between items-center mb-2">
                            <p className="font-semibold">
                              Select {dimension}
                            </p>
                            {dimension === "Size" && (
                              <button
                                type="button"
                                onClick={() => setShowSizeChart(true)}
                                className="text-green-600 text-sm font-semibold hover:underline"
                              >
                                Size Chart
                              </button>
                            )}
                          </div>

                          <div className="flex gap-2 flex-wrap">
                            {options.map((option) => {
                              // Combination-aware AND stock-aware: an option
                              // with no in-stock compatible variant stays
                              // VISIBLE but disabled (never hidden/removed).
                              const available = isOptionInStock(variantList, dimension, option, selection);
                              const isActive = selection[dimension] === option;
                              return (
                              <button
                                key={dimension + "-" + option}
                                type="button"
                                disabled={!available}
                                onClick={() => { if (available) chooseDimension(dimension, option); }}
                                className={`min-w-12 px-4 py-2 border rounded-2xl font-medium transition ${
                                  isActive
                                    ? "bg-green-600 text-white border-green-600"
                                    : "bg-white border-gray-300 hover:border-green-500"
                                }${!available ? " opacity-40 line-through cursor-not-allowed hover:border-gray-300" : ""}`}
                              >
                                {option}
                              </button>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}

                    {/* Says what is still needed, so the customer is not left
                        to discover it by pressing Add to Cart. */}
                    {!isSelectionComplete(variantList, selection) && (
                      <p className="text-sm text-gray-500">
                        Select{" "}
                        {dimensions
                          .filter((d) => !selection[d])
                          .join(" and ")}{" "}
                        to continue.
                      </p>
                    )}
                  </div>
                )}

                {/* SIZE SELECTOR â€” legacy products with no variants */}
                {sizes.length > 0 && (
                  <div className="mb-5">
                    <div className="flex justify-between items-center mb-2">
                      <p className="font-semibold">Select Size</p>
                      <button
                        type="button"
                        onClick={() => setShowSizeChart(true)}
                        className="text-green-600 text-sm font-semibold hover:underline"
                      >
                        Size Chart
                      </button>
                    </div>
                    <div className="flex gap-2 flex-wrap">
                      {sizes.map((size: string, index: number) => (
                        <button
                          key={index}
                          onClick={() => setSelectedSize(size)}
                          className={`min-w-12 px-4 py-2 border rounded-2xl font-medium transition ${
                            selectedSize === size
                              ? "bg-green-600 text-white border-green-600"
                              : "bg-white border-gray-300 hover:border-green-500"
                          }`}
                        >
                          {size}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* COLOR SELECTOR */}
                {colors.length > 0 && (
                  <div className="mb-5">
                    <p className="font-semibold mb-2">Select Color</p>
                    <div className="flex flex-wrap gap-2">
                      {colors.map((color: string) => (
                        <button
                          key={color}
                          onClick={() => setSelectedColor(color)}
                          className={`px-4 py-2 rounded-2xl border font-medium transition ${
                            selectedColor === color
                              ? "border-green-600 bg-green-50 text-green-700"
                              : "border-gray-300 hover:border-green-500"
                          }`}
                        >
                          {color}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* VENDOR */}
               <div
  className="
  bg-white
  rounded-3xl
  border
  border-gray-200
  shadow-sm
  hover:shadow-md
  transition
  p-6
  mb-6
  "
>

  <div className="flex justify-between items-start gap-3">

    <div className="min-w-0 break-words">

 <div className="flex items-center gap-2 mb-2">

  <span className="text-2xl">
    ðŸª
  </span>

  <div>

    <p className="text-xs uppercase tracking-wider text-gray-500">
      Sold by
    </p>

    <p className="text-green-600 text-xs font-semibold">
      Verified Marketplace Seller
    </p>

  </div>

</div>

      <h3 className="text-xl font-bold text-gray-800 mt-1">
  <Link
    href={`/store/${product.vendorId}`}
    className="hover:text-green-600 hover:underline"
  >
    ðŸª {product.vendorName}
  </Link>
</h3>

      <div className="flex items-center gap-2 mt-2">

        <span className="bg-green-100 text-green-700 text-xs px-2 py-1 rounded-full">
  âœ” Verified Seller
</span>
        <span className="text-sm text-gray-500">
          Secure Marketplace
        </span>

      </div>

      <div className="grid grid-cols-2 gap-3 mt-4">

  <div className="bg-gray-50 rounded-xl p-3 text-center">

    <p className="text-xs text-gray-500">
      Seller Status
    </p>

    <p className="font-bold text-green-600">
      Verified
    </p>

  </div>

  <div className="bg-gray-50 rounded-xl p-3 text-center">

    <p className="text-xs text-gray-500">
      Support
    </p>

    <p className="font-bold text-blue-600">
      24Ã—7
    </p>

  </div>

</div>

    </div>

   <Link
  href={`/store/${product.vendorId}`}
  className="shrink-0 whitespace-nowrap bg-green-600 hover:bg-green-700 text-white px-4 py-2 rounded-2xl font-semibold transition"
>
  Visit Store
</Link>

  </div>

</div>

{/* DELIVERY & SERVICES */}
<div
  className="
  bg-white
  rounded-3xl
  border
  border-gray-200
  shadow-sm
  p-6
  mb-6
  "
>
<div className="flex items-center justify-between mb-5">

  <h3 className="text-xl font-bold">
    ðŸšš Delivery & Services
  </h3>

  <span className="bg-green-100 text-green-700 px-3 py-1 rounded-full text-xs font-semibold">
    Fast Delivery
  </span>

</div>

  <div className="flex gap-2 mb-4">

    <input
      type="text"
      maxLength={6}
      value={pinCode}
      onChange={(e) => setPinCode(e.target.value)}
      placeholder="Enter PIN Code"
      className="
flex-1
min-w-0
border
border-gray-300
rounded-2xl
px-4
py-3
focus:outline-none
focus:ring-2
focus:ring-green-500
" />

    <button
      onClick={() => {

        if (pinCode.length !== 6) {
          setDeliveryMessage("Please enter a valid 6-digit PIN code.");
          return;
        }

        setDeliveryMessage(
          `PIN code ${pinCode} noted. ${PRE_ORDER_DELIVERY_TEXT}`
        );

      }}
     className="
bg-green-600
hover:bg-green-700
text-white
px-6
rounded-2xl
font-semibold
transition
shrink-0
" >
      Check
    </button>

  </div>

  {deliveryMessage && (

    <div className="bg-green-50 text-green-700 rounded-2xl p-3 mb-4">

      {deliveryMessage}

    </div>

  )}

 <div className="grid grid-cols-2 gap-4 mt-5 text-sm">

   <div className="bg-gray-50 rounded-xl p-3">
  ðŸšš Free Delivery
</div>

<div className="bg-gray-50 rounded-xl p-3">
  ðŸ“… 2â€“5 Business Days
</div>

<div className="bg-gray-50 rounded-xl p-3">
  ðŸ’³ UPI / Cards / Pay on Delivery
</div>

<div className="bg-gray-50 rounded-xl p-3">
  â†©ï¸ Easy Returns
</div>

  </div>

</div>
<div className="mb-6">

  <p className="font-semibold mb-3">
    Quantity
  </p>

  <div className="flex items-center gap-3">

    <button
      onClick={() =>
        setQuantity((prev) => Math.max(1, prev - 1))
      }
      className="w-10 h-10 rounded-xl border border-gray-300 hover:bg-gray-100 text-xl font-bold transition"
    >
      âˆ’
    </button>

    <span className="w-12 text-center text-lg font-semibold">
      {quantity}
    </span>

    <button
      onClick={() =>
        setQuantity((prev) =>
          Math.min(product.stock || 1, prev + 1)
        )
      }
      className="w-10 h-10 rounded-xl border border-gray-300 hover:bg-gray-100 text-xl font-bold transition"
    >
      +
    </button>

    <span className="text-sm text-gray-500 ml-2">
      Max: {product.stock}
    </span>

  </div>

</div>
                {/* ACTION BUTTONS */}
              <div className="flex gap-3 mb-4 mt-6">
                  <button
                    onClick={addToCart}
                    disabled={product.stock <= 0}
                    className="
flex-1
bg-green-600
hover:bg-green-700
disabled:opacity-50
text-white
py-4
rounded-3xl
font-bold
text-lg
shadow-lg
hover:shadow-xl
transition-all
duration-300
hover:-translate-y-0.5
">
                    Add to Cart
                  </button>
                  <button
                    onClick={addToWishlist}
                   className="
w-16
flex
items-center
justify-center
bg-pink-50
hover:bg-pink-100
text-pink-600
rounded-3xl
shadow-md
hover:shadow-lg
transition-all
duration-300
hover:scale-105">
                    â¤ï¸
                  </button>
                </div>

                <button
                  onClick={buyNow}
                  disabled={product.stock <= 0}
                 className="
w-full
bg-gradient-to-r
from-blue-600
to-indigo-600
hover:from-blue-700
hover:to-indigo-700
disabled:opacity-50
text-white
py-4
rounded-3xl
font-bold
text-lg
shadow-lg
hover:shadow-xl
transition-all
duration-300
hover:-translate-y-0.5
"
                >
                  Buy Now
                </button>
<p className="text-center text-xs text-gray-500 mt-3">

ðŸ”’ Safe & Secure Checkout â€¢ 100% Buyer Protection

</p>

                <div className="flex gap-3 mt-3">
                  <button
                    onClick={startChat}
                    className="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white py-4 rounded-2xl font-bold transition"
                  >
                    ðŸ’¬ Chat with Seller
                  </button>
                  <button
                    onClick={async () => {
                      const url = window.location.href;
                      if (navigator.share) {
                        await navigator.share({
                          title: product.name,
                          text: product.name,
                          url,
                        });
                      } else {
                        navigator.clipboard.writeText(url);
                        alert("Product link copied.");
                      }
                    }}
                    className="w-14 flex items-center justify-center bg-gray-100 hover:bg-gray-200 text-gray-700 py-4 rounded-2xl font-bold transition"
                    title="Share"
                  >
                  ðŸ“¤
                  </button>
                </div>

                {/* WHAT'S IN THIS COMBO (Combo listings only). Items are plain
                    text: no price, stock, link or buy button â€” the customer
                    buys the complete Combo only. */}
                {setInfo.isSet && (
                  <div className="mt-10">
                    <h2 className="text-2xl font-bold mb-2">What&apos;s in this Combo</h2>
                    <p className="mb-4 text-sm text-gray-600">
                      {setBadgeText(setInfo)}. The price and stock above are for one complete Combo. The items
                      below are sold together and can&apos;t be bought separately from this listing.
                    </p>
                    {setInfo.contentsUnavailable ? (
                      <p className="rounded-2xl border border-gray-200 p-4 text-sm text-gray-600">
                        The list of items in this Combo is not available right now.
                      </p>
                    ) : (
                      <ul className="divide-y rounded-3xl border border-gray-200 text-sm shadow-sm">
                        {setInfo.entries.map((entry, index) => (
                          <li key={index} className="flex flex-wrap items-baseline justify-between gap-2 p-4">
                            <span className="min-w-0 break-words">
                              <span className="font-semibold text-gray-900">{entry.name}</span>
                              {entry.description ? (
                                <span className="block text-gray-500">{entry.description}</span>
                              ) : null}
                            </span>
                            <span className="shrink-0 font-semibold text-gray-700">Ã— {entry.qty}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {/* SPECIFICATIONS */}
                <div className="mt-10">
                  <h2 className="text-2xl font-bold mb-5">Specifications</h2>
                  <div className="overflow-hidden rounded-3xl border border-gray-200 shadow-sm text-sm">
                    {specifications
  .filter(([, value]) => value)
  .map(([label, value], i) => (
    <div
      key={label}
      className={`grid grid-cols-1 md:grid-cols-2 ${
        i % 2 === 0 ? "bg-gray-50" : "bg-white"
      }`}
    >
      <div className="bg-gray-50 p-4 font-semibold text-gray-700">
        {label}
      </div>

      <div className="p-4 break-words min-w-0">
        {value}
      </div>
    </div>
))}
                  </div>
                </div>

                {/* DESCRIPTION */}
    <div className="mt-10">

  <div className="
bg-white
rounded-3xl
border
border-gray-200
shadow-sm
hover:shadow-md
transition-all
duration-300
p-6
">

    <div className="flex items-center gap-3 mb-6">

      <span className="text-3xl">
        ðŸ“
      </span>

      <h2 className="text-2xl font-bold">
        Product Description
      </h2>

    </div>

    <p className="text-gray-900 leading-8 text-[15px] break-words">

      {product.description ||
        "This product does not have a description yet. Please contact the seller for more details."}

    </p>

  </div>

</div>
              </div>
            </div>
          </div>

          {/* RELATED PRODUCTS */}
          {relatedProducts.length > 0 && (
            <div className="mt-10">
             <div className="flex items-center justify-between gap-3 mb-6">

  <div>

    <h2 className="text-3xl font-bold">
      ðŸ”¥ Related Products
    </h2>

    <p className="text-gray-500 mt-1">
      Similar products you may like
    </p>

  </div>

  <Link
    href={`/category/${encodeURIComponent(categoryDisplayName || "")}`}
    className="text-green-600 font-semibold hover:underline"
  >
    View All â†’
  </Link>

</div>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-5">
                {relatedProducts.map((item) => (
                  <Link key={item.id} href={`/product/${item.id}`}>
                    <div
  className="
  bg-white
  rounded-3xl
  border
  border-gray-200
  shadow-sm
  hover:shadow-xl
  hover:-translate-y-1
  transition-all
  duration-300
  overflow-hidden
  "
>
                    <ProductImage
  src={item.image}
  alt={item.name}
  className="w-full h-40 object-contain p-2"
/>
                      <div className="p-4">
                        <h3 className="font-semibold text-sm line-clamp-2 min-h-[40px]">
                          {item.name}
                        </h3>
                        {item.brand && (
 <p className="text-green-600 text-lg font-bold mt-2">
    {item.brand}
  </p>
)}
                        <p className="text-green-600 font-bold mt-1">
                          â‚¹{item.price?.toLocaleString("en-IN")}
                        </p>
                        <p className="text-xs text-gray-500 mt-1">
  {item.category}
</p>
                      </div>
                    </div>
                  </Link>
                ))}
              </div>
            </div>
          )}
         
<FrequentlyBoughtTogether
  currentProductId={product.id}
  category={product.category}
/>

<CustomersAlsoBought
  currentProductId={product.id}
  category={product.category}
/>

<RecentlyViewed
  currentProductId={product.id}
/>
      

          {/* AI Q&A */}
          <div
            className="
            mt-10
            bg-gradient-to-r
            from-indigo-50
            to-violet-50
            border
            border-indigo-100
            rounded-3xl
            p-6
            "
          >
            <div className="flex items-center gap-2 mb-1">
              <span className="text-2xl">ðŸ¤–</span>
              <h2 className="text-2xl font-bold">Ask AI About This Product</h2>
            </div>
            <p className="text-gray-500 mb-5">
              Get an instant answer based on this product&apos;s details.
            </p>
            <div className="flex gap-3">
              <input
                type="text"
                value={aiQuestion}
                onChange={(e) => setAiQuestion(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") askAI();
                }}
                placeholder="e.g. Is this suitable for daily use?"
                className="flex-1 min-w-0 border p-3 rounded-2xl outline-none focus:ring-2 focus:ring-indigo-500 bg-white"
              />
              <button
                onClick={askAI}
                disabled={askingAI}
                className="bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white px-6 rounded-2xl font-semibold transition"
              >
                {askingAI ? "Askingâ€¦" : "Ask AI"}
              </button>
            </div>
            {aiAnswer && (
              <div className="bg-white border border-indigo-200 rounded-2xl p-5 mt-5">
                <p className="font-semibold text-indigo-700 mb-2">
                  âœ¨ AI Answer
                </p>
                <p className="text-gray-700 whitespace-pre-line break-words">{aiAnswer}</p>
              </div>
            )}
          </div>

          {/* QUESTIONS */}
          <div
  className="
  mt-10
  bg-white
  rounded-3xl
  border
  border-gray-200
  shadow-sm
  p-6
  "
>
           <div className="flex items-center justify-between mb-6">

  <div>

    <h2 className="text-2xl font-bold">
      â“ Product Questions
    </h2>

    <p className="text-gray-500 mt-1">
      Ask the seller before purchasing
    </p>

  </div>

</div>
            <div className="flex gap-3 mb-6">
              <input
                type="text"
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="Ask a question about this productâ€¦"
                className="flex-1 min-w-0 border p-3 rounded-2xl outline-none focus:ring-2 focus:ring-green-500"
              />
              <button
                onClick={askQuestion}
                className="bg-green-600 hover:bg-green-700 text-white px-6 rounded-2xl font-semibold transition"
              >
                Ask
              </button>
            </div>
            <div className="space-y-4">
              {questions.length === 0 && (
                <p className="text-gray-400 text-sm">
                  No questions have been asked yet. Ask the seller anything about this product.
                </p>
              )}
              {questions.map((q) => (
                <div
  key={q.id}
 className="
bg-white
border
border-gray-200
rounded-3xl
shadow-sm
hover:shadow-md
transition
p-6
"
>

  <div className="flex items-start justify-between">

    <div>

      <h3 className="text-lg font-bold text-gray-900 break-words">
        â“ {q.question}
      </h3>

      <p className="text-sm text-gray-500 mt-2">
        Asked by {q.customerName}
      </p>

    </div>

  </div>

  {q.answer ? (

    <div className="
bg-green-50
border
border-green-200
rounded-3xl
p-5
mt-5
">
      <p className="font-semibold text-green-700 mb-2">
        âœ… Seller Reply
      </p>

      <p className="text-gray-700 break-words">
        {q.answer}
      </p>

    </div>

  ) : (

    <div className="bg-yellow-50 border border-yellow-100 rounded-2xl p-4 mt-4">

      <p className="text-yellow-700 font-medium">
        â³ Awaiting seller response
      </p>

    </div>

  )}

</div>
          ))}
            </div>
          </div>

          {/* REVIEWS */}
          <div className="mt-8 bg-white rounded-3xl shadow-sm p-6">
            <h2 className="text-2xl font-bold mb-5"> â­ Reviews &amp; Ratings</h2>

        {avgRating && (

<div className="bg-gradient-to-r from-yellow-50 to-orange-50 border border-yellow-200 rounded-3xl p-6 mb-6">

  <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-6">

    <div>

      <p className="text-5xl font-extrabold text-gray-900">
        {avgRating}
      </p>

      <div className="text-yellow-500 text-xl mt-2">

        {"â˜…".repeat(starCount)}

        <span className="text-gray-300">

          {"â˜…".repeat(5 - starCount)}

        </span>

      </div>

      <p className="text-gray-500 mt-2">

        Based on {reviews.length} customer review{reviews.length > 1 ? "s" : ""}

      </p>

    </div>

  </div>

</div>

)}
            <div className="mb-8 space-y-3">

  {[5, 4, 3, 2, 1].map((star, index) => (

    <div
      key={star}
      className="flex items-center gap-3"
    >

      <span className="w-8 font-medium">
        {star}â˜…
      </span>

      <div className="flex-1 bg-gray-200 rounded-full h-3">

        <div
          className="bg-yellow-500 h-3 rounded-full"
          style={{
            width: `${
              reviews.length
                ? (ratingCounts[index] / reviews.length) * 100
                : 0
            }%`,
          }}
        />

      </div>

      <span className="w-8 text-right text-sm">
        {ratingCounts[index]}
      </span>

    </div>

  ))}

</div>

            <div className="flex flex-col sm:flex-row gap-3 mb-6">
              <select
                value={rating}
                onChange={(e) => setRating(Number(e.target.value))}
                className="border p-3 rounded-2xl outline-none focus:ring-2 focus:ring-green-500"
              >
                <option value={0}>Select rating</option>
                <option value={5}>â˜…â˜…â˜…â˜…â˜…</option>
                <option value={4}>â˜…â˜…â˜…â˜…</option>
                <option value={3}>â˜…â˜…â˜…</option>
                <option value={2}>â˜…â˜…</option>
                <option value={1}>â˜…</option>
              </select>
              <input
                value={reviewText}
                onChange={(e) => setReviewText(e.target.value)}
                placeholder="Share your experienceâ€¦"
                className="flex-1 min-w-0 border p-3 rounded-2xl outline-none focus:ring-2 focus:ring-green-500"
              />
              <button
                onClick={submitReview}
                className="bg-green-600 hover:bg-green-700 text-white px-6 rounded-2xl font-semibold transition"
              >
                Submit
              </button>
            </div>

            <div className="space-y-4">
              {reviews.length === 0 && (
                <p className="text-gray-400 text-sm">
                  Be the first customer to review this product.
                </p>
              )}
              {reviews.map((review) => (
                <div
  key={review.id}
  className="
bg-white
rounded-3xl
border
border-gray-200
shadow-sm
hover:shadow-md
transition
p-6
"
>

  <div className="flex justify-between items-start">

    <div>

      <div className="text-yellow-500 text-lg">
        {"â˜…".repeat(review.rating || 0)}
        <span className="text-gray-300">
          {"â˜…".repeat(5 - (review.rating || 0))}
        </span>
      </div>

      <h3 className="font-bold text-lg mt-3">
        {review.customerName}
      </h3>

    </div>

  </div>

  <p className="text-gray-700 mt-5 leading-8 break-words">
    {review.review}
  </p>

</div>
            
               ))}
            </div>
          </div>
        </div>
      </div>
          
      

      {/* SIZE CHART MODAL */}
      {showSizeChart && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
          <div className="bg-white p-6 rounded-2xl w-80 max-w-full">
            <h2 className="text-xl font-bold mb-4">Size Chart</h2>
            <div className="space-y-2 text-sm">
              <div className="flex justify-between border-b pb-1"><span>S</span><span>36</span></div>
              <div className="flex justify-between border-b pb-1"><span>M</span><span>38</span></div>
              <div className="flex justify-between border-b pb-1"><span>L</span><span>40</span></div>
              <div className="flex justify-between border-b pb-1"><span>XL</span><span>42</span></div>
              <div className="flex justify-between"><span>XXL</span><span>44</span></div>
            </div>
            <button
              onClick={() => setShowSizeChart(false)}
              className="mt-5 w-full bg-green-600 hover:bg-green-700 text-white py-2.5 rounded-2xl font-semibold transition"
            >
              Close
            </button>
          </div>
        </div>
      )}

      {/* MOBILE STICKY BAR */}
      <div className="md:hidden fixed bottom-12 left-0 right-0 bg-white border-t p-3 flex gap-2 z-40">
        <button
          onClick={addToCart}
          disabled={product.stock <= 0}
          className="flex-1 bg-green-600 disabled:opacity-50 text-white py-3 rounded-2xl font-bold"
        >
         ðŸ›’ Add to Cart
        </button>
        <button
          onClick={buyNow}
          disabled={product.stock <= 0}
          className="flex-1 bg-blue-600 disabled:opacity-50 text-white py-3 rounded-2xl font-bold text-center"
        >
         âš¡ Buy Now
        </button>
      </div>
      {showGallery && (
 <div
  ref={galleryRef}
  role="dialog"
  aria-modal="true"
  aria-label={`${product.name} image gallery`}
  tabIndex={-1}
  className="fixed inset-0 bg-black/90 z-[100] flex items-center justify-center p-4"
  onClick={() => setShowGallery(false)}
>

    <button
      onClick={() => setShowGallery(false)}
      aria-label="Close gallery"
      className="absolute top-5 right-5 text-white text-4xl font-bold hover:text-red-400"
    >
      âœ•
    </button>

    <button
      onClick={() => {
        const images = (product.images?.length
          ? product.images
          : [product.image]
        ).filter(Boolean) as string[];

        const index = images.indexOf(selectedImage);

        setSelectedImage(
          images[(index - 1 + images.length) % images.length]
        );
      }}
      aria-label="Previous image"
      className="absolute left-5 text-white text-5xl font-bold"
    >
      â€¹
    </button>

   <div
  className="flex flex-col items-center w-full"
  onClick={(e) => e.stopPropagation()}
>

  <div className="relative w-full max-w-5xl h-[70vh]">

    <Image
      src={selectedImage || PRODUCT_IMAGE_PLACEHOLDER}
      unoptimized={!isOptimizableImageSrc(selectedImage || PRODUCT_IMAGE_PLACEHOLDER)}
      alt={productImageAlt(product.name)}
      fill
      onError={() => setSelectedImage(PRODUCT_IMAGE_PLACEHOLDER)}
      className="object-contain"
      sizes="100vw"
    />

  </div>

  <div className="flex gap-3 mt-6 overflow-x-auto max-w-full">

    {(product.images?.length
      ? product.images
      : [product.image]
    )
      .filter(Boolean)
      .map((img, index) => (

        <Image
          key={index}
          src={img as string}
          unoptimized={!isOptimizableImageSrc(img as string)}
          alt={`${product.name}-${index}`}
          width={70}
          height={70}
          onClick={() => setSelectedImage(img as string)}
          className={`w-16 h-16 rounded-xl object-cover cursor-pointer border-2 transition ${
            selectedImage === img
              ? "border-green-500"
              : "border-gray-400"
          }`}
        />

      ))}

  </div>

</div>

    <button
      onClick={() => {
        const images = (product.images?.length
          ? product.images
          : [product.image]
        ).filter(Boolean) as string[];

        const index = images.indexOf(selectedImage);

        setSelectedImage(
          images[(index + 1) % images.length]
        );
      }}
      aria-label="Next image"
      className="absolute right-5 text-white text-5xl font-bold"
    >
      â€º
    </button>

  </div>
)}
    </>
  );
}
