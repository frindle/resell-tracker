// A commitment's stored raw has no store links; BG's deal list does (deal_item[].item_stores[]). The sync merges
// them into raw under `deal_item` so lib/bgWalmartLink.ts finds the exact product page. Pure, unit tested.

type Stores = { item_stores: unknown[] };

function storesOf(dealItem: unknown): Stores[] {
  if (!Array.isArray(dealItem)) return [];
  return dealItem.flatMap(i => {
    const s = (i as { item_stores?: unknown } | null)?.item_stores;
    return Array.isArray(s) && s.length ? [{ item_stores: s }] : [];
  });
}

/** Stored raw JSON of a commitment -> its saved deal stores (empty when none). */
export function storedDealItem(raw: string | null | undefined): Stores[] {
  if (!raw) return [];
  try { return storesOf((JSON.parse(raw) as { deal_item?: unknown }).deal_item); } catch { return []; }
}

/** The record to store: BG's commitment plus the deal's store links. A deal missing from BG's list (expired)
 *  keeps the links already stored; they are never wiped. */
export function withDealStores<T extends object>(c: T, deal: { deal_item?: unknown } | undefined, prevRaw: string | null | undefined): T & { deal_item?: Stores[] } {
  const items = storesOf(deal?.deal_item);
  const keep = items.length ? items : storedDealItem(prevRaw);
  return keep.length ? { ...c, deal_item: keep } : c;
}
