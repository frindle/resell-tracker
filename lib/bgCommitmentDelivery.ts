import { prisma } from '@/lib/db';
import { carrierKey } from '@/lib/carrierQueue';
import { lastDelivery } from '@/lib/bgTierMismatch';

type LinkedOrders = { orderLinks: { order: { id: number; trackingNumbers: string | null } }[] };

// When the carrier delivered each tracking number on the given commitments' linked orders (lib/carrierPage.ts).
export async function loadDeliveredAt(uid: number, rows: LinkedOrders[]): Promise<Map<string, Date>> {
  const numbers = new Set<string>();
  for (const c of rows) for (const l of c.orderLinks) for (const n of String(l.order.trackingNumbers ?? '').split(',')) if (carrierKey(n)) numbers.add(carrierKey(n));
  const delivered = numbers.size
    ? await prisma.carrierDelivery.findMany({ where: { userId: uid, trackingNumber: { in: [...numbers] }, deliveredAt: { not: null } }, select: { trackingNumber: true, deliveredAt: true } })
    : [];
  return new Map(delivered.map(d => [d.trackingNumber, d.deliveredAt as Date]));
}

// The last linked delivery, known only once every tracking number of every linked order has a delivered date.
export function commitmentCarrierDelivery(c: LinkedOrders, deliveredAt: Map<string, Date>): Date | null {
  const linked = new Map<number, string[]>();
  for (const l of c.orderLinks) linked.set(l.order.id, String(l.order.trackingNumbers ?? '').split(',').map(carrierKey).filter(Boolean));
  return lastDelivery([...linked.values()], n => deliveredAt.get(n));
}
