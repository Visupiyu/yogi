"use client";

import { useEffect, useMemo, useState } from "react";
import { doc, serverTimestamp, setDoc } from "firebase/firestore";
import { db, auth } from "@/lib/firebase";
import { catalogTree } from "@/lib/catalog/catalogTree";
import {
  DEFAULT_HIDDEN_CATEGORY_IDS,
  getHiddenCategoryIds,
} from "@/lib/catalog/categoryVisibility";
import { toast } from "sonner";

export default function AdminCategoriesPage() {
  const [hiddenIds, setHiddenIds] = useState<string[]>([...DEFAULT_HIDDEN_CATEGORY_IDS]);
  const [loading, setLoading] = useState(true);
  const [savingId, setSavingId] = useState<string | null>(null);

  const categories = useMemo(
    () => [...catalogTree].filter((node) => node.level === 1).sort((a, b) => a.sortOrder - b.sortOrder),
    []
  );

  useEffect(() => {
    let active = true;
    getHiddenCategoryIds()
      .then((ids) => { if (active) setHiddenIds(ids); })
      .catch((error) => {
        console.error(error);
        toast.error("Could not load category visibility.");
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  async function setVisibility(categoryId: string, shouldHide: boolean) {
    const next = shouldHide
      ? [...new Set([...hiddenIds, categoryId])]
      : hiddenIds.filter((id) => id !== categoryId);

    setSavingId(categoryId);
    try {
      await setDoc(
        doc(db, "settings", "categoryVisibility"),
        {
          hiddenCategoryIds: next,
          updatedAt: serverTimestamp(),
          updatedBy: auth.currentUser?.email || "",
        },
        { merge: true }
      );
      setHiddenIds(next);
      toast.success(shouldHide ? "Category hidden from customers." : "Category is visible to customers.");
    } catch (error) {
      console.error(error);
      toast.error("Could not update category visibility. No change was saved.");
    } finally {
      setSavingId(null);
    }
  }

  return (
    <main className="min-h-screen bg-gray-100 p-4 md:p-8">
      <div className="mx-auto max-w-5xl">
        <header className="mb-6 rounded-2xl bg-gradient-to-r from-green-600 to-blue-600 p-6 text-white">
          <h1 className="text-3xl font-bold">Category Management</h1>
          <p className="mt-2 text-green-50">
            Hide or restore categories without deleting category records or products.
          </p>
        </header>

        <section className="rounded-2xl bg-white p-5 shadow-sm">
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-xl font-semibold">Storefront visibility</h2>
              <p className="text-sm text-gray-500">Hidden categories remain in the catalog and can be restored at any time.</p>
            </div>
            <span className="rounded-full bg-gray-100 px-3 py-1 text-sm font-medium text-gray-700">
              {categories.length - categories.filter((item) => hiddenIds.includes(item.id)).length} visible · {hiddenIds.length} hidden
            </span>
          </div>

          {loading ? (
            <p className="py-8 text-center text-gray-500">Loading categories…</p>
          ) : (
            <div className="divide-y">
              {categories.map((category) => {
                const hidden = hiddenIds.includes(category.id);
                return (
                  <div key={category.id} className="flex flex-wrap items-center justify-between gap-3 py-4">
                    <div>
                      <p className="font-semibold text-gray-900">{category.name}</p>
                      <p className="text-xs text-gray-500">{category.id} · {category.children?.length || 0} direct subcategories</p>
                    </div>
                    <div className="flex items-center gap-3">
                      <span className={hidden ? "text-sm font-medium text-gray-500" : "text-sm font-medium text-green-700"}>
                        {hidden ? "Hidden" : "Visible"}
                      </span>
                      <button
                        type="button"
                        disabled={savingId !== null}
                        onClick={() => void setVisibility(category.id, !hidden)}
                        className={hidden
                          ? "rounded-lg bg-green-600 px-4 py-2 text-sm font-semibold text-white hover:bg-green-700 disabled:opacity-50"
                          : "rounded-lg border border-gray-300 bg-white px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50"}
                      >
                        {savingId === category.id ? "Saving…" : hidden ? "Unhide" : "Hide"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
