import { prisma } from '@/lib/db';
import { mineAnd } from '@/lib/digestScope';
import { cheaperFills, type CheaperFill, type FillCommitment } from '@/lib/bgCheaperFill';
import type { TimeSensitiveItem } from '@/lib/timeSensitive';
import { storedFulfillments } from '@/lib/bigskyCommitments';
import { bigskyShortCount } from '@/lib/bigskyShortCount';

/** Cheaper-commitment fills for the user's deals (only the deals `orderId` is linked to when given). Reads only. */
export async function loadCheaperFills(userId: number | null, orderId?: number): Promise<CheaperFill[]> {
  const mine = userId == null ? {} : { userId };
  const linked = await prisma.buyingGroupCommitment.findMany({
    where: { ...mine, orderLinks: { some: orderId == null ? {} : { orderId } } }, select: { dealId: true }, distinct: ['dealId'],
  });
  if (!linked.length) return [];
  const rows = await prisma.buyingGroupCommitment.findMany({
    where: { ...mine, dealId: { in: linked.map(l => l.dealId) } },
    select: {
      id: true, dealId: true, count: true, fulfilled: true, price: true, commission: true, createdDt: true,
      orderLinks: { select: { orderId: true, quantity: true, order: { select: { bgCredited: true, bgPaidAt: true, cancelled: true, lost: true } } } },
    },
  });
  const commitments: FillCommitment[] = rows.map(r => ({
    id: r.id, dealId: r.dealId, count: r.count, fulfilled: r.fulfilled, unitPay: r.price + r.commission, createdAt: r.createdDt,
    links: r.orderLinks.map(l => ({ orderId: l.orderId, quantity: l.quantity, credited: l.order.bgCredited && !l.order.cancelled && !l.order.lost, creditedAt: l.order.bgPaidAt })),
  }));
  const fills = cheaperFills(commitments);
  return orderId == null ? fills : fills.filter(f => f.orderId === orderId);
}

/** Orders with units set aside for BigSky that its scans did not count (lib/bigskyShortCount.ts). Reads only. */
export async function loadShortCounts(userId: number | null, now = new Date()): Promise<TimeSensitiveItem[]> {
  const mine = userId == null ? {} : { userId };
  const orders = await prisma.order.findMany({
    where: { ...mine, cancelled: false, lost: false, bigSkyLinks: { some: {} } },
    select: { id: true, userId: true, trackingNumbers: true, expectedDeliveryEnd: true,
      bigSkyLinks: { select: { quantity: true, autoLinked: true, commitment: { select: { itemUpc: true } } } },
      returns: { where: { status: 'refunded' }, select: { quantity: true } } },
  });
  if (!orders.length) return [];
  const [rows, carrier] = await Promise.all([
    prisma.bigSkyCommitment.findMany({ where: { ...mine, fulfilled: { gt: 0 } }, select: { userId: true, itemUpc: true, fulfillments: true } }),
    prisma.carrierDelivery.findMany({ where: mine, select: { userId: true, trackingNumber: true, deliveredAt: true } }),
  ]);
  const commitments = rows.map(r => ({ userId: r.userId, itemUpc: r.itemUpc, fulfillments: storedFulfillments(r.fulfillments) }));
  return orders.flatMap(o => {
    const short = bigskyShortCount(o, commitments.filter(c => c.userId === o.userId), carrier.filter(c => c.userId === o.userId), now);
    return short ? [{ orderId: o.id, kind: 'short_count' as const, ...short }] : [];
  });
}

/** Short pays and cheaper-commitment fills still inside the dispute window, and BigSky short counts, for the digest's Time-sensitive section. */
export async function loadTimeSensitive(ownerId: number | null): Promise<TimeSensitiveItem[]> {
  const [shorts, fills, counts] = await Promise.all([
    prisma.order.findMany({ where: mineAnd(ownerId, { cancelled: false, lost: false, bgShortPaid: { gt: 0 } }), select: { id: true, bgPaidAt: true } }),
    loadCheaperFills(ownerId),
    loadShortCounts(ownerId),
  ]);
  const paidAt = new Map((await prisma.order.findMany({ where: { id: { in: fills.map(f => f.orderId) } }, select: { id: true, bgPaidAt: true } })).map(o => [o.id, o.bgPaidAt]));
  return [
    ...counts,
    ...shorts.map(o => ({ orderId: o.id, kind: 'short_pay' as const, since: o.bgPaidAt })),
    ...fills.map(f => ({ orderId: f.orderId, kind: 'cheaper_fill' as const, since: paidAt.get(f.orderId) ?? null })),
  ];
}
