// What the /go middle page shows: the PortalRate rows for a merchant (and
// category), best first. Pure (no imports), unit tested.

export type PortalRateRow = {
  id: number;
  merchant: string;
  category: string | null;
  portal: string;
  rate: string;
  clickUrl?: string | null;
  /** When the rate was last read or changed. Not updatedAt, which a link edit also bumps. */
  ratesAt?: Date | string | null;
  /** Added by hand: neither sets a merchant's latest refresh nor gets dropped as not in it. */
  manual?: boolean;
};

export type PortalOption = {
  merchant: string;       // this row's own spelling, which the click-url PUT matches exactly
  portal: string;
  rate: string;
  category: string;
  excluded: boolean;
  isPoints: boolean;
  value: string | null;   // "$4.50" or "1,200 pts" when the deal value is known
  clickUrl: string | null;
  /** When this row's rate was last read (ms); null when unknown. The age shown comes from this row. */
  ratesAt: number | null;
};

/** Rows of one refresh post share a timestamp; this slack still groups rows written moments apart. */
export const REFRESH_SLACK_MS = 3_600_000;

export const POINTS_PORTALS = new Set(['rakuten']);

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** Newest ratesAt (ms) among a merchant's rows (names compared without case or punctuation); null when none has one. */
export function latestRatesAt(rates: readonly PortalRateRow[], merchant: string): number | null {
  const m = norm(merchant);
  if (!m) return null;
  const times = rates
    .filter(r => norm(r.merchant) === m && r.ratesAt != null)
    .map(r => (r.ratesAt instanceof Date ? r.ratesAt.getTime() : Date.parse(String(r.ratesAt))))
    .filter(Number.isFinite);
  return times.length ? Math.max(...times) : null;
}

const atMs = (v: Date | string | null | undefined): number | null => {
  if (v == null) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? t : null;
};

/** A one-time amount ("$8", "8500 mi."), not a rate per dollar spent. */
export const isFlatRate = (rate: string) => /^\s*(up to\s+)?\$/i.test(rate) || /(mi|pt)s?\.(?!\/\$)/i.test(rate);

/** Best first: set rates per dollar, then "up to" ones, then one-time amounts, then the rest. A point or mile counts as 1%. */
export function compareRates(a: string, b: string): number {
  const rank = (s: string) => {
    const n = Number(/\d[\d,]*(?:\.\d+)?|\.\d+/.exec(s)?.[0].replace(/,/g, '') ?? 0);
    return { n, tier: !n ? 0 : isFlatRate(s) ? 1 : /^\s*up to/i.test(s) ? 2 : 3 };
  };
  const x = rank(a), y = rank(b);
  return y.tier - x.tier || y.n - x.n;
}

/** Dollar (or point) value of a rate on a deal; null when it is not a set rate per dollar or the deal value is unknown. */
export function rateValue(portal: string, rate: string, dealValue: number | null): string | null {
  const n = parseFloat(rate);
  if (isNaN(n) || isFlatRate(rate) || dealValue === null || !Number.isFinite(dealValue)) return null;
  // "10 mi./$" pays miles, not 10% cash; "10% (5 pt./$)" is cash first.
  if (POINTS_PORTALS.has(portal.toLowerCase()) || /^[^%]*\/\$/.test(rate)) return `${Math.round(dealValue * n).toLocaleString('en-US')} pts`;
  return `$${(dealValue * n / 100).toFixed(2)}`;
}

/** The merchant name used in PortalRate rows for a retailer host, or null. The host's second-level label must equal the name after dropping case and punctuation. */
export function merchantForHost(host: string | null, merchants: readonly string[]): string | null {
  if (!host) return null;
  const parts = host.toLowerCase().replace(/^www\./, '').split('.');
  if (parts.length < 2) return null;
  // second-level label, allowing co.uk style suffixes
  const label = parts.length > 2 && parts[parts.length - 2].length <= 3 && parts[parts.length - 1].length === 2
    ? parts[parts.length - 3] : parts[parts.length - 2];
  const l = norm(label);
  if (!l) return null;
  // Exact label only: "bestbuy-deals.example" is not Best Buy.
  return merchants.find(m => norm(m) === l) ?? null;
}

export function portalOptions(rates: readonly PortalRateRow[], opts: {
  merchant: string;
  category?: string | null;
  ignored?: readonly string[];
  dealValue?: number | null;
}): PortalOption[] {
  const m = norm(opts.merchant);
  const cat = norm(opts.category ?? '');
  const ignored = new Set((opts.ignored ?? []).map(p => p.toLowerCase()));
  const dealValue = opts.dealValue ?? null;
  if (!m) return [];

  const forMerchant = rates.filter(r => norm(r.merchant) === m && !ignored.has(r.portal.toLowerCase()));
  // A portal's store page is the same for every category of a merchant.
  const linkOf = (portal: string) => forMerchant.find(r => r.portal.toLowerCase() === portal.toLowerCase() && r.clickUrl)?.clickUrl ?? null;

  // The bulk refresh only upserts, so a row the portal stopped listing keeps its old ratesAt.
  // A row older than the merchant's latest refresh was not in it: stale, never the pick.
  const latest = latestRatesAt(rates.filter(r => !r.manual), opts.merchant); // ignored portals are refreshed too; a manual add is not a refresh
  const seenInLatest = (r: PortalRateRow) => {
    const t = atMs(r.ratesAt);
    return r.manual || latest === null || (t !== null && t >= latest - REFRESH_SLACK_MS);
  };

  // Per portal: a row for this category beats the all-categories row.
  const byPortal = new Map<string, PortalRateRow>();
  for (const r of forMerchant) {
    if (!seenInLatest(r)) continue;
    const rc = norm(r.category ?? '');
    if (rc && rc !== cat) continue;
    const key = r.portal.toLowerCase();
    const cur = byPortal.get(key);
    if (!cur || (rc && !norm(cur.category ?? ''))) byPortal.set(key, r);
  }

  const out: PortalOption[] = [...byPortal.values()].map(r => ({
    merchant: r.merchant,
    portal: r.portal,
    rate: r.rate,
    category: r.category ?? '',
    excluded: r.rate.trim().toLowerCase() === 'excluded',
    isPoints: POINTS_PORTALS.has(r.portal.toLowerCase()),
    value: rateValue(r.portal, r.rate, dealValue),
    clickUrl: linkOf(r.portal),
    ratesAt: atMs(r.ratesAt),
  }));

  const tier = (o: PortalOption) => (o.excluded ? 2 : o.isPoints ? 1 : 0);
  return out.sort((a, b) => tier(a) - tier(b) || compareRates(a.rate, b.rate) || a.portal.localeCompare(b.portal));
}

/** The rate a deal link shows: the first row of its /go page, an excluded one only when there is nothing else. */
export function bestPortal(rates: readonly PortalRateRow[], merchant: string, ignored: readonly string[] = []): PortalOption | null {
  return portalOptions(rates, { merchant, ignored })[0] ?? null;
}

/** A portal store link: http(s) only. Empty text clears it. Null when invalid. */
export function parseClickUrl(raw: unknown): string | '' | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (s === '') return '';
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null;
  } catch { return null; }
}

/** Query string for the /go page; the extension sends only `url` and `src`. */
export function goHref(o: { url: string; src?: string; merchant?: string; category?: string; value?: number | string | null }): string {
  const q = new URLSearchParams({ url: o.url });
  if (o.src) q.set('src', o.src);
  if (o.merchant) q.set('merchant', o.merchant);
  if (o.category) q.set('category', o.category);
  if (o.value != null && o.value !== '' && Number.isFinite(Number(o.value))) q.set('value', String(Number(o.value)));
  return `/go?${q.toString()}`;
}

/** Body for the click-url PUT: the option's own merchant spelling, since the server matches it exactly. */
export function clickUrlBody(o: Pick<PortalOption, 'merchant' | 'portal'>, clickUrl: string): { merchant: string; portal: string; clickUrl: string } {
  return { merchant: o.merchant, portal: o.portal, clickUrl };
}

const SRC_LABELS: Record<string, string> = { bfmr: 'BFMR', bg: 'BuyingGroup', bigsky: 'BigSky', cok: 'Cash Out Kings' };

/** "<label> deal." text for a /go src, or null when there is none to show. `ext` is a direct merchant visit from the extension banner, not a deal. */
export function srcDealLabel(src: string): string | null {
  const s = src.toLowerCase();
  if (!s || s === 'ext') return null;
  return `${Object.hasOwn(SRC_LABELS, s) ? SRC_LABELS[s] : src} deal.`;
}
