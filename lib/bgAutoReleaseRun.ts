import { prisma, getSetting } from '@/lib/db';
import { getBgAccessToken, isBgConfigured } from '@/lib/bgAuth';
import { isBgSessionExpired } from '@/lib/bgAuthTokens';
import { editCommitment, type BGCommitment } from '@/lib/buyinggroup';
import { liveCommitments } from '@/lib/cancelReduceRun';
import { sendPushover } from '@/lib/pushover';
import {
  AUTO_RELEASE_KEY, EDIT_WINDOW_KEY, autoReleaseOn, parseWindowHours, parseBgDateTime, planAutoRelease, poolCuts,
  type PoolMember,
  type AutoReleasePlan,
} from '@/lib/bgAutoRelease';
import { parseBgDay } from '@/lib/cancelReducePlan';
import { syncBgCommitments } from '@/lib/bgCommitmentSync';

// Lowers the quantity of BuyingGroup commitments whose units have no order behind them, before the
// edit window (lib/bgAutoRelease.ts) closes. Runs at most once an hour from the email import cycle:
// refreshes the stored commitments from BG (the same sync as the Sync button), plans from them, and
// re-plans from BG's live record before warning or editing. Never throws: a failure here must not
// touch the import cycle.

type Row = {
  id: number; commitmentId: string; dealId: string; dealTitle: string; count: number; fulfilled: number; price: number;
  createdDt: Date | null; expiryDay: Date | null; raw: string | null; status: string;
  autoReleaseWarnedAt: Date | null;
  orderLinks: { quantity: number; order: { trackingNumbers: string | null; trackingSubmittedToBg: boolean } }[];
};

type Rec = Partial<BGCommitment> | null;

function parseRaw(raw: string | null): Rec {
  try { return raw ? (JSON.parse(raw) as Rec) : null; } catch { return null; }
}

const isOpen = (status: string) => status === 'ACTIVE' || status === 'PARTIALLY FULFILLED';

function plan(row: Row, rec: Rec, count: number, fulfilled: number, windowHours: number, now: Date, backed: number): AutoReleasePlan {
  return planAutoRelease({
    status: String(rec?.status ?? row.status),
    editable: rec?.editable === true,
    dealActive: rec ? rec.deal_status !== false : false,
    count,
    fulfilled,
    linkedLive: backed,
    created: parseBgDateTime(rec?.created_dt) ?? row.createdDt,
    expiry: parseBgDay(rec?.expiry_day) ?? row.expiryDay,
    trackingDeadline: rec?.tracking_linked_required === true ? parseBgDateTime(rec.tracking_link_expiry_date) : null,
    trackingExpired: rec?.tracking_linked_required === true && rec.tracking_link_state === 'EXPIRED',
    now,
    warnedAt: row.autoReleaseWarnedAt,
    windowHours,
  });
}

type State = { rec: Rec; count: number; fulfilled: number };

/** Units this commitment gives up: its share of the deal's surplus (poolCuts), from the state `get` reads. */
function cutFor(deal: Row[], row: Row, windowHours: number, now: Date, get: (r: Row) => State): number {
  const members: PoolMember[] = deal.map(r => {
    const g = get(r);
    return {
      key: r.id, open: isOpen(String(g.rec?.status ?? r.status)), count: g.count, fulfilled: g.fulfilled, price: r.price,
      created: parseBgDateTime(g.rec?.created_dt) ?? r.createdDt,
      due: ['warn', 'release'].includes(plan(r, g.rec, g.count, g.fulfilled, windowHours, now, 0).kind),
    };
  });
  const linked = deal.reduce((n, r) => n + r.orderLinks.reduce((m, l) => m + l.quantity, 0), 0);
  const tracked = deal.reduce((n, r) => n + r.orderLinks.filter(l => l.order.trackingNumbers?.trim() || l.order.trackingSubmittedToBg).reduce((m, l) => m + l.quantity, 0), 0);
  return poolCuts(members, linked, tracked).get(row.id) ?? 0;
}

async function notify(userId: number, message: string): Promise<void> {
  const [key, token] = await Promise.all([getSetting(userId, 'pushover_user_key'), getSetting(userId, 'pushover_app_token')]);
  if (!key?.value || !token?.value) return;
  await sendPushover(key.value, token.value, message, 'BuyingGroup').catch(e => console.error('[bg-auto-release] pushover failed:', String(e).slice(0, 160)));
}

const units = (n: number) => `${n} unit(s)`;
const laTime = (d: Date) => d.toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' PT';

async function runForUser(userId: number, now: Date): Promise<void> {
  const windowHours = parseWindowHours((await getSetting(userId, EDIT_WINDOW_KEY))?.value);
  // Commitments made on BG's site reach the app only through a sync; without one they are never seen here.
  try {
    const synced = await syncBgCommitments(userId);
    if (!synced.ok) console.log(`[bg-auto-release] user ${userId}: commitment sync returned ${synced.status}, using stored rows`);
  } catch (e) {
    console.log(`[bg-auto-release] user ${userId}: commitment sync threw, using stored rows: ${String(e).slice(0, 80)}`);
  }
  // The deals' closed commitments are read too: they absorb units and so lower what the open ones need.
  const dealIds = (await prisma.buyingGroupCommitment.findMany({
    where: { userId, status: { in: ['ACTIVE', 'PARTIALLY FULFILLED'] } }, select: { dealId: true }, distinct: ['dealId'],
  })).map(d => d.dealId);
  const all: Row[] = await prisma.buyingGroupCommitment.findMany({
    where: { userId, dealId: { in: dealIds } },
    select: {
      id: true, commitmentId: true, dealId: true, dealTitle: true, count: true, fulfilled: true, price: true, createdDt: true,
      expiryDay: true, raw: true, status: true, autoReleaseWarnedAt: true,
      orderLinks: { where: { order: { cancelled: false } }, select: { quantity: true, order: { select: { trackingNumbers: true, trackingSubmittedToBg: true } } } },
    },
  });
  const byDeal = new Map<string, Row[]>();
  for (const r of all) byDeal.set(r.dealId, [...(byDeal.get(r.dealId) ?? []), r]);
  // Cheapest first, then oldest: the order the pool gives up its surplus in.
  const rows = all.filter(r => isOpen(r.status)).sort((a, b) =>
    a.price - b.price || (a.createdDt?.getTime() ?? Infinity) - (b.createdDt?.getTime() ?? Infinity));
  let released = 0, warned = 0, skipped = 0;
  let live: Map<string, BGCommitment> | null | undefined;
  for (const row of rows) {
    try {
      const rec = parseRaw(row.raw);
      const deal = byDeal.get(row.dealId) ?? [row];
      const stored = (r: Row): State => ({ rec: parseRaw(r.raw), count: r.count, fulfilled: parseRaw(r.raw)?.fulfilled ?? r.fulfilled });
      const fulfilled0 = rec?.fulfilled ?? row.fulfilled;
      const first = plan(row, rec, row.count, fulfilled0, windowHours, now, row.count - cutFor(deal, row, windowHours, now, stored));
      if (first.kind === 'none') continue;
      if (first.kind === 'skip') { skipped++; continue; }
      // Warn or release: BG's live record first (a stored row is not enough to warn or edit with).
      if (live === undefined) live = await liveCommitments(userId);
      const cur = live?.get(row.commitmentId);
      if (!cur) { skipped++; console.log(`[bg-auto-release] user ${userId}: skipped commitment ${row.id} (BG could not be read)`); continue; }
      const fromLive = (r: Row): State => {
        const c = live?.get(r.commitmentId);
        return c ? { rec: c, count: c.count, fulfilled: c.fulfilled ?? 0 } : stored(r);
      };
      const again = plan(row, cur, cur.count, cur.fulfilled ?? 0, windowHours, now, cur.count - cutFor(deal, row, windowHours, now, fromLive));
      if (again.kind === 'warn') {
        await prisma.buyingGroupCommitment.update({ where: { id: row.id }, data: { autoReleaseWarnedAt: now } });
        warned++;
        console.log(`[bg-auto-release] user ${userId}: warned commitment ${row.id}`);
        await notify(userId, `BG: ${row.dealTitle} has ${units(again.from - again.to)} with no order. They will be released around ${laTime(again.releaseAt)} unless an order is linked.`);
        continue;
      }
      const dealKey = typeof cur.deal?.key === 'string' ? cur.deal.key : '';
      const itemKey = typeof cur.item?.key === 'string' ? cur.item.key : '';
      if (again.kind !== 'release' || !dealKey || !itemKey) { skipped++; console.log(`[bg-auto-release] user ${userId}: skipped commitment ${row.id} (${again.kind === 'skip' ? again.reason : 'nothing to release'})`); continue; }
      await editCommitment(await getBgAccessToken(userId), dealKey, itemKey, again.to, typeof cur.key === 'string' && cur.key ? cur.key : undefined);
      await prisma.buyingGroupCommitment.update({
        where: { id: row.id },
        data: { count: again.to, total: Math.round(row.price * again.to * 100) / 100, autoReleasedAt: now },
      });
      row.count = again.to; cur.count = again.to; // the next commitment of this deal sees the lower pool
      released++;
      console.log(`[bg-auto-release] user ${userId}: released commitment ${row.id} (${again.from} -> ${again.to})`);
      await notify(userId, `BG: released ${units(again.from - again.to)} of ${row.dealTitle} (count ${again.from} -> ${again.to}) before the edit window closes.`);
    } catch (e) {
      skipped++;
      console.error(`[bg-auto-release] user ${userId}: commitment ${row.id} failed:`, String(e).slice(0, 160));
    }
  }
  console.log(`[bg-auto-release] user ${userId}: released=${released} warned=${warned} skipped=${skipped}`);
}

const RUN_EVERY_MS = 60 * 60 * 1000;
let lastRunAt = 0;

/** Runs for every user with BuyingGroup set up and the setting on, at most once an hour. Never throws. */
export async function runBgAutoRelease(now = new Date()): Promise<void> {
  if (now.getTime() - lastRunAt < RUN_EVERY_MS) return;
  lastRunAt = now.getTime();
  try {
    const users = await prisma.user.findMany({ select: { id: true } });
    for (const u of users) {
      try {
        if (!(await isBgConfigured(u.id))) continue;
        if (!autoReleaseOn((await getSetting(u.id, AUTO_RELEASE_KEY))?.value)) continue;
        await runForUser(u.id, now);
      } catch (e) {
        if (isBgSessionExpired(e)) { console.log(`[bg-auto-release] user ${u.id}: skipped, session expired`); continue; }
        console.warn(`[bg-auto-release] user ${u.id}: run failed: ${String(e).slice(0, 80)}`);
      }
    }
  } catch (e) {
    console.warn(`[bg-auto-release] run failed: ${String(e).slice(0, 80)}`);
  }
}
