// Server-side cross-group price index. A request never waits on the group APIs
// once a snapshot exists: it gets the last snapshot at once and, when that is
// older than ~10 minutes, a refresh runs in the background. BG needs no per-deal
// calls (the deal list carries each tiered deal's UPC in item_payouts, and the
// per-deal commitment items come back empty). BFMR UPCs only exist on its REST
// per-deal read, so those reads are kept for a day per deal: only the first
// refresh after a restart pays for them. A group that is down or logged out is
// skipped and noted.
import { getSetting, upsertSetting } from '@/lib/db';
import { withKeyedLock } from '@/lib/keyedLock';
import { byStableId, collectGroups, computeFlags, parseThreshold, type CrossGroupFlag, type GroupEntry, type GroupLoad, type SkippedGroup } from '@/lib/crossGroup';
import { annotateDismissed, DISMISS_SETTING_KEY, parseDismissals, withDismissal, withoutDismissal } from '@/lib/crossGroupDismiss';
import { bfmrEntryFor, bgEntry } from '@/lib/crossGroupSources';
import { dealsFor, dealRawItemsFor, getBfmrRestCreds } from '@/lib/bfmrDeals';
import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { getDeals as getBgDeals, type BGDeal } from '@/lib/buyinggroup';
import type { RestItem } from '@/lib/bfmrDealItems';

const TTL_MS = 10 * 60 * 1000;
const RETRY_MS = 60 * 1000;            // after a refresh where a group was skipped
const FIRST_WAIT_MS = 4000;            // how long the very first request waits before answering "pending"
const BFMR_ITEMS_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_BFMR_DEALS = 300;
const BFMR_CONCURRENCY = 8;
const BG_PAGE_SIZE = 60;
const BG_MAX_PAGES = 20;
const MAX_BG_DEALS = 400;
const MAX_ITEM_CACHE = 2000;

type RawItems = { is_bundle: boolean; items: RestItem[] };
const bfmrItemCache = new Map<string, { at: number; raw: RawItems }>();

async function bfmrRaw(uid: number | null, creds: NonNullable<Awaited<ReturnType<typeof getBfmrRestCreds>>>, slug: string): Promise<RawItems> {
  const k = `${uid ?? 'none'}:${slug}`;
  const hit = bfmrItemCache.get(k);
  if (hit && Date.now() - hit.at < BFMR_ITEMS_TTL_MS) return hit.raw;
  const raw = await dealRawItemsFor(creds, slug);
  if (bfmrItemCache.size >= MAX_ITEM_CACHE) bfmrItemCache.delete(bfmrItemCache.keys().next().value as string);
  bfmrItemCache.set(k, { at: Date.now(), raw });
  return raw;
}

async function loadBfmr(uid: number | null): Promise<GroupLoad> {
  const creds = await getBfmrRestCreds(uid);
  if (!creds) throw new Error('BFMR API key not set (UPCs come from the REST API)');
  const open = (await dealsFor(uid)).filter(d => d.is_reservation_closed === 0).sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)).slice(0, MAX_BFMR_DEALS);
  const out: GroupEntry[] = [];
  let failed = 0;
  let next = 0;
  // A worker pool, not batches: one slow deal does not hold up the next five.
  await Promise.all(Array.from({ length: BFMR_CONCURRENCY }, async () => {
    while (next < open.length) {
      const d = open[next++];
      try {
        const e = bfmrEntryFor(d, await bfmrRaw(uid, creds, d.slug));
        if (e) out.push(e);
      } catch { failed++; } // one bad deal is not a down group, but it is counted
    }
  }));
  return { entries: out, failed };
}

async function loadBg(uid: number | null): Promise<GroupLoad> {
  if (!await isBgConfigured(uid)) throw new Error('BuyingGroup not configured');
  const token = await getBgAccessToken(uid);
  const byKey = new Map<string, BGDeal>();
  const first = await getBgDeals(token, { page: 1, pageSize: BG_PAGE_SIZE, dataType: 'active' });
  for (const d of first.results) byKey.set(d.key, d);
  // BG may cap the page below page_size: derive the page count from what page 1 returned.
  const per = first.results.length;
  const pages = per > 0 ? Math.min(BG_MAX_PAGES, Math.ceil((first.count || per) / per)) : 1;
  let failed = 0;
  await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => i + 2).map(async page => {
    try { for (const d of (await getBgDeals(token, { page, pageSize: BG_PAGE_SIZE, dataType: 'active' })).results) byKey.set(d.key, d); }
    catch { failed++; }
  }));
  const out: GroupEntry[] = [];
  for (const d of [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0, MAX_BG_DEALS)) {
    const e = bgEntry(d as unknown as Record<string, unknown>);
    if (e) out.push(e);
  }
  return { entries: out, failed };
}

type Snapshot = { entries: GroupEntry[]; skipped: SkippedGroup[]; at: number };
type Slot = { snap: Snapshot | null; inflight: Promise<void> | null };
const slots = new Map<string, Slot>();

function refresh(uid: number | null, slot: Slot): Promise<void> {
  if (slot.inflight) return slot.inflight;
  slot.inflight = (async () => {
    try {
      const r = await collectGroups([
        { group: 'bfmr', load: () => loadBfmr(uid) },
        { group: 'bg', load: () => loadBg(uid) },
      ]);
      slot.snap = { ...r, entries: [...r.entries].sort(byStableId), at: Date.now() };
    } catch { /* keep the previous snapshot */ }
    finally { slot.inflight = null; }
  })();
  return slot.inflight;
}

/** The last snapshot at once; a stale one starts a background refresh. Null only before the very first refresh finishes. */
async function snapshot(uid: number | null): Promise<Snapshot | null> {
  const k = String(uid ?? 'none');
  let slot = slots.get(k);
  if (!slot) { slot = { snap: null, inflight: null }; slots.set(k, slot); }
  const ttl = slot.snap && slot.snap.skipped.length ? RETRY_MS : TTL_MS;
  if (!slot.snap || Date.now() - slot.snap.at >= ttl) {
    const p = refresh(uid, slot);
    if (!slot.snap) await Promise.race([p, new Promise<void>(r => setTimeout(r, FIRST_WAIT_MS))]);
  }
  return slot.snap;
}

export type CrossGroupResult = {
  /** Every flag, each marked `dismissed` when the user dismissed it (and the gap has not grown since). */
  flags: Record<string, CrossGroupFlag>;
  skipped: SkippedGroup[];
  threshold: number;
  asOf: number;
  /** True until the first background build finishes; poll again shortly. */
  pending?: boolean;
};

export async function crossGroupFor(uid: number | null): Promise<CrossGroupResult> {
  const [snap, t, dm] = await Promise.all([snapshot(uid), getSetting(uid, 'cross_group_threshold'), getSetting(uid, DISMISS_SETTING_KEY)]);
  const threshold = parseThreshold(t?.value);
  if (!snap) return { flags: {}, skipped: [], threshold, asOf: Date.now(), pending: true };
  const flags = annotateDismissed(computeFlags(snap.entries, threshold), parseDismissals(dm?.value), threshold);
  return { flags, skipped: snap.skipped, threshold, asOf: snap.at };
}

/** Dismiss (or restore) the flag on one deal, at the gap it has right now. False when that deal has no flag. */
export async function setDismissed(uid: number | null, group: string, id: string, dismissed: boolean): Promise<boolean> {
  const { flags } = await crossGroupFor(uid);
  const f = flags[`${group}:${id}`];
  if (!f?.pair) return false;
  const pair = f.pair;
  // Read, change, write one at a time per user: two overlapping clicks must not lose a dismissal,
  // and the very first one must not race the create against @@unique([userId, key]).
  await withKeyedLock(`setting:${uid ?? 'none'}:${DISMISS_SETTING_KEY}`, async () => {
    const cur = parseDismissals((await getSetting(uid, DISMISS_SETTING_KEY))?.value);
    const next = dismissed ? withDismissal(cur, pair, f.diff) : withoutDismissal(cur, pair);
    await upsertSetting(uid, DISMISS_SETTING_KEY, JSON.stringify(next));
  });
  return true;
}
