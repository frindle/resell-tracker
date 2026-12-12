import { prisma } from '@/lib/db';
import { mineAnd } from '@/lib/digestScope';
import { cheaperFills, type CheaperFill, type FillCommitment } from '@/lib/bgCheaperFill';
import type { TimeSensitiveItem } from '@/lib/timeSensitive';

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

/** Short pays and cheaper-commitment fills still inside the dispute window, for the digest's Time-sensitive section. */
export async function loadTimeSensitive(ownerId: number | null): Promise<TimeSensitiveItem[]> {
  const [shorts, fills] = await Promise.all([
    prisma.order.findMany({ where: mineAnd(ownerId, { cancelled: false, lost: false, bgShortPaid: { gt: 0 } }), select: { id: true, bgPaidAt: true } }),
    loadCheaperFills(ownerId),
  ]);
  const paidAt = new Map((await prisma.order.findMany({ where: { id: { in: fills.map(f => f.orderId) } }, select: { id: true, bgPaidAt: true } })).map(o => [o.id, o.bgPaidAt]));
  return [
    ...shorts.map(o => ({ orderId: o.id, kind: 'short_pay' as const, since: o.bgPaidAt })),
    ...fills.map(f => ({ orderId: f.orderId, kind: 'cheaper_fill' as const, since: paidAt.get(f.orderId) ?? null })),
  ];
}
