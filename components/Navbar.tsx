"use client";

import { parseJson, readJsonArray } from "@/lib/safeStorage";
import Link from "next/link";
import { useState, useEffect, useRef } from "react";
import { ShoppingCart, Heart, User, Search } from "lucide-react";
import { getVisibleCatalog } from "@/lib/storefront/catalogScan";
import { fetchSetPurchasable } from "@/lib/storefront/setAvailabilityClient";
import { rankProducts } from "@/lib/storefront/searchRelevance";
import { useRouter } from "next/navigation";
import { motion } from "framer-motion";
import Image from "next/image";
import { getCartCount } from "@/lib/cart";
import AccountMenu from "@/components/AccountMenu";
import ProductImage from "@/components/ProductImage";
import { comboBadgeLabel } from "@/lib/storefront/setPresentation";
import ComboBadge from "@/components/products/ComboBadge";

type ProductSuggestion = {
  id: string;
  name: string;
  /** Combo badge text ("" for a single product); display only. */
  setLabel?: string;
  image?: string;
  price?: number;
};

type User = {
  name?: string;
  email?: string;
  businessName?: string;
};
type CartItem = {
  qty?: number;
};

export default function Navbar() {
  const router = useRouter();

  const [search, setSearch] = useState("");
  const [suggestions, setSuggestions] = useState<ProductSuggestion[]>([]);
  const [showSuggestions, setShowSuggestions] = useState(false);
  const [selectedSuggestion, setSelectedSuggestion] = useState(-1);
  const [recentSearches, setRecentSearches] = useState([]);
  const trendingSearches = [
  "Grocery",
  "Beauty",
  "Men Fashion",
  "Women Fashion",
  "Accessories",
  "Pet Supplies",
  "Toys",
  "Sports",
  "Health Care",
  "Stationery",
];
  const [cartCount, setCartCount] = useState(0);
  const [wishlistCount, setWishlistCount] = useState(0);
  const [user, setUser] = useState<User | null>(null);
  // Same admin > vendor > customer precedence loadUser() already uses to
  // pick which saved session to display — reused here to route the
  // profile button, since neither a vendor nor an admin session has a
  // /profile page of its own (that's the customer account area).
  const [isVendor, setIsVendor] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const searchRef = useRef<HTMLDivElement>(null);

  const handleSearch = () => {
    const q = search.trim();
    if (!q) return;
    setSuggestions([]);
    setShowSuggestions(false);
    const history = readJsonArray("recentSearches");

const updated = [
  search,
  ...history.filter((item: string) => item !== search),
].slice(0, 8);

localStorage.setItem(
  "recentSearches",
  JSON.stringify(updated)
);
    router.push(`/search?q=${encodeURIComponent(q)}`);
  };

  /* CART + WISHLIST COUNTS */
  useEffect(() => {
    const updateCounts = () => {
     setCartCount(getCartCount()); 

      const wishlist = readJsonArray("wishlist");
      setWishlistCount(wishlist.length);
    };

    updateCounts();
    window.addEventListener("storage", updateCounts);
    window.addEventListener("cartUpdated", updateCounts as EventListener);
    window.addEventListener("wishlistUpdated", updateCounts as EventListener);

    return () => {
      window.removeEventListener("storage", updateCounts);
      window.removeEventListener("cartUpdated", updateCounts as EventListener);
      window.removeEventListener(
        "wishlistUpdated",
        updateCounts as EventListener
      );
    };
  }, []);

  /* LOAD USER */
 const loadUser = () => {
  // Each cached value is parsed defensively: a corrupt "user"/"vendor"/"admin"
  // entry is treated as signed-out display state instead of throwing on every page.
  const savedAdmin = parseJson(localStorage.getItem("admin"));
  const savedVendor = parseJson(localStorage.getItem("vendor"));
  const savedUser = parseJson(localStorage.getItem("user"));

  if (savedAdmin) {
    setUser(savedAdmin);
    setIsVendor(false);
    setIsAdmin(true);
  } else if (savedVendor) {
    setUser(savedVendor);
    setIsVendor(true);
    setIsAdmin(false);
  } else if (savedUser) {
    setUser(savedUser);
    setIsVendor(false);
    setIsAdmin(false);
  } else {
    setUser(null);
    setIsVendor(false);
    setIsAdmin(false);
  }
};

useEffect(() => {
  loadUser();

  window.addEventListener("storage", loadUser);

  return () => {
    window.removeEventListener("storage", loadUser);
  };
}, []);

  /* SEARCH SUGGESTIONS (debounced) */
  useEffect(() => {
    const trimmed = search.trim();
    if (trimmed.length < 2) {
      setSuggestions([]);
      return;
    }

    const t = setTimeout(async () => {
      try {
        // One shared, cached, paged read of the visible catalog (never a
        // per-keystroke read of the whole collection, and no hidden cap).
        // Already limited to customer-visible products.
        const { products } = await getVisibleCatalog({ setPurchasable: await fetchSetPurchasable() });
        const items: ProductSuggestion[] = [];
        // Same word-based matching and relevance order as the search page
        // (lib/storefront/searchRelevance.ts), so the top suggestions are the
        // best matches — not whichever products come first by document id.
        // Category names are not resolved here, to keep the catalog tree out
        // of the site-wide Navbar bundle; the search page does resolve them.
        for (const { id, data } of rankProducts(products, trimmed)) {
          const fullTitle: string = data.title || data.name || "";
          const shortTitle: string = data.shortTitle || "";
          items.push({
            id,
            name: shortTitle || fullTitle,
            setLabel: comboBadgeLabel(data),
            image:
              data.thumbnail ||
              (Array.isArray(data.images) ? data.images[0] : "") ||
              data.image ||
              "",
            price: Number(data.sellingPrice ?? data.price ?? 0),
          });
          if (items.length >= 5) break;
        }
        setSuggestions(items.slice(0, 5));
        setShowSuggestions(true);
      } catch (error) {
        console.error(error);
      }
    }, 300);

    return () => clearTimeout(t);
  }, [search]);

  /* CLOSE SUGGESTIONS ON OUTSIDE CLICK */
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) {
        setShowSuggestions(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const userLabel = user?.businessName
    ? user.businessName
    : user?.name
    ? user.name
    : user?.email
    ? user.email.length > 18
      ? user.email.substring(0, 18) + "..."
      : user.email
    : "Login";
    useEffect(() => {
  const history = readJsonArray<never>("recentSearches");

  setRecentSearches(history);
}, []);

  return (
    <motion.header className="sticky top-0 z-50 bg-gradient-to-r from-green-200 via-green-50 to-blue-100 border-b border-gray-200 shadow-md">
      <div className="max-w-screen-2xl mx-auto px-4">
        <div className="h-16 flex items-center justify-between gap-3 md:gap-6">
          {/* LOGO */}
  <Link href="/" className="shrink-0 flex items-center gap-2">
  <Image
   src="/logo.png"
   loading="eager"
    alt="YOMICO"
    width={160}
    height={64}
    priority
    className="h-18 md:h-20 w-auto object-contain"
  />
  <div className="hidden md:block leading-tight">
    {/* A brand label, not a heading: every page renders its own h1, and a site-wide
        h1 here made two on every page. */}
    <span className="block text-lg font-extrabold tracking-wide text-green-700">
      YOMICO
    </span>
    <p className="text-[10px] text-gray-600 -mt-0.5">
      India&apos;s Multi-Vendor Marketplace
    </p>
  </div>
</Link>

          {/* SEARCH */}
          <div className="flex-1 flex">
            <div className="w-full relative max-w-2xl mx-auto" ref={searchRef}>
              <input
                type="text"
                aria-label="Search products"
                aria-expanded={showSuggestions}
                aria-controls="search-suggestions"
                aria-autocomplete="list"
                autoComplete="off"
                placeholder="Search on YOMICO..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
         onKeyDown={(e) => {

  if (e.key === "Escape") {
    setShowSuggestions(false);
    return;
  }

  if (e.key === "ArrowDown") {
    e.preventDefault();

    setSelectedSuggestion((prev) =>
      Math.min(
        prev + 1,
        (search.trim() ? suggestions.length : recentSearches.length) - 1
      )
    );

    return;
  }

  if (e.key === "ArrowUp") {
    e.preventDefault();

    setSelectedSuggestion((prev) =>
      Math.max(prev - 1, -1)
    );

    return;
  }

  if (e.key === "Enter") {

    if (
      search.trim() &&
      selectedSuggestion >= 0 &&
      suggestions[selectedSuggestion]
    ) {
      window.location.href = `/product/${suggestions[selectedSuggestion].id}`;
      return;
    }

    if (
      !search.trim() &&
      selectedSuggestion >= 0 &&
      recentSearches[selectedSuggestion]
    ) {
      window.location.href = `/search?q=${encodeURIComponent(
        recentSearches[selectedSuggestion]
      )}`;
      return;
    }

    handleSearch();
  }

}}
                onFocus={() => setShowSuggestions(true)}
                className="w-full border border-gray-300 bg-white text-gray-800 placeholder:text-gray-400 rounded-full py-2.5 pl-4 pr-14 md:pl-5 md:pr-28 outline-none focus:border-green-500 text-sm md:text-base"
              />

              {showSuggestions && (suggestions.length > 0 || (!search.trim() && recentSearches.length > 0)) && (
                <div
                  id="search-suggestions"
                  role="region"
                  aria-label="Search suggestions"
                  className="absolute top-full left-0 w-full bg-white border border-slate-200 shadow-xl rounded-2xl mt-2 z-50 overflow-hidden"
                >
                  {search.trim() ? (

  suggestions.map((item, index) => (
    <Link
      key={item.id}
      href={`/product/${item.id}`}
      onClick={() => {
        setSuggestions([]);
        setShowSuggestions(false);
      }}
    >
      <div
  className={`flex items-center gap-4 p-3 transition ${
    selectedSuggestion === index
      ? "bg-green-100"
      : "hover:bg-gray-100"
  }`}
>
        <ProductImage
          src={item.image}
          alt=""
          className="w-14 h-14 object-cover rounded-xl"
        />

        <div>
          <p className="font-semibold line-clamp-1">
            {item.name}
          </p>
          <ComboBadge product={item} />

          <p className="text-green-600 font-bold">
            ₹{Number(item.price || 0).toLocaleString("en-IN")}
          </p>
        </div>
      </div>
    </Link>
  ))

) : (

  recentSearches.map((item, index) => (
    
    <Link
      key={index}
      href={`/search?q=${encodeURIComponent(item)}`}
      onClick={() => {
        setShowSuggestions(false);
      }}
    >
      <div
  className={`flex items-center gap-3 p-3 transition ${
    selectedSuggestion === index
      ? "bg-green-100"
      : "hover:bg-gray-100"
  }`}
>
        <span className="text-lg">🕒</span>
        <span>{item}</span>
      </div>
    </Link>
  ))

)}
{!search.trim() && (
  <>
    <div className="border-t border-gray-200 mt-1" />

    <div className="px-4 py-2 text-xs font-bold text-gray-500 uppercase">
      🔥 Trending Searches
    </div>

    {trendingSearches.map((item) => (
      <Link
        key={item}
        href={`/search?q=${encodeURIComponent(item)}`}
        onClick={() => {
          setShowSuggestions(false);
        }}
      >
        <div className="flex items-center gap-3 p-3 hover:bg-orange-50 transition">
          <span>🔥</span>
          <span>{item}</span>
        </div>
      </Link>
    ))}
  </>
)}
  {search.trim() && (
  <Link
    href={`/search?q=${encodeURIComponent(search)}`}
    onClick={() => {
      setSuggestions([]);
      setShowSuggestions(false);
    }}
  >
    <div className="border-t bg-green-50 hover:bg-green-100 p-3 text-center font-semibold text-green-700 transition">
      🔍 View all results for "<span className="font-bold">{search}</span>"
    </div>
  </Link>
)}
                </div>
              )}

              <button
                onClick={handleSearch}
                aria-label="Search"
                className="absolute right-2 top-1/2 -translate-y-1/2 bg-gradient-to-r from-green-600 to-blue-600 hover:from-green-500 hover:to-blue-500 text-white px-3 py-2 rounded-full"
              >
                <div className="flex items-center gap-2">
                  <Search size={18} />
                  <span className="hidden md:block">Search</span>
                </div>
              </button>
            </div>
          </div>

          {/* RIGHT */}
          <div className="hidden md:flex items-center gap-6">
            {/* WISHLIST */}
            <Link
              href="/wishlist"
              className="relative"
              aria-label={wishlistCount > 0 ? `Wishlist, ${wishlistCount} items` : "Wishlist"}
            >
              <Heart className="w-6 h-6 text-gray-700" aria-hidden="true" />
              {wishlistCount > 0 && (
                <span className="absolute -top-2 -right-2 bg-red-500 text-white text-xs w-5 h-5 rounded-full flex items-center justify-center">
                  {wishlistCount}
                </span>
              )}
            </Link>

            {/* CART */}
            <Link
              href="/cart"
              className="relative"
              aria-label={cartCount > 0 ? `Cart, ${cartCount} items` : "Cart"}
            >
              <ShoppingCart className="w-6 h-6 text-gray-700" aria-hidden="true" />
              {cartCount > 0 && (
                <span className="absolute -top-2 -right-2 bg-red-500 text-white text-xs w-5 h-5 rounded-full flex items-center justify-center">
                  {cartCount}
                </span>
              )}
            </Link>

            {/* PROFILE / ACCOUNT — vendors and admins have no /profile (that's
                the customer account area), so those sessions keep a direct link
                to their own dashboard. Customers and logged-out visitors get the
                account dropdown (AccountMenu), which reuses this same
                localStorage-derived user state. */}
            {isAdmin || isVendor ? (
              <Link href={isAdmin ? "/admin" : "/seller/settings"}>
                <div className="flex items-center gap-2 bg-gradient-to-r from-green-600 to-blue-600 hover:from-green-500 hover:to-blue-500 text-white px-4 py-2 rounded-full transition">
                  <User size={18} />
                  <span className="hidden md:block">{userLabel}</span>
                </div>
              </Link>
            ) : (
              <AccountMenu user={user} />
            )}
          </div>
        </div>
      </div>
    </motion.header>
  );
}
