import { prisma } from '@/lib/db';
import { trackingUserId } from '@/lib/amazonTracking';
import { withKeyedLock } from '@/lib/keyedLock';
import { commandTarget } from '@/lib/commandWorker';
import { loadShortCounts } from '@/lib/timeSensitiveDb';
import { SHORT_COUNT_PURPOSE, refundCheckOrdersOf, planRefundChecks } from '@/lib/walmartRefundCheck';
import {
  DELIVERY_RECHECK_PURPOSE, RECHECK_WINDOW_MS, RECHECK_EVERY_MS, orderDigits, planWalmartRechecks, recheckOrdersOf,
} from '@/lib/walmartDeliveryRecheck';

// Database side of lib/walmartDeliveryRecheck.ts. Called when the sidecar polls for commands. The commands
// themselves are the record of what was re-read and when, so there is no other state.

const TYPE = 'SYNC_WALMART_ORDER';
const RUNNING_STALE_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** An order counted short is read while its last scan is this recent; the digest line stays longer. */
const SHORT_READ_WINDOW_MS = 30 * DAY_MS;
/** No short-count read this long after one failed: an expired Walmart session fails every order in turn. */
const SHORT_FAILED_PAUSE_MS = 60 * 60_000;
const key = (s: string) => String(s ?? '').trim().replace(/\s+/g, '').toUpperCase();

/** Queues one re-read of recent Walmart orders with no delivered date, when one is due. Returns how many orders. */
export async function materializeWalmartDeliveryRechecks(now = new Date()): Promise<number> {
  const uid = trackingUserId();
  return withKeyedLock(`walmart_delivery_recheck:${uid}`, async () => {
    // One Walmart page read at a time: wait while any per-order read is waiting or running.
    const busy = await prisma.extensionCommand.count({
      where: { type: TYPE, OR: [{ status: 'pending' }, { status: 'running', updatedAt: { gte: new Date(now.getTime() - RUNNING_STALE_MS) } }] },
    });
    if (busy) return 0;
    // Orders the buying group counted short: one read each per day, so Walmart's new date for a delayed unit reaches the digest.
    const short = (await loadShortCounts(uid, now)).filter(s => s.since && now.getTime() - s.since.getTime() < SHORT_READ_WINDOW_MS);
    const shortNumbers = new Set<string>();
    if (short.length) {
      const [walmart, sent] = await Promise.all([
        prisma.order.findMany({ where: { id: { in: short.map(s => s.orderId) }, platform: 'Walmart', locked: false }, select: { orderNumber: true } }),
        // Any status counts, so a read that fails is not tried again before tomorrow.
        prisma.extensionCommand.findMany({ where: { type: TYPE, createdAt: { gte: new Date(now.getTime() - DAY_MS) } }, select: { createdAt: true, updatedAt: true, status: true, payload: true } }),
      ]);
      for (const o of walmart) shortNumbers.add(orderDigits(o.orderNumber));
      // A read of the order for any other reason loads the same page, so it is the day's read too.
      const history = sent.map(c => ({ createdAt: c.createdAt, orderNumbers: refundCheckOrdersOf(c.payload, null) }));
      const failedLately = sent.some(c => c.status === 'failed' && refundCheckOrdersOf(c.payload, SHORT_COUNT_PURPOSE).length > 0
        && now.getTime() - c.updatedAt.getTime() < SHORT_FAILED_PAUSE_MS);
      // One order per command and one command per poll: the busy check above spaces the reads out.
      const [next] = failedLately ? [] : planRefundChecks([...shortNumbers], history, now);
      if (next) {
        await prisma.extensionCommand.create({
          data: { type: TYPE, targetBrowser: commandTarget(TYPE), payload: JSON.stringify({ orderNumbers: [next], userId: uid, purpose: SHORT_COUNT_PURPOSE }) },
        });
        console.log(`[walmart-delivery] queued short-count read user=${uid}`);
        return 1;
      }
    }
    const past = await prisma.extensionCommand.findMany({
      // Every read that ran counts toward the hourly and daily limits; only a finished one counts toward an order's reads.
      where: { type: TYPE, status: { not: 'cancelled' }, createdAt: { gte: new Date(now.getTime() - RECHECK_WINDOW_MS) } },
      select: { createdAt: true, payload: true, status: true },
    });
    const history = past.map(c => ({ createdAt: c.createdAt, orderNumbers: recheckOrdersOf(c.payload), done: c.status === 'done' })).filter(h => h.orderNumbers.length);
    if (history.some(h => now.getTime() - h.createdAt.getTime() < RECHECK_EVERY_MS)) return 0;
    // An order counted short already gets its daily read above.
    const orders = (await prisma.order.findMany({
      where: {
        userId: uid, platform: 'Walmart', cancelled: false, locked: false, trackingNumbers: { not: null },
        orderDate: { gte: new Date(now.getTime() - RECHECK_WINDOW_MS) },
      },
      select: {
        orderNumber: true, orderDate: true, trackingNumbers: true,
        // No `take`: with one, Prisma cannot split the order ids and the query fails on a long list.
        attachments: { where: { originalName: { startsWith: 'delivery-photo-' } }, select: { id: true } },
      },
    })).filter(o => !shortNumbers.has(orderDigits(o.orderNumber)));
    if (!orders.length) return 0;
    const delivered = await prisma.carrierDelivery.findMany({
      where: { userId: uid, status: 'delivered', deliveredAt: { not: null } },
      select: { trackingNumber: true },
    });
    const picked = planWalmartRechecks({
      orders: orders.map(o => ({ orderNumber: String(o.orderNumber ?? ''), orderDate: o.orderDate, trackingNumbers: o.trackingNumbers, hasDeliveryPhoto: o.attachments.length > 0 })),
      deliveredNumbers: new Set(delivered.map(d => key(d.trackingNumber))),
      history,
      now,
    });
    if (!picked.length) return 0;
    await prisma.extensionCommand.create({
      data: { type: TYPE, targetBrowser: commandTarget(TYPE), payload: JSON.stringify({ orderNumbers: picked, userId: uid, purpose: DELIVERY_RECHECK_PURPOSE }) },
    });
    console.log(`[walmart-delivery] queued ${picked.length} order re-read(s) user=${uid}`);
    return picked.length;
  });
}
