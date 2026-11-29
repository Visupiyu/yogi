"use client";

// AI Listing Assistant (V1) — suggests a title, short title, short
// description, detailed description and highlights from the listing details
// the seller has entered (app/api/ai/listing-assistant). Every suggestion is
// editable; the seller applies a field — or all of them — into the product
// form. Nothing is saved, published or submitted from here: the product is
// saved only by the form's own Save button, with its existing rules.
//
// Only title, short title and description are ever written to the form
// (onApply). The product has no separate short-description or highlights
// field, so those go into the description (lib/ai/seller/listingAssistantShared).

import { useState } from "react";
import { auth } from "@/lib/firebase";
import {
  composeDescription,
  highlightsBlock,
  type ListingOutput,
} from "@/lib/ai/seller/listingAssistantShared";

export type ListingContext = {
  title: string;
  brand: string;
  model: string;
  category: string;
  description: string;
};

type Props = {
  context: ListingContext;
  /** Only these three fields can ever be applied. */
  onApply: (patch: { title?: string; shortTitle?: string; description?: string }) => void;
  onClose: () => void;
  /** An edit of an approved product goes back to review when saved. */
  isEditing: boolean;
};

type Draft = { title: string; shortTitle: string; shortDescription: string; description: string; highlights: string };

const toDraft = (o: ListingOutput): Draft => ({ ...o, highlights: o.highlights.join("\n") });
const highlightsOf = (d: Draft) => d.highlights.split("\n").map((h) => h.replace(/^[-•*\s]+/, "").trim()).filter(Boolean);

export default function ListingAssistant({ context, onApply, onClose, isEditing }: Props) {
  const [features, setFeatures] = useState("");
  const [draft, setDraft] = useState<Draft | null>(null);
  const [generated, setGenerated] = useState<Draft | null>(null);
  const [removed, setRemoved] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const edited = draft !== null && generated !== null && JSON.stringify(draft) !== JSON.stringify(generated);

  async function generate() {
    if (edited && !window.confirm("Generate new suggestions? Your edits to the current suggestions will be replaced.")) return;
    const user = auth.currentUser;
    if (!user) { setError("Please sign in again."); return; }
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const res = await fetch("/api/ai/listing-assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${await user.getIdToken()}` },
        // Listing facts only — nothing about price, stock, SKU, GST, images or variants.
        body: JSON.stringify({ ...context, features: features.split("\n") }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data?.error || "Couldn't generate suggestions right now. Please try again."); return; }
      const next = toDraft(data as ListingOutput);
      setDraft(next);
      setGenerated(next);
      setRemoved(Array.isArray(data?.removedClaims) ? data.removedClaims : []);
    } catch {
      setError("Couldn't reach the assistant. Please check your connection and try again.");
    } finally {
      setLoading(false);
    }
  }

  const confirmReplaceDescription = (next: string) =>
    !context.description.trim() || context.description.trim() === next.trim() ||
    window.confirm("Replace the description you've already written with this one?");

  const applied = (what: string) =>
    setNotice(`${what} added to the form. Review it there, then press Save — nothing is saved yet.`);

  const apply = (field: keyof Draft) => {
    if (!draft) return;
    if (field === "title" && draft.title.trim()) { onApply({ title: draft.title.trim() }); applied("Title"); }
    if (field === "shortTitle" && draft.shortTitle.trim()) { onApply({ shortTitle: draft.shortTitle.trim() }); applied("Short title"); }
    if (field === "description" && draft.description.trim() && confirmReplaceDescription(draft.description)) {
      onApply({ description: draft.description.trim() }); applied("Description");
    }
    if (field === "shortDescription" && draft.shortDescription.trim()) {
      onApply({ description: [draft.shortDescription.trim(), context.description.trim()].filter(Boolean).join("\n\n") });
      applied("Short description (at the start of the description)");
    }
    if (field === "highlights" && highlightsOf(draft).length) {
      onApply({ description: [context.description.trim(), highlightsBlock(highlightsOf(draft))].filter(Boolean).join("\n\n") });
      applied("Highlights (at the end of the description)");
    }
  };

  const applyAll = () => {
    if (!draft) return;
    const description = composeDescription({ shortDescription: draft.shortDescription, description: draft.description, highlights: highlightsOf(draft) });
    if (description && !confirmReplaceDescription(description)) return;
    onApply({
      ...(draft.title.trim() ? { title: draft.title.trim() } : {}),
      ...(draft.shortTitle.trim() ? { shortTitle: draft.shortTitle.trim() } : {}),
      ...(description ? { description } : {}),
    });
    applied("All suggestions");
  };

  const field = (key: keyof Draft, label: string, hint: string, rows: number, applyLabel: string) =>
    draft && (
      <div className="rounded-lg border bg-white p-3">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <label className="text-sm font-semibold">{label}</label>
          <button
            type="button"
            onClick={() => apply(key)}
            disabled={!draft[key].trim()}
            className="rounded-lg border border-indigo-200 px-3 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-50 disabled:opacity-40"
          >
            {applyLabel}
          </button>
        </div>
        {rows === 1 ? (
          <input value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} className="w-full rounded-lg border p-2 text-sm" />
        ) : (
          <textarea rows={rows} value={draft[key]} onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} className="w-full rounded-lg border p-2 text-sm" />
        )}
        <p className="mt-1 text-xs text-gray-500">{hint}</p>
      </div>
    );

  return (
    <div className="mb-6 rounded-xl border border-indigo-200 bg-indigo-50/60 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 className="text-lg font-bold text-indigo-900">✨ AI Listing Assistant</h3>
          <p className="mt-1 text-sm text-gray-700">
            Suggests a title and description from the details you&apos;ve entered (name, brand, model, category, description) plus any features you list below.
            It won&apos;t add facts you didn&apos;t give — always check before saving.
          </p>
        </div>
        <button type="button" onClick={onClose} className="rounded-lg border bg-white px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50">Close</button>
      </div>

      <label className="mt-4 block text-sm font-semibold">Key features (optional, one per line)</label>
      <textarea
        rows={3}
        value={features}
        onChange={(e) => setFeatures(e.target.value)}
        placeholder={"e.g. 100% cotton\nMachine washable"}
        className="mt-1 w-full rounded-lg border bg-white p-2 text-sm"
      />

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={generate}
          disabled={loading || context.title.trim().length < 3}
          className="rounded-lg bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {loading ? "Generating…" : draft ? "Regenerate" : "Generate suggestions"}
        </button>
        {context.title.trim().length < 3 && <span className="text-sm text-gray-600">Enter the Product Name first.</span>}
      </div>

      {error && <p className="mt-3 rounded-lg bg-red-50 p-3 text-sm text-red-700">{error}</p>}

      {draft && (
        <div className="mt-4 space-y-3">
          {removed.length > 0 && (
            <p className="rounded-lg bg-amber-50 p-3 text-xs text-amber-800">
              Some suggested text was left out because it stated details you didn&apos;t provide ({removed.join(", ")}). Add those details yourself if they&apos;re true.
            </p>
          )}
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            {field("title", "Product title", "Replaces Product Name (the URL is updated too).", 1, "Use as Product Name")}
            {field("shortTitle", "Short title", "Shown on product cards.", 1, "Use as Short Title")}
          </div>
          {field("shortDescription", "Short description", "Added as the first paragraph of the description.", 2, "Add to start of description")}
          {field("description", "Detailed description", "Replaces the description.", 6, "Use as description")}
          {field("highlights", "Highlights (one per line)", "Added to the end of the description as a bullet list.", 5, "Add to end of description")}

          <div className="flex flex-wrap items-center gap-3">
            <button type="button" onClick={applyAll} className="rounded-lg bg-green-600 px-4 py-2 font-semibold text-white hover:bg-green-700">
              Apply all to form
            </button>
            {edited && <span className="text-xs text-gray-600">You&apos;ve edited these suggestions.</span>}
          </div>
          {notice && (
            <p className="rounded-lg bg-green-50 p-3 text-sm text-green-800">
              {notice}
              {isEditing && " Changing the title or description of a live product sends it for review when you save."}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
