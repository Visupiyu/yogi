// lib/products/product.ts
import type { ListingType, SetComponent } from "./setContents";

export interface ProductVariant {
  id: string;

  attributes: Record<string, string>;

  stock: number;

  price: number;
}
export interface Product {

  // Identity
  id: string;
  sku: string;
  slug: string;

  // Category
  categoryId: string;
  subCategoryId?: string;
  leafCategoryId: string;

  // Basic Information
  title: string;
  shortTitle?: string;
  description: string;
  brand: string;
  model?: string;

  // Pricing
  mrp: number;
  sellingPrice: number;
  costPrice?: number;
  discount?: number;
  currency: string;

  // Tax / GST classification (per product — never assumed). hsn is the HSN/SAC
  // code; gstRate is the applicable slab (%). Set at listing and snapshotted
  // onto orders at confirmation so later edits never change historical
  // invoices.
  hsn?: string;
  gstRate?: number;

  // Inventory
stock: number;
minStock: number;
maxStock: number;

  // Images
  thumbnail: string;
  images: string[];
  video?: string;

  // Listing type (lib/products/setContents.ts). Absent on every product
  // created before Set products, and on new single products: absent means
  // "single". Fixed at creation. A set sells as ONE product under one price;
  // its stock (and each whole-set variant's) counts complete sets.
  listingType?: ListingType;
  // A set's components (only when listingType is "set"). Re-reviewed when
  // changed on an approved product.
  setContents?: SetComponent[];

  // Specifications
  specifications: Record<string, string>;

  // Variants
variants: ProductVariant[];

  // Shipping
  weight?: number;
  length?: number;
  width?: number;
  height?: number;

  // Warranty
  warranty?: string;
  returnDays?: number;

  // Seller
  vendorId: string;
  vendorName?: string;

  // SEO
  metaTitle?: string;
  metaDescription?: string;
  keywords?: string[];

  // Status
  active: boolean;
  featured: boolean;
  approved: boolean;

  // Moderation — server/admin-written only (see lib/products/visibility.ts).
  // Absent on products created before the approval gate.
  approvalStatus?: "pending" | "approved" | "rejected";
  rejectionReason?: string | null;

  // Ratings
  rating?: number;
  reviewCount?: number;

  // Analytics
  views?: number;
  sales?: number;
  wishlistCount?: number;

  // Timestamps
  createdAt: Date;
  updatedAt: Date;

}