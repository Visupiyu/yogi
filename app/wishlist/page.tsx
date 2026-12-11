"use client";

import { readJsonArray } from "@/lib/safeStorage";
import {
  useEffect,
  useRef,
  useState,
} from "react";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { doc, getDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { hasStockBearingVariants } from "@/lib/products/inventory";
import { isProductVisible } from "@/lib/products/visibility";
import { fetchSetPurchasable } from "@/lib/storefront/setAvailabilityClient";
import ProductImage from "@/components/ProductImage";
import { comboBadgeLabel } from "@/lib/storefront/setPresentation";
import ComboBadge from "@/components/products/ComboBadge";

export default function WishlistPage() {

  const router = useRouter();

  const [wishlist, setWishlist] =
    useState<any[]>([]);
  // Combo badge text per product id, from the live product (display only;
  // never written into the stored wishlist).
  const [comboLabels, setComboLabels] = useState<Record<string, string>>({});

  /* LOAD WISHLIST */

  useEffect(() => {

    const storedWishlist =
      readJsonArray("wishlist");

    setWishlist(storedWishlist);

    // price/stock are snapshots from whenever each item was added —
    // sometimes long ago, since nothing else ever refreshes them.
    // Refresh here so a price change or restock actually shows up.
    const refreshLiveData = async () => {
      if (storedWishlist.length === 0) return;

      try {
        const labels: Record<string, string> = {};
        const updated = await Promise.all(
          storedWishlist.map(async (item: any) => {
            const snap = await getDoc(doc(db, "products", item.id));
            if (snap.exists()) {
              const label = comboBadgeLabel(snap.data());
              if (label) labels[item.id] = label;
            }
            return snap.exists()
              ? {
                  ...item,
                  price: Number(snap.data().sellingPrice ?? snap.data().price ?? item.price),
                  stock: Number(snap.data().stock ?? item.stock),
                }
              : item;
          })
        );

        setWishlist(updated);
        setComboLabels(labels);
      } catch (error) {
        console.error("Failed to refresh wishlist:", error);
      }
    };

    refreshLiveData();

  }, []);

  /* REMOVE ITEM */

  const removeItem = (
  index:number
)=>{

  const updatedWishlist =
    wishlist.filter(
      (_,i)=>
        i !== index
    );

  setWishlist(
    updatedWishlist
  );

  localStorage.setItem(
    "wishlist",
    JSON.stringify(
      updatedWishlist
    )
  );

  window.dispatchEvent(
    new Event(
      "wishlistUpdated"
    )
  );

};

  /* MOVE TO CART */

  // The live-product check below is async, so a second tap while it is in
  // flight would otherwise add the product twice.
  const movingRef = useRef(false);

  const moveToCart = async (item: any) => {
    if (movingRef.current) return;
    movingRef.current = true;
    try {
      await moveToCartCore(item);
    } finally {
      movingRef.current = false;
    }
  };

  const moveToCartCore = async (
    item: any
  ) => {

    if (item.stock <= 0) {
      return;
    }

    // A wishlist entry is a PRODUCT, not a chosen variant (the heart on a card or
    // the product page never records a selection), so for a product whose stock
    // lives on its variants there is nothing to say WHICH variant to add — and
    // the server refuses a variant product's line without a variantId. Check the
    // live product (the saved snapshot may predate the variants) and, for those
    // products, send the customer to pick an option instead of adding a line
    // that would fail at checkout. No variant is ever guessed.
    let live: any;
    try {
      const liveSnap = await getDoc(doc(db, "products", item.id));
      // Sets only when the server reports the purchase gate ON (fails closed).
      const setPurchasable = await fetchSetPurchasable();
      if (!liveSnap.exists() || !isProductVisible(liveSnap.data(), { setPurchasable })) {
        alert("This product is no longer available.");
        return;
      }
      live = liveSnap.data();
    } catch (error) {
      console.error("Wishlist: could not check product:", error);
      alert("Couldn't check this product right now. Please try again.");
      return;
    }

    if (hasStockBearingVariants(live.variants)) {
      alert(
        "This product has options (such as size or colour). Please choose one on the product page."
      );
      router.push(`/product/${item.id}`);
      return;
    }

    const liveStock = Number.isFinite(Number(live.stock))
      ? Number(live.stock)
      : Number(item.stock);

    if (liveStock <= 0) {
      alert("This product is out of stock.");
      return;
    }

    const cart =
      readJsonArray("cart");

    const exists =
      cart.findIndex(
        (cartItem: any) =>
          cartItem.id === item.id
      );

    if (exists > -1) {

      if(

  cart[exists].qty <

  liveStock

){

  cart[exists].qty += 1;

}

    } else {

      cart.push({

        id: item.id,
        name: item.name,
        price: item.price,
        image: item.image || "",
        qty: 1,
        vendorId:
  item.vendorId,

stock:
  liveStock,

      });

    }

    localStorage.setItem(
      "cart",
      JSON.stringify(cart)
    );

    window.dispatchEvent(
      new Event("cartUpdated")
    );

    alert("Added to cart");

const updatedWishlist =
  wishlist.filter(
    (wishlistItem) =>
      wishlistItem.id !== item.id
  );

setWishlist(
  updatedWishlist
);

localStorage.setItem(
  "wishlist",
  JSON.stringify(
    updatedWishlist
  )
);

window.dispatchEvent(
  new Event(
    "wishlistUpdated"
  )
);

};

 return (

    <section className="
      py-10
      px-4
    ">

      <div className="
        max-w-7xl
        mx-auto
      ">

        <Link href="/profile" className="inline-flex items-center gap-1 text-sm font-medium text-gray-600 hover:text-gray-900 mb-4">← Back to Profile</Link>

       <div
  className="
    bg-gradient-to-r
    from-green-600
    to-blue-600
    rounded-3xl
    text-white
    p-5
    md:p-8
    mb-8
  "
>
  <h1 className="text-2xl md:text-4xl font-bold">
    ❤️ My Wishlist
  </h1>

  <p className="mt-2 text-lg opacity-90">
    Your favourite products in one place
  </p>

  <p className="opacity-80">
    Move products to your cart anytime.
  </p>
</div>

<div className="grid grid-cols-2 lg:grid-cols-4 gap-3 md:gap-5 mb-8">

  <div className="bg-white rounded-2xl shadow-sm p-3 md:p-5 text-center min-w-0">
    <p className="text-gray-500 text-sm">
      Wishlist Items
    </p>

    <h2 className="text-2xl md:text-3xl font-bold mt-2 break-words">
      {wishlist.length}
    </h2>
  </div>

  <div className="bg-white rounded-2xl shadow-sm p-3 md:p-5 text-center min-w-0">
    <p className="text-gray-500 text-sm">
      In Stock
    </p>

    <h2 className="text-2xl md:text-3xl font-bold mt-2 break-words">
      {
        wishlist.filter(
          i=>i.stock>0
        ).length
      }
    </h2>
  </div>

  <div className="bg-white rounded-2xl shadow-sm p-3 md:p-5 text-center min-w-0">
    <p className="text-gray-500 text-sm">
      Total Value
    </p>

    <h2 className="text-2xl md:text-3xl font-bold mt-2 break-words">
      ₹{
        wishlist.reduce(
          (sum,item)=>
          sum+Number(item.price),
          0
        ).toLocaleString("en-IN")
      }
    </h2>
  </div>

  <div className="bg-white rounded-2xl shadow-sm p-3 md:p-5 text-center min-w-0">
    <p className="text-gray-500 text-sm">
      Free Delivery
    </p>

    <h2 className="text-3xl mt-2">
      🚚
    </h2>
  </div>

</div>

        {wishlist.length === 0 ? (

          <div className="
            bg-white
            rounded-3xl
            shadow-md
            p-10
            text-center
          ">

            <p className="
              text-gray-500
              text-lg
            ">
             ❤️ Your Wishlist is Empty
            </p>

            <Link href="/">

              <button className="
                mt-6
                bg-green-600
                hover:bg-green-700
                text-white
                px-6
                py-3
                rounded-xl
                font-semibold
              ">
                Continue Shopping
              </button>

            </Link>
            <div className="mt-10">

<p className="font-bold mb-4">

Popular Categories

</p>

<div className="flex justify-center gap-3 flex-wrap">

<span className="bg-white shadow rounded-full px-4 py-2">

📱 Mobiles

</span>

<span className="bg-white shadow rounded-full px-4 py-2">

👗 Fashion

</span>

<span className="bg-white shadow rounded-full px-4 py-2">

💻 Electronics

</span>

<span className="bg-white shadow rounded-full px-4 py-2">

🛒 Grocery

</span>

</div>

</div>

          </div>
          
        ) : (

          <div className="
            grid
            grid-cols-1
            sm:grid-cols-2
            lg:grid-cols-3
            xl:grid-cols-4
            gap-6
          ">

            {wishlist.map(
              (
                item: any,
                index: number
              ) => (

              <div
                key={index}
                className="
                  bg-white
                  rounded-3xl
                  shadow-lg
hover:shadow-2xl
transition
duration-300
                  overflow-hidden
                "
              >

                <Link href={`/product/${item.id}`}>

  <ProductImage loading="lazy" decoding="async"
    src={item.image}
    alt={item.name}
   className="
w-full
h-64
object-cover
cursor-pointer
hover:scale-105
transition
duration-500
"
  />

</Link>

                <div className="p-5">

                  <Link href={`/product/${item.id}`}>

  <h2 className="
    text-lg
    font-bold
    line-clamp-2
    min-h-[56px]
    hover:text-green-600
    cursor-pointer
  ">
    {item.name}
  </h2>
  <ComboBadge product={{ setLabel: comboLabels[item.id] }} />

</Link>

                  <p className="
                    text-green-600
                    font-bold
                    text-2xl
                    mt-3
                  ">
                    ₹{item.price}
                  </p>

                  {item.stock > 0 ? (

  <p className="
    text-green-600
    font-semibold
    mt-2
  ">
    ✓ In Stock
  </p>
  
) : (

  <p className="
    text-red-500
    font-semibold
    mt-2
  ">
    Out Of Stock
  </p>

)}

<p className="text-sm text-green-600 mt-1">

🚚 Free Delivery

</p>

                  {/* BUTTONS */}

                  <div className="
                    mt-5
                    flex
                    flex-col
                    gap-3
                  ">

                    <button
                   className={`
  py-3
  rounded-xl
  font-semibold
  transition

  ${
    item.stock > 0
      ? "bg-green-600 hover:bg-green-700 text-white"
      : "bg-gray-300 text-gray-500 cursor-not-allowed"
  }
`}
                      onClick={() =>
                        moveToCart(item)
                      }
                      disabled={item.stock <= 0}
                     >
                    🛒 Move To Cart
                    </button>

                    <button
                      onClick={() =>
                        removeItem(index)
                      }
                     className="
    bg-red-500
    hover:bg-red-600
    text-white
    py-3
    rounded-xl
    font-semibold
    transition
  "
>

                    🗑 Remove
                    </button>

                  

                  </div>

                </div>

              </div>

            ))}

          </div>

        )}

      </div>
      <div className="text-center py-10 text-gray-400">

Need Help?

<Link
href="/support"
className="text-green-600 ml-2 hover:underline"
>

Contact Support

</Link>

</div>

    </section>

  );

  }