// What each buying group pays for an Amazon item, by ASIN. The matching is pure (unit tested);
// lib/asinPricesCache.ts fetches the deal lists and keeps them.
import { amazonAsins, restDealItems } from './bfmrDealItems.ts';

export type AsinPrice = { group: 'BFMR' | 'BG'; title: string; payout: number; retail: number | null };
export type AsinIndex = Map<string, AsinPrice[]>;

export const isAsin = (s: unknown): s is string => typeof s === 'string' && /^[A-Z0-9]{10}$/.test(s);

const AMAZON_LINK = /^https?:\/\/(?:[\w-]+\.)*amazon\.com\/(?:[^?#]*\/)?(?:dp|gp\/product)\/([A-Z0-9]{10})(?:[/?#]|$)/i;

/** The ASIN in an amazon.com product link, upper-case, or null. */
export function asinFromUrl(url: unknown): string | null {
  const m = typeof url === 'string' ? AMAZON_LINK.exec(url.trim()) : null;
  return m ? m[1].toUpperCase() : null;
}

const money = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};

export type BfmrDealIn = { title?: string; payout_price?: unknown; retail_price?: unknown; items?: unknown };
export type BgDealIn = { title?: string; price?: unknown; commission?: unknown; deal_item?: unknown };

/** ASINs of a BFMR deal: the Amazon retailer links of its items. */
export function bfmrDealAsins(d: BfmrDealIn): string[] {
  return restDealItems(d.items).flatMap(it => amazonAsins(JSON.stringify(it)));
}

/** ASINs of a BG deal: Amazon links in deal_item[].item_stores[]. */
export function bgDealAsins(d: BgDealIn): string[] {
  const items = Array.isArray(d.deal_item) ? d.deal_item : [];
  return items.flatMap(i => {
    const stores = (i as { item_stores?: unknown } | null)?.item_stores;
    return Array.isArray(stores) ? stores.map(s => asinFromUrl((s as { link?: unknown } | null)?.link)) : [];
  }).filter((a): a is string => a != null);
}

/** One row per deal per ASIN; deals with no payout are dropped. */
export function indexAsinPrices(bfmr: BfmrDealIn[], bg: BgDealIn[]): AsinIndex {
  const out: AsinIndex = new Map();
  const add = (asins: string[], row: AsinPrice | null) => {
    if (!row) return;
    for (const a of new Set(asins)) out.set(a, [...(out.get(a) ?? []), row]);
  };
  for (const d of bfmr) {
    const payout = money(d.payout_price);
    add(bfmrDealAsins(d), payout == null ? null : { group: 'BFMR', title: d.title ?? '', payout, retail: money(d.retail_price) });
  }
  for (const d of bg) {
    const price = money(d.price);
    // BG pays its price plus the commission; the commission alone is only the bonus (often 0).
    const payout = price == null ? null : price + (money(d.commission) ?? 0);
    add(bgDealAsins(d), payout == null ? null : { group: 'BG', title: d.title ?? '', payout, retail: price });
  }
  return out;
}
