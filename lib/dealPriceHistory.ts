// What counts as a new row in the deal price history (BgDealSnapshot). Pure, unit tested; lib/dealPriceHistoryDb.ts writes them.
//
// BuyingGroup pays its price PLUS the commission. The old rows stored the commission alone as the payout, skipped deals with
// no commission and missed a price change when the commission stayed the same; they are marked reliable = false.

export type HistoryGroup = 'bg' | 'bfmr' | 'bigsky';
export type DealPrice = { group: HistoryGroup; dealId: string; title: string; retailPrice: number; payoutPrice: number; commission: number | null };
export type LastPrice = { dealId: string; retailPrice: number; payoutPrice: number; commission: number | null; reliable: boolean };

const cents = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? ''));
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
};

export type BgPriceIn = { key?: unknown; deal_id?: unknown; title?: unknown; price?: unknown; commission?: unknown };
/** A BuyingGroup deal's payout: price + commission. Null when it gives no usable price or id. */
export function bgDealPrice(d: BgPriceIn): DealPrice | null {
  const dealId = String(d.deal_id ?? d.key ?? '');
  const price = cents(d.price);
  if (!dealId || price == null || price <= 0) return null;
  const commission = cents(d.commission) ?? 0;
  return { group: 'bg', dealId, title: String(d.title ?? ''), retailPrice: price, payoutPrice: Math.round((price + commission) * 100) / 100, commission };
}

export type BfmrPriceIn = { slug?: unknown; title?: unknown; retail_price?: unknown; payout_price?: unknown };
export function bfmrDealPrice(d: BfmrPriceIn): DealPrice | null {
  const payout = cents(d.payout_price);
  if (typeof d.slug !== 'string' || !d.slug || payout == null || payout <= 0) return null;
  return { group: 'bfmr', dealId: d.slug, title: String(d.title ?? ''), retailPrice: cents(d.retail_price) ?? 0, payoutPrice: payout, commission: null };
}

export type BigSkyPriceIn = { dealId: string; itemName: string; dealPrice: number };
export function bigskyDealPrice(d: BigSkyPriceIn): DealPrice | null {
  const payout = cents(d.dealPrice);
  if (!d.dealId || payout == null || payout <= 0) return null;
  return { group: 'bigsky', dealId: d.dealId, title: d.itemName, retailPrice: 0, payoutPrice: payout, commission: null };
}

/** The deals whose price, commission or payout differs from their last reliable row (or that have none). One row per deal. */
export function changedPrices(now: readonly DealPrice[], last: ReadonlyMap<string, LastPrice>): DealPrice[] {
  const out = new Map<string, DealPrice>();
  for (const d of now) {
    const p = last.get(d.dealId);
    if (p?.reliable && p.retailPrice === d.retailPrice && p.payoutPrice === d.payoutPrice && (p.commission ?? null) === d.commission) continue;
    out.set(d.dealId, d);
  }
  return [...out.values()];
}
