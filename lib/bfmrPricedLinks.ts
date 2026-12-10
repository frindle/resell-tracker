// The links recalcBfmrSalePrice prices an order from: one place for the filters, so anything that reasons about what an order
// is paid for (lib/bfmrRecordPrice.ts) counts exactly the links the sale price counts. Prisma only; no writes.
import { prisma } from '@/lib/db';
import { BFMR_TERMINAL_STATUSES } from '@/lib/bfmr';
import { selectCanonicalBfmrLinks } from '@/lib/bfmrLinkReconcile';
import { dropContradictedLinks } from '@/lib/bfmrCrossOrderLinks';
import { dropOffOrderTracking } from '@/lib/offOrderTracking';

/** Which of an order's links to read: the reservation's status must not be terminal (cancelled, returned, closed). */
export const pricedLinkWhere = (orderId: number | number[]) => ({
  orderId: Array.isArray(orderId) ? { in: orderId } : orderId,
  reservation: { status: { notIn: [...BFMR_TERMINAL_STATUSES] } },
});
export const pricedLinkSelect = {
  id: true, orderId: true, reservationId: true, trackingNumber: true, value: true, quantity: true,
  reservation: { select: { status: true, totalPayout: true, qty: true, trackingNumber: true, bfmrOrderId: true, reserveId: true, lastSyncedAt: true } },
} as const;

type RawLink = {
  id: number; reservationId: number; trackingNumber: string | null; quantity: number;
  reservation: { trackingNumber: string | null; bfmrOrderId: string | null; reserveId: string | null; qty: number; lastSyncedAt: Date | null };
};

/**
 * The filters recalcBfmrSalePrice applies, in its order: links whose reservation names another retailer order (`owned`), then the
 * canonical link per reservation and tracking, then links on a tracking the order never had (`links`: what the price is summed from).
 */
export function filterPricedLinks<T extends RawLink>(
  rawLinks: T[], order: { orderNumber?: string | null; trackingNumbers?: string | null } | null | undefined, onContradicted?: (l: T & { reservationBfmrOrderId: string | null }) => void,
): { owned: T[]; links: T[] } {
  const owned = dropContradictedLinks(rawLinks.map(l => ({ ...l, reservationBfmrOrderId: l.reservation.bfmrOrderId })), order?.orderNumber, onContradicted);
  const links = dropOffOrderTracking(
    selectCanonicalBfmrLinks(owned.map(l => ({ ...l, reservationTracking: l.reservation.trackingNumber, reserveId: l.reservation.reserveId, reservationQty: l.reservation.qty, lastSyncedAt: l.reservation.lastSyncedAt }))),
    order?.trackingNumbers,
    l => l.trackingNumber,
  );
  return { owned, links };
}

const CHUNK = 500;

/** Per order, the links its sale price is priced from (orders with none are left out). */
export async function loadPricedLinks(orderIds: number[]) {
  const ids = [...new Set(orderIds)];
  const out = new Map<number, Awaited<ReturnType<typeof queryLinks>>>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const [orders, raw] = await Promise.all([
      prisma.order.findMany({ where: { id: { in: chunk } }, select: { id: true, orderNumber: true, trackingNumbers: true } }),
      queryLinks(chunk),
    ]);
    const byOrder = new Map<number, typeof raw>();
    for (const l of raw) (byOrder.get(l.orderId) ?? byOrder.set(l.orderId, []).get(l.orderId)!).push(l);
    for (const o of orders) {
      const mine = byOrder.get(o.id);
      if (!mine) continue;
      const { links } = filterPricedLinks(mine, o);
      if (links.length) out.set(o.id, links);
    }
  }
  return out;
}
const queryLinks = (ids: number[]) => prisma.orderBfmrLink.findMany({ where: pricedLinkWhere(ids), select: pricedLinkSelect });
