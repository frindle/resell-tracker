// Card Center rate history: the pure half. A rate item is in effect over
// [startDate, endDate); endDate is missing while it is still in effect.
// No I/O, so it is unit-tested with invented values.

export interface CcRateItem {
  id: number;
  value: number;
  rate: number;
  /** UTC ISO 8601 instant. */
  startDate: string;
  /** UTC ISO 8601 instant, exclusive; omitted while the rate is still in effect. */
  endDate?: string | null;
  brand?: { id?: number; name?: string } | null;
}

/** Same normalisation lib/ccWaitlist.ts uses to match a card to a buy order. */
const normBrand = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * The rate in effect for a brand and face value at an instant, or null.
 *
 * Matches like pickCurrentRate (lib/ccWaitlist.ts): bidirectional substring on
 * the brand name (an item with no brand is taken as already filtered to the
 * brand by the request), face value within a cent, and among overlapping rows
 * the highest rate wins with ties to the lowest id. Capacity is not part of
 * history, so it is not checked.
 */
export function rateOn(
  history: readonly CcRateItem[],
  brand: string,
  value: number,
  instant: Date | string,
): number | null {
  const t = instant instanceof Date ? instant.getTime() : Date.parse(instant);
  if (!Number.isFinite(t)) return null;
  const b = normBrand(brand);
  if (b === '') return null;
  let best: CcRateItem | null = null;
  for (const r of history) {
    const name = r.brand?.name;
    if (name != null) {
      const bn = normBrand(name);
      if (bn === '' || !(bn.includes(b) || b.includes(bn))) continue;
    }
    if (Math.abs(r.value - value) > 0.01 + 1e-9) continue;
    const s = Date.parse(r.startDate);
    if (!Number.isFinite(s) || s > t) continue;
    if (r.endDate != null && r.endDate !== '') {
      const e = Date.parse(r.endDate);
      if (!Number.isFinite(e) || t >= e) continue;
    }
    if (!best || r.rate > best.rate || (r.rate === best.rate && r.id < best.id)) best = r;
  }
  return best ? best.rate : null;
}

/** Path for GET /Api/Rates. Instants are UTC ISO 8601 and are sent as given. */
export function ratesQuery(q: { brand: number | string; start?: string; end?: string; date?: string; page?: number }): string {
  const parts = [`brand=${encodeURIComponent(String(q.brand))}`];
  if (q.date) parts.push(`date=${q.date}`);
  if (q.start) parts.push(`activeDuring.start=${q.start}`);
  if (q.end) parts.push(`activeDuring.end=${q.end}`);
  parts.push('pageSize=0');
  if (q.page && q.page > 1) parts.push(`page=${q.page}`);
  return `/Api/Rates?${parts.join('&')}`;
}
