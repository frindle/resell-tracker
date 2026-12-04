import { prisma } from '@/lib/db';
import { type BfmrLine, type BfmrCancelPlan } from '@/lib/bfmrCancelPlan';
import { getBfmrRestCreds, cancelReservationsRest } from '@/lib/bfmrDeals';
import { recordGroupAction } from '@/lib/groupActionLog';
import { groupActionOutcome, countSummary } from '@/lib/groupActionLabels';

// The BFMR side of cancelling an order: read the reservation lines before the links drop, then cancel on BFMR.
// Shared by the cancel email path (emailAutoImport) and the import's order-page cancel.

/** Every BFMR line sharing a reserve id with the order's linked reservations. */
export async function bfmrLinesFor(orderId: number, userId: number): Promise<BfmrLine[]> {
  const linked = await prisma.orderBfmrLink.findMany({ where: { orderId }, select: { reservationId: true, reservation: { select: { reserveId: true } } } });
  if (!linked.length) return [];
  const reserveIds = [...new Set(linked.map(l => l.reservation.reserveId).filter((r): r is string => !!r))];
  const rows = await prisma.bfmrReservation.findMany({
    where: { userId, OR: [{ id: { in: linked.map(l => l.reservationId) } }, ...(reserveIds.length ? [{ reserveId: { in: reserveIds } }] : [])] },
    select: { reserveId: true, status: true, qty: true, retailPrice: true, bfmrOrderId: true, orderLinks: { select: { orderId: true, quantity: true } } },
  });
  return rows.map(r => ({ reserveId: r.reserveId, status: r.status, qty: r.qty, retailPrice: r.retailPrice, bfmrOrderId: r.bfmrOrderId, links: r.orderLinks }));
}

/** Cancels the reservations that matched on BFMR; never throws. */
export async function cancelOnBfmr(orderId: number, userId: number, plan: BfmrCancelPlan, opts: { wholeOrder?: boolean } = {}): Promise<{ cancelled: number; left: string[] }> {
  const left = [...plan.left];
  let cancelled = 0;
  if (plan.cancel.length) {
    try {
      const creds = await getBfmrRestCreds(userId);
      if (!creds) {
        left.push(...plan.cancel.map(() => 'no BFMR API key in Settings'));
      } else {
        const refused = new Set(await cancelReservationsRest(creds, plan.cancel));
        const ok = plan.cancel.filter(r => !refused.has(r));
        await recordGroupAction({
          userId, group: 'BFMR', action: 'cancel_reservation', orderId, source: 'auto',
          result: ok.length === plan.cancel.length ? 'ok' : 'error',
          summary: `${ok.length} of ${countSummary(plan.cancel.length, 'reservation')} cancelled`,
          detail: { reserveIds: plan.cancel, refused: plan.cancel.filter(r => refused.has(r)) },
        });
        left.push(...plan.cancel.filter(r => refused.has(r)).map(() => 'BFMR refused the cancel (already purchased or closed there)'));
        if (ok.length) {
          await prisma.bfmrReservation.updateMany({ where: { userId, reserveId: { in: ok } }, data: { status: 'cancelled' } });
          // A partial cancel leaves the order's other lines alone.
          if (opts.wholeOrder !== false) await prisma.order.update({ where: { id: orderId }, data: { bfmrStatus: 'cancelled' } });
        }
        cancelled = ok.length;
      }
    } catch (e) {
      left.push(...plan.cancel.map(() => 'the BFMR call failed'));
      await recordGroupAction({
        userId, group: 'BFMR', action: 'cancel_reservation', orderId, source: 'auto', ...groupActionOutcome(e),
        summary: `${countSummary(plan.cancel.length, 'reservation')} cancel failed`, detail: { reserveIds: plan.cancel },
      });
      console.error('[email-auto-cancel] bfmr cancel failed for user %d: %s', userId, String(e).slice(0, 160));
    }
  }
  console.log(`[email-auto-cancel] bfmr cancelled=${cancelled} left=${left.length} user=${userId}`);
  return { cancelled, left };
}
