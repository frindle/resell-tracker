import { prisma } from '@/lib/db';
import { deadlineToFill, stillOwesShipmentWhere } from '@/lib/deliveryDeadline';

// Fills Order.deliveryDeadline from the order's links (lib/deliveryDeadline.ts). Only a blank deadline is ever
// written, in one guarded update, so a value set by hand (or by a racing request) is never overwritten.

const LINKS = {
  commitmentLinks: { select: { commitment: { select: { expiryDay: true, status: true } } } },
  bigSkyLinks: { select: { commitment: { select: { dealExpiration: true } } } },
  bfmrLinks: { select: { reservation: { select: { raw: true } } } },
} as const;

/** Fill the blank deadline of every order matching `where` that has links. Returns how many were filled. */
export async function fillDeadlines(where: Record<string, unknown>): Promise<number> {
  const orders = await prisma.order.findMany({ where: { ...where, deliveryDeadline: null }, select: { id: true, ...LINKS } });
  let filled = 0;
  for (const o of orders) {
    const day = deadlineToFill(null, {
      bg: o.commitmentLinks.filter(l => l.commitment.status !== 'VOIDED').map(l => l.commitment.expiryDay),
      bigsky: o.bigSkyLinks.map(l => l.commitment.dealExpiration),
      bfmrRaw: o.bfmrLinks.map(l => l.reservation?.raw),
    });
    if (!day) continue;
    const r = await prisma.order.updateMany({ where: { id: o.id, deliveryDeadline: null }, data: { deliveryDeadline: day } });
    filled += r.count;
  }
  return filled;
}

/** After a link was created (auto or manual): fill that one order. Never throws into the link path. */
export async function fillDeadlineFromLinks(orderId: number): Promise<boolean> {
  try { return (await fillDeadlines({ id: orderId })) > 0; }
  catch (e) { console.warn('[deadline-fill] failed:', String(e).slice(0, 120)); return false; }
}

/**
 * Idempotent backfill for orders linked before deadlines were filled: open orders (not cancelled, lost, paid, credited, processed or shipped)
 * with a blank deadline and at least one link. Safe to run on every sweep.
 */
export async function backfillDeadlines(userId: number): Promise<number> {
  const owes = stillOwesShipmentWhere();
  return fillDeadlines({
    userId, ...owes,
    OR: [{ trackingNumbers: null }, { trackingNumbers: '' }],
    AND: [...owes.AND, { OR: [{ commitmentLinks: { some: {} } }, { bigSkyLinks: { some: {} } }, { bfmrLinks: { some: {} } }] }],
  });
}
