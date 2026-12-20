// The BFMR and BG deal lists, indexed by ASIN, kept per user for 15 minutes so a page view never reaches
// BFMR or BG. A failed refresh keeps serving the last good index; one group failing does not hide the other.
import * as rest from '@/lib/bfmr';
import { getBfmrRestCreds } from '@/lib/bfmrDeals';
import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { getDeals as getBgDeals, type BGDeal } from '@/lib/buyinggroup';
import { indexAsinPrices, type AsinIndex, type BfmrDealIn, type BgDealIn } from '@/lib/asinPrices';

export const ASIN_PRICES_TTL_MS = 15 * 60 * 1000;
const BFMR_PAGE = 50; // REST max page_size
const BG_PAGE = 100;
const MAX_PAGES = 20;
const DETAIL_PARALLEL = 4;

// A deal's items (its Amazon links) rarely change, so each deal is fetched once; payouts still come from the fresh list.
// shortcut: never evicted (one small entry per BFMR deal ever seen), clear it if the process ever runs for months.
const itemsBySlug = new Map<string, rest.Deal['items']>();

type Entry = { at: number; index: AsinIndex; flight?: Promise<AsinIndex> };
const cache = new Map<number, Entry>();

async function bfmrDeals(uid: number): Promise<BfmrDealIn[]> {
  const creds = await getBfmrRestCreds(uid);
  if (!creds) return [];
  const all: rest.Deal[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const batch = await rest.getDeals(creds, { page_size: BFMR_PAGE, page_no: page });
    all.push(...batch);
    if (batch.length < BFMR_PAGE) break;
  }
  // The list may not carry retailer links; fetch a deal itself the first time it is seen, a few at a time.
  const out: BfmrDealIn[] = [];
  for (let i = 0; i < all.length; i += DETAIL_PARALLEL) {
    out.push(...await Promise.all(all.slice(i, i + DETAIL_PARALLEL).map(async d => {
      if (d.items) return d;
      if (!itemsBySlug.has(d.slug)) {
        const full = await rest.getDeal(creds, d.slug).catch(() => null);
        if (full?.items) itemsBySlug.set(d.slug, full.items);
      }
      return { ...d, items: itemsBySlug.get(d.slug) };
    })));
  }
  return out;
}

async function bgDeals(uid: number): Promise<BgDealIn[]> {
  if (!await isBgConfigured(uid)) return [];
  const token = await getBgAccessToken(uid);
  const all: BGDeal[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { results, count } = await getBgDeals(token, { page, pageSize: BG_PAGE, dataType: 'active' });
    all.push(...results);
    if (results.length < BG_PAGE || all.length >= count) break;
  }
  return all;
}

async function refresh(uid: number): Promise<AsinIndex> {
  const [b, g] = await Promise.allSettled([bfmrDeals(uid), bgDeals(uid)]);
  // Both failed: throw, so the last good index stays and a retry comes soon, rather than caching an empty list.
  if (b.status === 'rejected' && g.status === 'rejected') throw b.reason;
  return indexAsinPrices(b.status === 'fulfilled' ? b.value : [], g.status === 'fulfilled' ? g.value : []);
}

export async function asinPricesFor(uid: number, asin: string) {
  let e = cache.get(uid);
  if (!e || (Date.now() - e.at >= ASIN_PRICES_TTL_MS && !e.flight)) {
    const prev = e?.index;
    const flight = refresh(uid);
    e = { at: e?.at ?? 0, index: prev ?? new Map(), flight };
    cache.set(uid, e);
    const entry = e;
    flight.then(index => { entry.index = index; entry.at = Date.now(); }, () => { entry.at = Date.now() - ASIN_PRICES_TTL_MS + 60_000; /* retry in a minute */ })
      .finally(() => { entry.flight = undefined; });
  }
  // First load waits for the fetch; later refreshes serve the previous index meanwhile.
  if (e.flight && e.at === 0) await e.flight.catch(() => {});
  return cache.get(uid)!.index.get(asin) ?? [];
}
