// ==========================================
// YOMICO Marketplace
// lib/products/bulkTemplate.ts
// ==========================================
//
// The bulk-upload Excel template and the sheet reader, built on the `xlsx`
// package the seller and admin reports already use. Kept apart from
// lib/products/bulkUpload.ts so the rules module stays dependency-free; the
// seller page loads this one lazily.
//
// The "Products" and "Variants" sheets hold ONLY their header rows: the worked
// examples live on the Instructions sheet, so an example can never be imported
// by accident.

import * as XLSX from "xlsx";
import {
  BULK_COLUMNS,
  CATEGORIES_SHEET,
  INSTRUCTIONS_SHEET,
  MAX_BULK_ROWS,
  MAX_IMAGES_PER_PRODUCT,
  SPECIFICATIONS_SHEET,
  TEMPLATE_SHEET,
  categoryFieldsFor,
  categoryPaths,
  resolveCategoryCode,
} from "@/lib/products/bulkUpload";
import { specificationGuideFor } from "@/lib/products/bulkSpecifications";
import { MAX_VARIANTS_PER_PRODUCT, VARIANTS_SHEET, VARIANT_COLUMNS, optionLabel, variantFieldsFor, variantValueGuide } from "@/lib/products/bulkVariants";
import { MIN_SELLING_PRICE } from "@/lib/products/sellerProductValidation";

export const TEMPLATE_FILE_NAME = "yomico-bulk-products-template.xlsx";

const fieldsOf = (code: string) => categoryFieldsFor(resolveCategoryCode(code) || []);

/** One line of the Variants sheet, from values by heading. */
const variantLine = (values: Record<string, string | number>) =>
  VARIANT_COLUMNS.map((c) => values[c.header.replace(" *", "")] ?? "");

/** The template workbook: Products, Variants, Instructions and the two guides. */
export function buildTemplateWorkbook(): XLSX.WorkBook {
  const wb = XLSX.utils.book_new();

  const products = XLSX.utils.aoa_to_sheet([BULK_COLUMNS.map((c) => c.header)]);
  products["!cols"] = BULK_COLUMNS.map((c) => ({ wch: Math.max(14, c.header.length + 4) }));
  XLSX.utils.book_append_sheet(wb, products, TEMPLATE_SHEET);

  const variants = XLSX.utils.aoa_to_sheet([VARIANT_COLUMNS.map((c) => c.header)]);
  variants["!cols"] = VARIANT_COLUMNS.map((c) => ({ wch: Math.max(12, c.header.length + 2) }));
  XLSX.utils.book_append_sheet(wb, variants, VARIANTS_SHEET);

  const instructions = XLSX.utils.aoa_to_sheet([
    ["How to use this template"],
    [`1. Fill in one product per row on the "${TEMPLATE_SHEET}" sheet. Keep the header row as it is.`],
    [`2. Columns marked * are required. Up to ${MAX_BULK_ROWS} products per file.`],
    [`3. Selling Price must be at least ₹${MIN_SELLING_PRICE} and not more than the MRP. Prices include GST.`],
    [`4. Category path: find your category on the "${CATEGORIES_SHEET}" sheet (use the filter arrows), copy its whole Category path and paste it in the Category path column on the ${TEMPLATE_SHEET} sheet. Choose a path marked "Yes" under Most specific when one fits. Don't type only the last name or make up a new category. Upper or lower case and extra spaces don't matter. In a CSV file, always use > between the levels, not an arrow (→): arrows may not be read correctly.`],
    [`5. Image Files: type the file names of each product's photos (1 to ${MAX_IMAGES_PER_PRODUCT}, separated by commas), then select those photo files on the upload page together with this sheet.`],
    ["6. SKU is optional. Keep the SKU column, but you may leave its cells blank: YOMICO then creates the SKU (for example FAS-LUM-P000123) when the product is added. If you enter your own SKUs, use each one only once."],
    ["7. A row that matches a product you already have is skipped; that product is not updated. A row with a SKU is matched by its SKU. A row without one is matched by Product Name, Brand, Model and Category path; its price, stock, description and photos are not compared."],
    ["8. If an upload is interrupted, you can import the same unchanged rows again: while a product added from a row is still in your products, that row does not add it again, even if you have edited the product."],
    ["9. Matching has limits. If a row was skipped because it matched a product added another way (for example with Add Product, or from a different row), and that product's SKU (for a row with a SKU) or any of the four details (for a row without one) changes later, uploading the same row again can add a second product. Changing the brand or category with Edit can also change the SKU."],
    ["10. Changing a row's SKU, or any of the four details in a row without a SKU, can also add a second product. So can entering a new SKU for a product you added without one. Before you upload a file again, remove rows for products you already have. To change a product, use Edit."],
    ["11. If different products share the same name, brand, model and category, give each one its own SKU."],
    ["12. Files made from an older template, with a Category Code column, still work. Use either Category path or Category Code in a file, not both."],
    ["13. New products are sent to YOMICO for review and appear in your store once approved. You can change specifications and variants later with Edit."],
    [`14. Specifications (optional): write each one as Name: Value and put ; between them, for example Material: Cotton; Pattern: Printed; Fit: Regular; Sleeve Type: Full Sleeve. Fill in only the ones you know, and use each name once. If your category is on the "${SPECIFICATIONS_SHEET}" sheet, use its names and choices. Otherwise you can use your own names.`],
    [`15. Variants (optional) are the sizes, colours or other options of one product. Enter them on the "${VARIANTS_SHEET}" sheet, one per row. List only the ones you have, up to ${MAX_VARIANTS_PER_PRODUCT} per product. For a product without variants, leave Product Ref blank and add nothing to the ${VARIANTS_SHEET} sheet.`],
    [`16. Product Ref links the two sheets. Give each product with variants its own Product Ref on the ${TEMPLATE_SHEET} sheet (for example P1), then type the same one on every row of that product on the ${VARIANTS_SHEET} sheet. Don't merge cells. If a Product Ref on the ${VARIANTS_SHEET} sheet is missing or matches no product, the whole file is refused. Product Ref is not your SKU and is not saved.`],
    [`17. Variant options depend on the category: see Variant options on the "${CATEGORIES_SHEET}" sheet, and the values below. On every row, fill in all the options shown for your category, and leave the other option columns blank. For example, each phone variant needs RAM, Storage and Colour. You don't need a row for every possible combination, only for the ones you have. Where it says "Colour, Size" or "Shade, Size", use only one colour or shade per product, and leave Price blank. Add each other colour or shade as its own product, with its own Product Ref and SKU.`],
    ["18. Variant Stock is required on every row (0 is allowed). On the Products sheet, leave Stock blank for a product with variants: YOMICO adds up the variants. If you fill it in, it must equal that total."],
    [`19. Variant Price: leave it blank to use the product's Selling Price. Where a variant can have its own price, it must be at least ₹${MIN_SELLING_PRICE} and not more than the product's MRP.`],
    ["20. Excel may change a size such as 6-7 into a date. Before typing sizes like that, format the column as Text. A date in an option column or Product Ref is refused."],
    [`21. Variants need an Excel file (.xlsx or .xls). A .csv file holds only the ${TEMPLATE_SHEET} sheet, so its Product Ref cells must be blank. Specifications work in both. Older templates without these columns still work.`],
    [],
    [`Example: the "${VARIANTS_SHEET}" sheet rows for one T-shirt whose Product Ref is P1 (Stock is blank on the ${TEMPLATE_SHEET} sheet and becomes 43)`],
    VARIANT_COLUMNS.map((c) => c.header),
    ...([["S", 10], ["M", 15], ["L", 8], ["XL", 5], ["XXL", 3], ["3XL", 2]] as const).map(([Size, Stock]) =>
      variantLine({ "Product Ref": "P1", Colour: "Black", Size, Stock })
    ),
    [`Example: the "${VARIANTS_SHEET}" sheet rows for one phone whose Product Ref is P2 (the second one has its own price)`],
    VARIANT_COLUMNS.map((c) => c.header),
    variantLine({ "Product Ref": "P2", Colour: "Blue", RAM: "8 GB", Storage: "128 GB", Stock: 4 }),
    variantLine({ "Product Ref": "P2", Colour: "Blue", RAM: "8 GB", Storage: "256 GB", Stock: 2, Price: 21999 }),
    [],
    [`"${VARIANTS_SHEET}" column`, "Required", "What to enter"],
    ...VARIANT_COLUMNS.map((c) => [c.header.replace(" *", ""), c.required ? "Yes" : "No", c.help]),
    [],
    ["Variant values for", "Option", "Values", "Other values"],
    ...variantValueGuide().map((g) => [g.group, g.option, g.values, g.ownValues ? "You can also type your own" : "Only these values"]),
    [],
    ["Column", "Required", "What to enter", "Example"],
    ...BULK_COLUMNS.map((c) => [c.header.replace(" *", ""), c.required ? "Yes" : "No", c.help, c.example]),
  ]);
  instructions["!cols"] = [{ wch: 22 }, { wch: 10 }, { wch: 90 }, { wch: 40 }];
  XLSX.utils.book_append_sheet(wb, instructions, INSTRUCTIONS_SHEET);

  const categories = XLSX.utils.aoa_to_sheet([
    ["Category path", "Main category", "Sub-category", "Most specific", "Variant options"],
    ...categoryPaths().map((c) => {
      const [main, sub = ""] = c.path.split(" > ");
      const options = variantFieldsFor(fieldsOf(c.code)).map((f) => optionLabel(f.name));
      return [c.path, main, sub, c.mostSpecific ? "Yes" : "No", options.join(", ") || "None"];
    }),
  ]);
  categories["!cols"] = [{ wch: 74 }, { wch: 18 }, { wch: 24 }, { wch: 14 }, { wch: 26 }];
  categories["!autofilter"] = { ref: `A1:E${categoryPaths().length + 1}` };
  XLSX.utils.book_append_sheet(wb, categories, CATEGORIES_SHEET);

  // Only categories with fixed names; any other takes the seller's own.
  const guide = categoryPaths().flatMap((c) =>
    specificationGuideFor(fieldsOf(c.code)).map((g) => [c.path, g.name, g.choices || "Any text"])
  );
  const specifications = XLSX.utils.aoa_to_sheet([["Category path", "Specification", "Choices"], ...guide]);
  specifications["!cols"] = [{ wch: 74 }, { wch: 24 }, { wch: 100 }];
  specifications["!autofilter"] = { ref: `A1:C${guide.length + 1}` };
  XLSX.utils.book_append_sheet(wb, specifications, SPECIFICATIONS_SHEET);

  return wb;
}

/** Downloads the template in the browser. */
export function downloadTemplate(): void {
  XLSX.writeFile(buildTemplateWorkbook(), TEMPLATE_FILE_NAME);
}

/**
 * The cell matrix of the products sheet of an uploaded workbook (.xlsx, .xls
 * or .csv): the "Products" sheet when present, else the first sheet.
 */
export function readProductsMatrix(data: ArrayBuffer): unknown[][] {
  const wb = XLSX.read(data, { type: "array" });
  const name = wb.SheetNames.find((n) => n.trim().toLowerCase() === TEMPLATE_SHEET.toLowerCase()) || wb.SheetNames[0];
  return sheetMatrix(name ? wb.Sheets[name] : undefined);
}

/**
 * The cell matrix of an uploaded workbook's "Variants" sheet, or [] without
 * one (every .csv). Cells Excel turned into dates are read as Dates, and
 * formula errors as their text ("#REF!"), so bulkVariants refuses them: a
 * size "6-7" must not become a number, nor a broken price a blank one.
 */
export function readVariantsMatrix(data: ArrayBuffer): unknown[][] {
  const wb = XLSX.read(data, { type: "array", cellDates: true });
  const name = wb.SheetNames.find((n) => n.trim().toLowerCase() === VARIANTS_SHEET.toLowerCase());
  const sheet = name ? wb.Sheets[name] : undefined;
  for (const address of Object.keys(sheet || {})) {
    const cell = address.startsWith("!") ? undefined : (sheet![address] as XLSX.CellObject);
    if (cell?.t === "e") sheet![address] = { t: "s", v: cell.w || "#ERROR!" };
  }
  return sheetMatrix(sheet);
}

function sheetMatrix(sheet: XLSX.WorkSheet | undefined): unknown[][] {
  if (!sheet) return [];
  // Blank rows are kept (and skipped by rowsFromSheet) so each row's index is
  // the spreadsheet row number the seller sees in error messages. The range
  // is read from A1 for the same reason.
  const ref = sheet["!ref"] ? XLSX.utils.decode_range(sheet["!ref"]) : null;
  const range = ref ? { s: { r: 0, c: 0 }, e: ref.e } : undefined;
  return XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: "", blankrows: true, range });
}
