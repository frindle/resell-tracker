// The Walmart page to open for a commitment, from the most specific thing BG's stored record carries:
//  1. a walmart.com product link anywhere in the record (e.g. a deal item's store link),
//  2. a UPC / GTIN, as a Walmart search,
//  3. a model number, as a Walmart search,
//  4. the deal title, as a Walmart search.
// BG's own item_id is not a Walmart item id, so it is never used. Pure, unit tested.

const SEARCH = 'https://www.walmart.com/search?q=';

function walk(v: unknown, visit: (key: string, val: string) => void, key = '', depth = 0): void {
  if (depth > 6 || v == null) return;
  if (typeof v === 'string' || typeof v === 'number') { visit(key, String(v)); return; }
  if (Array.isArray(v)) { for (const x of v) walk(x, visit, key, depth + 1); return; }
  if (typeof v === 'object') for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, visit, k, depth + 1);
}

export function walmartLink(raw: string | null | undefined, dealTitle: string): { url: string; source: 'product' | 'upc' | 'model' | 'title' } {
  let rec: unknown = null;
  if (raw) { try { rec = JSON.parse(raw); } catch { rec = null; } }
  let product: string | null = null;
  let upc: string | null = null;
  let model: string | null = null;
  walk(rec, (key, val) => {
    const k = key.toLowerCase();
    const m = val.match(/^https?:\/\/(?:www\.)?walmart\.com\/ip\/[^\s]+$/i);
    if (m && !product) product = val;
    if (!upc && (k === 'upc' || k === 'gtin' || k === 'ean') && /^\d{12,14}$/.test(val.trim())) upc = val.trim();
    if (!model && (k === 'item_model' || k === 'model') && val.trim().length >= 3) model = val.trim();
  });
  if (product) return { url: product, source: 'product' };
  if (upc) return { url: SEARCH + encodeURIComponent(upc), source: 'upc' };
  if (model) return { url: SEARCH + encodeURIComponent(model), source: 'model' };
  return { url: SEARCH + encodeURIComponent(dealTitle.trim()), source: 'title' };
}
