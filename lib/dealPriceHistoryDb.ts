// Writes the deal price history: whenever a deal list is loaded anyway, and on a schedule (startDealPriceRecorder).
import { prisma, getSetting } from '@/lib/db';
import { withKeyedLock } from '@/lib/keyedLock';
import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { getDeals as getBgDeals, type BGDeal } from '@/lib/buyinggroup';
import { getDeals as getBfmrDeals, type Deal } from '@/lib/bfmr';
import { getBfmrRestCreds } from '@/lib/bfmrDeals';
import { gated } from '@/lib/primaryFlag';
import { bfmrDealPrice, bgDealPrice, bigskyDealPrice, changedPrices, type DealPrice, type HistoryGroup, type LastPrice } from '@/lib/dealPriceHistory';

const CHUNK = 400; // ids per query, under SQLite's parameter limit

/** Adds a row for each deal whose price or payout changed. Returns how many. */
export async function recordDealPrices(group: HistoryGroup, prices: readonly (DealPrice | null)[]): Promise<number> {
  const rows = prices.filter((p): p is DealPrice => p != null && p.group === group);
  if (rows.length === 0) return 0;
  // One writer at a time per group: the page and the schedule may both see the same change.
  return withKeyedLock(`deal-prices:${group}`, async () => {
    const last = new Map<string, LastPrice>();
    const ids = [...new Set(rows.map(r => r.dealId))];
    for (let i = 0; i < ids.length; i += CHUNK) {
      const found = await prisma.bgDealSnapshot.findMany({
        where: { group, reliable: true, dealId: { in: ids.slice(i, i + CHUNK) } },
        orderBy: { id: 'desc' },
        distinct: ['dealId'],
        select: { dealId: true, retailPrice: true, payoutPrice: true, commission: true, reliable: true },
      });
      for (const f of found) last.set(f.dealId, f);
    }
    const add = changedPrices(rows, last);
    if (add.length) await prisma.bgDealSnapshot.createMany({ data: add.map(d => ({ ...d, storeName: '', reliable: true })) });
    return add.length;
  });
}

export const recordBgDeals = (deals: readonly BGDeal[]) => recordDealPrices('bg', deals.map(bgDealPrice));
export const recordBfmrDeals = (deals: readonly Deal[]) => recordDealPrices('bfmr', deals.map(bfmrDealPrice));

/** BigSky prices come from the commitments the app already syncs: no extra call to BigSky. */
export async function recordBigSkyPrices(): Promise<number> {
  const rows = await prisma.bigSkyCommitment.findMany({ orderBy: { lastSyncedAt: 'desc' }, distinct: ['dealId'], select: { dealId: true, itemName: true, dealPrice: true } });
  return recordDealPrices('bigsky', rows.map(bigskyDealPrice));
}

/**
 * Per user, off unless "on". The app does not call BFMR in the background unless asked to (see lib/autoSync.ts: BFMR syncs
 * are manual by the owner's choice). Without it BFMR prices are recorded whenever somebody opens a page that loads its deals.
 */
export const BFMR_PRICE_SCHEDULE_KEY = 'bfmr_price_history_schedule';

const EVERY_MS = 6 * 60 * 60 * 1000;
const BOOT_DELAY_MS = 20 * 60 * 1000; // after autoSync's first pass, so BigSky's rows are fresh
const PAGE = 60;
const MAX_PAGES = 20;

/** Every active BuyingGroup deal. */
export async function allBgDeals(uid: number): Promise<BGDeal[]> {
  const token = await getBgAccessToken(uid);
  const byKey = new Map<string, BGDeal>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { results, count } = await getBgDeals(token, { page, pageSize: PAGE, dataType: 'active' });
    const before = byKey.size;
    for (const d of results) byKey.set(d.key, d);
    if (results.length === 0 || byKey.size >= count || byKey.size === before) break;
  }
  return [...byKey.values()];
}

/** Every BFMR deal, from its official API with the user's own key. */
export async function allBfmrDeals(uid: number, inStockOnly = false): Promise<Deal[]> {
  const creds = await getBfmrRestCreds(uid);
  if (!creds) throw new Error('no API key');
  const out: Deal[] = [];
  for (let page = 1; page <= 40; page++) {
    const batch = await getBfmrDeals(creds, { page_size: 50, page_no: page, ...(inStockOnly ? { in_stock: '1' as const } : {}) });
    out.push(...batch);
    if (batch.length < 50) break;
  }
  return out;
}

/** One pass. A group's list is the same for everyone, so it is read once, with the first account that works. */
export async function runDealPriceRecorder(): Promise<{ bg: number; bfmr: number; bigsky: number }> {
  const done = { bg: 0, bfmr: 0, bigsky: 0 };
  const users = await prisma.user.findMany({ select: { id: true }, orderBy: { id: 'asc' } });
  const first = async (group: 'bg' | 'bfmr', usable: (uid: number) => Promise<boolean>, run: (uid: number) => Promise<number>) => {
    for (const u of users) {
      try { if (await usable(u.id)) { done[group] = await run(u.id); return; } }
      catch (e) { console.warn('[deal-prices] %s failed for one account: %s', group, String(e).slice(0, 120)); }
    }
  };
  await first('bg', uid => isBgConfigured(uid), async uid => recordBgDeals(await allBgDeals(uid)));
  await first('bfmr', async uid => (await getSetting(uid, BFMR_PRICE_SCHEDULE_KEY))?.value === 'on' && (await getBfmrRestCreds(uid)) != null, async uid => recordBfmrDeals(await allBfmrDeals(uid)));
  await recordBigSkyPrices().then(n => { done.bigsky = n; }, e => console.warn('[deal-prices] bigsky failed:', String(e).slice(0, 120)));
  console.log(`[deal-prices] new rows bg=${done.bg} bfmr=${done.bfmr} bigsky=${done.bigsky}`);
  return done;
}

export function startDealPriceRecorder(): void {
  const run = gated('deal-price-history', () => runDealPriceRecorder().catch(e => console.error('[deal-prices] pass failed:', String(e).slice(0, 160))));
  setTimeout(run, BOOT_DELAY_MS);
  setInterval(run, EVERY_MS);
}
