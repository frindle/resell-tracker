import { prisma } from '@/lib/db';
import { storedFulfillments } from '@/lib/bigskyCommitments';
import { recalcBigSkySalePrice } from '@/lib/bigskySalePriceRecalc';
import { syncOrderFromLinks } from '@/lib/linkedItemsSync';
import { withKeyedLock } from '@/lib/keyedLock';
import { planTrackingLinks, type TrackLink } from '@/lib/bigskyTrackingLinkPlan';
import { LIVE_COMMITMENT } from '@/lib/commitmentMatchRun';
import { alertCouldNotLink } from '@/lib/fillFailureRun';

// Links orders to the BigSky commitments whose scanned package carries the order's tracking number
// (rules in lib/bigskyTrackingLinkPlan.ts). Adds links only: no BigSky call, no order is edited except
// its sale price following the link. Runs after every BigSky commitment sync, with the import and in the
// hourly sweep. Logs ids and counts only; never throws. With `dryRun` it writes and alerts nothing and
// returns the links it would make in `planned`.
export type TrackRunResult = { linked: number; unplaced: number; planned?: TrackLink[] };
const DAY = 86400000;
export async function linkBigSkyByTracking(userId: number, opts: { dryRun?: boolean } = {}): Promise<TrackRunResult> {
  try {
    return await withKeyedLock('commitment-match', () => run(userId, !!opts.dryRun));
  } catch (e) {
    console.warn('[bigsky-track-link] failed:', String(e).slice(0, 160));
    return { linked: 0, unplaced: 0 };
  }
}

async function run(userId: number, dryRun: boolean): Promise<TrackRunResult> {
  const rows = await prisma.bigSkyCommitment.findMany({
    where: { userId },
    select: { id: true, commitmentAmount: true, autoLinkDismissedAt: true, creationDate: true, dealCreated: true, fulfillments: true, orderLinks: { select: { quantity: true } } },
  });
  // Only commitments with a scanned package can produce a link.
  const dated = rows.map(r => ({ ...r, fulfillments: storedFulfillments(r.fulfillments) }))
    .filter(r => r.fulfillments.some(f => f.trackingNumbers.length > 0));
  // Orders older than the oldest commitment that can still be linked (less 30 days) cannot be its package.
  const stamps = dated.filter(r => r.autoLinkDismissedAt == null).map(r => {
    const t = [r.creationDate, r.dealCreated].find(d => d)?.getTime()
      ?? Math.min(...r.fulfillments.map(f => Date.parse(f.date)).filter(n => Number.isFinite(n)));
    return Number.isFinite(t) ? t : Date.now() - 180 * DAY;
  });
  if (!stamps.length) return { linked: 0, unplaced: 0 };
  const since = new Date(Math.min(...stamps) - 30 * DAY);
  const commitments = rows.map(r => ({
    id: r.id, commitmentAmount: r.commitmentAmount, dismissed: r.autoLinkDismissedAt != null,
    fulfillments: storedFulfillments(r.fulfillments),
    linkedQty: r.orderLinks.reduce((n, l) => n + l.quantity, 0),
  })).filter(c => c.fulfillments.some(f => f.trackingNumbers.length > 0));
  if (!commitments.length) return { linked: 0, unplaced: 0 };

  const orderRows = await prisma.order.findMany({
    where: { userId, paidBy: null, trackingNumbers: { not: null }, orderDate: { gte: since } },
    select: {
      id: true, trackingNumbers: true, cancelled: true, locked: true,
      // No `take` on these: with one, Prisma cannot split the order ids and the query fails on a long list.
      bfmrLinks: { select: { id: true } },
      commitmentLinks: { where: LIVE_COMMITMENT, select: { id: true } },
      bigSkyLinks: { select: { commitmentId: true, quantity: true, autoLinked: true } },
    },
  });
  const orders = orderRows.map(o => ({
    id: o.id, trackingNumbers: o.trackingNumbers,
    eligible: !o.cancelled && !o.locked && !o.bfmrLinks.length && !o.commitmentLinks.length,
    bigSky: o.bigSkyLinks.map(l => ({ commitmentId: l.commitmentId, quantity: l.quantity, auto: l.autoLinked })),
  }));
  const plan = planTrackingLinks(commitments, orders);

  if (dryRun) return { linked: 0, unplaced: plan.unplaced.length, planned: plan.links };
  let linked = 0;
  // Links the plan wanted that the lock-time recheck could not place: reported like the plan's own.
  const unplaced = plan.unplaced.map(u => ({ orderId: u.orderId, reason: u.reason as string }));
  for (const l of plan.links) {
    try {
      // The same lock the manual link route takes, and the room re-read under it.
      await withKeyedLock(`bigsky-commitment:${l.commitmentId}`, async () => {
        const [c, sum, o] = await Promise.all([
          prisma.bigSkyCommitment.findUnique({ where: { id: l.commitmentId }, select: { commitmentAmount: true, autoLinkDismissedAt: true } }),
          prisma.orderBigSkyLink.aggregate({ where: { commitmentId: l.commitmentId }, _sum: { quantity: true } }),
          prisma.order.findUnique({
            where: { id: l.orderId },
            select: { cancelled: true, locked: true, bfmrLinks: { select: { id: true }, take: 1 }, commitmentLinks: { where: LIVE_COMMITMENT, select: { id: true }, take: 1 }, bigSkyLinks: { select: { id: true, commitmentId: true, quantity: true, autoLinked: true } } },
          }),
        ]);
        // The person's: locked, cancelled, dismissed or linked elsewhere since the plan. Left alone, quietly.
        if (!c || c.autoLinkDismissedAt || !o || o.cancelled || o.locked || o.bfmrLinks.length || o.commitmentLinks.length) return;
        const mine = o.bigSkyLinks.find(x => x.commitmentId === l.commitmentId);
        // Every other link on the order must be to a commitment its own tracking matches (any scan, any run).
        if (o.bigSkyLinks.some(x => x.commitmentId !== l.commitmentId && !plan.matched.get(l.orderId)?.has(x.commitmentId))) return;
        // A link a person (or a partial cancel) set is never raised.
        if (mine && !mine.autoLinked) return;
        const more = l.quantity - (mine?.quantity ?? 0);
        if (more <= 0) return;
        if ((sum._sum.quantity ?? 0) + more > c.commitmentAmount) {
          unplaced.push({ orderId: l.orderId, reason: 'tracking-too-many' });
          return;
        }
        if (mine) await prisma.orderBigSkyLink.update({ where: { id: mine.id }, data: { quantity: l.quantity } });
        else await prisma.orderBigSkyLink.create({ data: { orderId: l.orderId, commitmentId: l.commitmentId, quantity: l.quantity, autoLinked: true } });
        // Links to commitments BG voided hold nothing; the new link takes their place (as the commitment match does).
        // Dropped first: the BigSky recalc owns the price, and the BG recalc would reset bgExpectedPayout to 0.
        const stale = await prisma.orderCommitmentLink.deleteMany({ where: { orderId: l.orderId, commitment: { status: 'VOIDED' } } });
        if (stale.count > 0) console.log('[bigsky-track-link] dropped', stale.count, 'link(s) to voided BG commitments:', l.orderId);
        await recalcBigSkySalePrice(l.orderId, { respectLock: true });
        await syncOrderFromLinks(l.orderId, { keepItem: true });
        linked++;
        console.log('[bigsky-track-link] linked by tracking:', l.orderId, l.commitmentId, l.quantity);
      });
    } catch (e) {
      console.warn('[bigsky-track-link] order failed:', l.orderId, String(e).slice(0, 160));
    }
  }
  if (unplaced.length) {
    await alertCouldNotLink(userId, { unplaced });
  }
  console.log('[bigsky-track-link] done:', userId, linked, unplaced.length);
  return { linked, unplaced: unplaced.length };
}
