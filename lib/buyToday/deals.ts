// The open deals of the groups one person has working sign-ins for, in the shape lib/buyToday/plan.ts reads. Kept per person
// for 10 minutes. Talks only to the groups (never to a store), and only when that person opens the page.
import { getDeal, type BfmrCredentials, type Deal } from '@/lib/bfmr';
import { getBfmrRestCreds } from '@/lib/bfmrDeals';
import { restDealItems, type RestItem } from '@/lib/bfmrDealItems';
import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { getCommitmentItems, type BGCommitmentItem, type BGDeal } from '@/lib/buyinggroup';
import { asinFromUrl } from '@/lib/asinPrices';
import { resolveOffline } from '@/lib/linkClean';
import { bfmrEntry, bgEntry } from '@/lib/crossGroupSources';
import type { GroupId } from '@/lib/crossGroup';
import { allBfmrDeals, allBgDeals, recordBfmrDeals, recordBgDeals } from '@/lib/dealPriceHistoryDb';
import { storeKey } from './stores.ts';
import type { DealIn, Offer } from './plan.ts';

export type GroupState = { group: GroupId; state: 'on' | 'off' | 'failed'; text: string };
export type GroupDeals = { deals: DealIn[]; states: GroupState[]; at: number };

const TTL_MS = 10 * 60_000;
const RETRY_MS = 60_000;
const DETAIL_TTL_MS = 60 * 60_000; // a deal's links and items; prices and stock come fresh with the list
const FIRST_WAIT_MS = 8_000;
const PARALLEL = 4;
const MAX_DETAILS = 250;

const details = new Map<string, { at: number; value: unknown }>();
async function detail<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = details.get(key);
  if (hit && Date.now() - hit.at < DETAIL_TTL_MS) return hit.value as T;
  const value = await load();
  if (details.size >= 2000) details.delete(details.keys().next().value as string);
  details.set(key, { at: Date.now(), value });
  return value;
}

async function each<T, R>(list: readonly T[], run: (x: T) => Promise<R>): Promise<(R | null)[]> {
  const out: (R | null)[] = new Array(list.length).fill(null);
  let next = 0;
  await Promise.all(Array.from({ length: PARALLEL }, async () => {
    while (next < list.length) { const i = next++; try { out[i] = await run(list[i]); } catch { /* one bad deal is not a down group */ } }
  }));
  return out;
}

const isLink = (u: unknown): u is string => typeof u === 'string' && /^https?:\/\//i.test(u);
/** The store's own page when the group's link names it (most go through FatCoupon), else the link as it came. */
const storePage = (u: string): string => resolveOffline(u) ?? u;
/** One offer per store: the first in-stock link, else the first. */
function perStore(offers: Offer[]): Offer[] {
  const by = new Map<string, Offer>();
  for (const o of offers) {
    const k = storeKey(o.store);
    const cur = by.get(k);
    if (k && (!cur || (cur.inStock !== true && o.inStock === true))) by.set(k, o);
  }
  return [...by.values()];
}
const asinsOf = (urls: string[]) => [...new Set(urls.map(asinFromUrl).filter((a): a is string => !!a))];
const dateOf = (v: unknown): Date | null => {
  if (typeof v !== 'string' || !v) return null;
  const m = v.match(/^(\d{2})-(\d{2})-(\d{4})$/); // BuyingGroup's MM-DD-YYYY: the whole of that day
  const d = m ? new Date(`${m[3]}-${m[1]}-${m[2]}T23:59:00-08:00`) : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

export function bfmrDealIn(d: Deal, items: RestItem[], inStock: boolean | null): DealIn {
  const payout = Number(d.payout_price);
  const e = bfmrEntry({ slug: d.slug, title: d.title, value: String(d.payout_price) }, items);
  const links = items.flatMap(i => i.retailer_links ?? []).filter(l => isLink(l.url) && l.retailer);
  const price = Number(d.retail_price);
  return {
    group: 'bfmr', id: d.slug, title: d.title, payout: Number.isFinite(payout) ? payout : 0,
    // A bundle's parts are not the product itself: never matched to another group's deal.
    upcs: d.is_bundle ? [] : e.upcs, models: d.is_bundle ? [] : e.models, asins: asinsOf(links.map(l => storePage(l.url!))),
    offers: perStore(links.map(l => ({ store: l.retailer!, url: storePage(l.url!), price, inStock: inStock === false ? false : l.in_stock ?? inStock }))),
    mustReserve: true, closed: !!d.is_reservation_closed, openUnits: 0, limit: null, expires: dateOf(d.closing_at), href: e.href,
  };
}

export function bgDealIn(d: BGDeal, items: BGCommitmentItem[] | null): DealIn | null {
  const e = bgEntry(d as unknown as Record<string, unknown>, (items ?? []) as unknown as Record<string, unknown>[]);
  const price = parseFloat(d.price);
  if (!e || !Number.isFinite(e.payout)) return null;
  const stores = (d.deal_item ?? []).flatMap(i => i.item_stores ?? []).filter(s => isLink(s.link) && s.store_name);
  const open = (items ?? []).filter(i => i.enabled);
  const stock = open.length ? open.some(i => i.in_stock) : null;
  const limits = open.map(i => i.limit_user);
  return {
    group: 'bg', id: String(d.deal_id ?? d.key), title: e.title, payout: Math.round(e.payout * 100) / 100, upcs: e.upcs, models: e.models, asins: asinsOf(stores.map(s => storePage(s.link!))),
    offers: perStore(stores.map(s => ({ store: s.store_name, url: storePage(s.link!), price, inStock: stock }))),
    mustReserve: !!d.commit_required, closed: !d.active || !!d.commit_locked || (items != null && items.length > 0 && open.length === 0), openUnits: 0,
    limit: limits.length && limits.every((n): n is number => typeof n === 'number') ? Math.max(...limits) : null,
    expires: dateOf(d.expiry_day), href: e.href,
  };
}

async function loadBfmr(uid: number, creds: BfmrCredentials): Promise<DealIn[]> {
  const [all, stock] = await Promise.all([allBfmrDeals(uid), allBfmrDeals(uid, true).then(l => new Set(l.map(d => d.slug)), () => null)]);
  recordBfmrDeals(all).catch(e => console.warn('[deal-prices] not saved:', String(e).slice(0, 120)));
  const list = all.slice(0, MAX_DETAILS);
  const full = await each(list, d => detail(`${uid}:bfmr:${d.slug}`, async () => restDealItems((await getDeal(creds, d.slug)).items)));
  return list.map((d, i) => bfmrDealIn(d, full[i] ?? restDealItems(d.items), stock ? stock.has(d.slug) : null));
}

async function loadBg(uid: number): Promise<DealIn[]> {
  const all = await allBgDeals(uid);
  recordBgDeals(all).catch(e => console.warn('[deal-prices] not saved:', String(e).slice(0, 120)));
  const token = await getBgAccessToken(uid);
  const wants = all.filter(d => d.commit_required && (d.deal_item ?? []).some(i => (i.item_stores ?? []).some(s => isLink(s.link)))).slice(0, MAX_DETAILS);
  const items = await each(wants, d => detail(`${uid}:bg:${d.key}`, () => getCommitmentItems(token, d.key)));
  const byKey = new Map(wants.map((d, i) => [d.key, items[i]]));
  return all.flatMap(d => bgDealIn(d, byKey.get(d.key) ?? null) ?? []);
}

async function load(uid: number): Promise<GroupDeals> {
  const [bfmrCreds, bgOn] = await Promise.all([getBfmrRestCreds(uid), isBgConfigured(uid)]);
  const run = async (group: 'bfmr' | 'bg', on: boolean, name: string, off: string, get: () => Promise<DealIn[]>): Promise<{ deals: DealIn[]; state: GroupState }> => {
    if (!on) return { deals: [], state: { group, state: 'off', text: off } };
    try { return { deals: await get(), state: { group, state: 'on', text: `${name} deals loaded` } }; }
    catch (e) {
      console.warn('[buy-today] uid=%d %s failed: %s', uid, group, String(e).slice(0, 160));
      return { deals: [], state: { group, state: 'failed', text: `${name} could not be read. Check its sign-in in Settings` } };
    }
  };
  const [a, b] = await Promise.all([
    run('bfmr', !!bfmrCreds, 'BFMR', 'No BFMR API key saved', () => loadBfmr(uid, bfmrCreds!)),
    run('bg', bgOn, 'BuyingGroup', 'No BuyingGroup sign-in saved', () => loadBg(uid)),
  ]);
  return { deals: [...a.deals, ...b.deals], states: [a.state, b.state], at: Date.now() };
}

type Slot = { snap: GroupDeals | null; inflight: Promise<void> | null };
const slots = new Map<number, Slot>();

/** This person's deals. A stale list is served while a fresh one loads; null only while the very first load is still running. */
export async function groupDealsFor(uid: number, fresh = false): Promise<GroupDeals | null> {
  const slot = slots.get(uid) ?? slots.set(uid, { snap: null, inflight: null }).get(uid)!;
  const ttl = slot.snap?.states.some(s => s.state === 'failed') ? RETRY_MS : TTL_MS;
  if (fresh || !slot.snap || Date.now() - slot.snap.at >= ttl) {
    slot.inflight ??= load(uid).then(s => { slot.snap = s; }, e => { console.error('[buy-today] uid=%d load failed: %s', uid, String(e).slice(0, 160)); }).finally(() => { slot.inflight = null; });
    if (!slot.snap || fresh) await Promise.race([slot.inflight, new Promise<void>(r => setTimeout(r, FIRST_WAIT_MS))]);
  }
  return slot.snap;
}

/** After a sign-in changes, or in a test. */
export function forgetDeals(uid: number): void { slots.delete(uid); }
