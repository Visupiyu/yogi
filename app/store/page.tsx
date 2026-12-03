import Link from "next/link";
import { getAdminDb } from "@/lib/firebaseAdmin";
import {
  loadStoreDirectory,
  logStoreDirectoryFailure,
  storeDirectoryCountLabel,
  type StoreDirectoryEntry,
} from "@/lib/storefront/storeDirectory";

// Public stores directory, rendered on the SERVER (H1 / M-1). The browser
// receives only the rendered list of Approved stores built from allow-listed
// fields (lib/storefront/storeDirectory.ts) — never raw vendors_public
// documents, and nothing about Pending, Rejected, Blocked or suppressed sellers.
//
// Rendered per request: the list must reflect current approvals, and it must
// never be prerendered at build time (that would query Firestore during
// `next build`).
export const dynamic = "force-dynamic";

export default async function StoresPage() {
  let stores: StoreDirectoryEntry[] = [];
  let hasMore = false;
  let loadError: string | null = null;
  try {
    ({ stores, hasMore } = await loadStoreDirectory(getAdminDb()));
  } catch (error) {
    // Server log: a safe code only. No details to the browser; it gets a retry link.
    logStoreDirectoryFailure(error);
    loadError = "We couldn't load stores right now. Please try again.";
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-green-50 via-white to-blue-50">
      <div className="max-w-7xl mx-auto px-4 py-12">
        <h1 className="text-5xl font-bold text-center mb-4">All Stores</h1>

        <p className="text-center text-gray-600 mb-12">
          Explore stores and discover products from trusted vendors.
        </p>

        {!loadError && (
          <p className="text-center text-green-600 font-semibold mb-10">
            {storeDirectoryCountLabel({ stores, hasMore })} Stores Available
          </p>
        )}

        {loadError && (
          <div className="max-w-xl mx-auto mb-10 text-center" role="alert">
            <p className="text-gray-700 mb-3">{loadError}</p>
            <Link href="/store" className="inline-block rounded-xl border px-4 py-2 font-semibold">
              Try again
            </Link>
          </div>
        )}

        {!loadError && stores.length === 0 && (
          <p className="text-center text-gray-500">No stores found.</p>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-8">
          {stores.map((store) => (
            <div
              key={store.uid}
              className="bg-white p-5 sm:p-8 rounded-2xl shadow hover:shadow-xl transition"
            >
              <div className="flex items-center gap-4 mb-4">
                <img loading="lazy" decoding="async"
                  src={store.storeLogo || "/user.png"}
                  alt=""
                  className="w-16 h-16 shrink-0 rounded-full object-cover border"
                />

                <div className="min-w-0">
                  <h2 className="text-2xl font-bold break-words">{store.businessName}</h2>
                  <p className="text-sm text-gray-500">Verified Seller</p>
                </div>
              </div>

              <p className="text-gray-600 mb-2">
                {store.city}, {store.state}
              </p>

              <p className="text-gray-600 mb-6">Vendor Verified Seller</p>

              <div className="mb-4">
                <span className="inline-block bg-green-100 text-green-700 px-3 py-1 rounded-full text-sm font-semibold">
                  Verified Store
                </span>

                <span className="inline-block bg-yellow-100 text-yellow-700 px-3 py-1 rounded-full text-sm font-semibold ml-2">
                  ⭐ {store.rating ? store.rating : "New"}
                </span>
              </div>

              <div>
                <Link
                  href={`/store/${store.uid}`}
                  className="inline-block bg-gradient-to-r from-green-600 to-blue-600 hover:from-green-500 hover:to-blue-500 text-white px-5 py-3 rounded-xl font-semibold"
                >
                  Visit Store
                </Link>
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
