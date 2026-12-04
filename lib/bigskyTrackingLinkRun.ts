import { prisma } from '@/lib/db';
import { storedFulfillments } from '@/lib/bigskyCommitments';
import { recalcBigSkySalePrice } from '@/lib/bigskySalePriceRecalc';
import { syncOrderFromLinks } from '@/lib/linkedItemsSync';
import { withKeyedLock } from '@/lib/keyedLock';
import { planTrackingLinks } from '@/lib/bigskyTrackingLinkPlan';
import { LIVE_COMMITMENT } from '@/lib/commitmentMatchRun';
import { alertCouldNotLink } from '@/lib/fillFailureRun';

// Links orders to the BigSky commitments whose scanned package carries the order's tracking number
// (rules in lib/bigskyTrackingLinkPlan.ts). Adds links only: no BigSky call, no order is edited except
// its sale price following the link. Runs after every BigSky commitment sync, with the import and in the
// hourly sweep. Logs ids and counts only; never throws.
export async function linkBigSkyByTracking(userId: number): Promise<{ linked: number; unplaced: number }> {
  try {
    return await withKeyedLock('commitment-match', () => run(userId));
  } catch (e) {
    console.warn('[bigsky-track-link] failed:', String(e).slice(0, 160));
    return { linked: 0, unplaced: 0 };
  }
}

async function run(userId: number): Promise<{ linked: number; unplaced: number }> {
  const rows = await prisma.bigSkyCommitment.findMany({
    where: { userId },
    select: { id: true, commitmentAmount: true, autoLinkDismissedAt: true, fulfillments: true, orderLinks: { select: { quantity: true } } },
  });
  // Only commitments with a scanned package can produce a link.
  const commitments = rows.map(r => ({
    id: r.id, commitmentAmount: r.commitmentAmount, dismissed: r.autoLinkDismissedAt != null,
    fulfillments: storedFulfillments(r.fulfillments),
    linkedQty: r.orderLinks.reduce((n, l) => n + l.quantity, 0),
  })).filter(c => c.fulfillments.some(f => f.trackingNumbers.length > 0));
  if (!commitments.length) return { linked: 0, unplaced: 0 };

  const orderRows = await prisma.order.findMany({
    where: { userId, trackingNumbers: { not: null } },
    select: {
      id: true, trackingNumbers: true, cancelled: true, locked: true,
      bfmrLinks: { select: { id: true }, take: 1 },
      commitmentLinks: { where: LIVE_COMMITMENT, select: { id: true }, take: 1 },
      bigSkyLinks: { select: { commitmentId: true, quantity: true } },
    },
  });
  const orders = orderRows.map(o => ({
    id: o.id, trackingNumbers: o.trackingNumbers,
    eligible: !o.cancelled && !o.locked && !o.bfmrLinks.length && !o.commitmentLinks.length,
    bigSky: o.bigSkyLinks,
  }));
  const plan = planTrackingLinks(commitments, orders);

  let linked = 0;
  // Links the plan wanted that the lock-time recheck could not place: reported like the plan's own.
  const unplaced = plan.unplaced.map(u => ({ orderId: u.orderId, reason: u.reason as string }));
  const planned = new Map<number, Set<number>>();
  for (const l of plan.links) planned.set(l.orderId, (planned.get(l.orderId) ?? new Set()).add(l.commitmentId));
  for (const l of plan.links) {
    try {
      // The same lock the manual link route takes, and the room re-read under it.
      await withKeyedLock(`bigsky-commitment:${l.commitmentId}`, async () => {
        const [c, sum, o] = await Promise.all([
          prisma.bigSkyCommitment.findUnique({ where: { id: l.commitmentId }, select: { commitmentAmount: true, autoLinkDismissedAt: true } }),
          prisma.orderBigSkyLink.aggregate({ where: { commitmentId: l.commitmentId }, _sum: { quantity: true } }),
          prisma.order.findUnique({
            where: { id: l.orderId },
            select: { cancelled: true, locked: true, bfmrLinks: { select: { id: true }, take: 1 }, commitmentLinks: { where: LIVE_COMMITMENT, select: { id: true }, take: 1 }, bigSkyLinks: { select: { id: true, commitmentId: true, quantity: true } } },
          }),
        ]);
        // The person's: locked, cancelled, dismissed or linked elsewhere since the plan. Left alone, quietly.
        if (!c || c.autoLinkDismissedAt || !o || o.cancelled || o.locked || o.bfmrLinks.length || o.commitmentLinks.length) return;
        const mine = o.bigSkyLinks.find(x => x.commitmentId === l.commitmentId);
        if (o.bigSkyLinks.some(x => x.commitmentId !== l.commitmentId && !planned.get(l.orderId)?.has(x.commitmentId))) return;
        const more = l.quantity - (mine?.quantity ?? 0);
        if (more <= 0) return;
        if ((sum._sum.quantity ?? 0) + more > c.commitmentAmount) {
          unplaced.push({ orderId: l.orderId, reason: 'tracking-too-many' });
          return;
        }
        if (mine) await prisma.orderBigSkyLink.update({ where: { id: mine.id }, data: { quantity: l.quantity } });
        else await prisma.orderBigSkyLink.create({ data: { orderId: l.orderId, commitmentId: l.commitmentId, quantity: l.quantity } });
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
    await alertCouldNotLink(userId, { linked, unplaced, lines: [] });
  }
  console.log('[bigsky-track-link] done:', userId, linked, unplaced.length);
  return { linked, unplaced: unplaced.length };
}
