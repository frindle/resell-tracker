import { prisma } from '@/lib/db';
import { getSessionUserId } from '@/lib/auth';
import { reportRouteFailure } from '@/lib/escalationFailures';
import { paymentStatus } from '@/lib/paymentStatus';
import { loadDeliveryVsReceived } from '@/lib/deliveryVsReceivedDb';
import { deliveryDisplay } from '@/lib/deliveryVsReceived';
import { owedByGroup, type OwedOrder } from '@/lib/owedByGroup';

// "Owed by group" on the Analytics page: every open order, not tied to the period buttons. Selects only what paymentStatus
// and the delivery lookup need, and never waits on Bloom Ledger.
export async function GET() {
  try {
    const userId = await getSessionUserId();
    const rows = await prisma.order.findMany({
      // Paid (synced), lost and cancelled orders can never be owed, so they are not even read.
      where: { ...(userId ? { userId } : { userId: null }), ignoredByRule: false, cancelled: false, lost: false, salePriceSynced: false },
      select: {
        id: true, lost: true, cancelled: true, salePriceSynced: true, salePrice: true, bgPaidAmount: true, bgExpectedPayout: true,
        bgCredited: true, bgShortPaid: true, bfmrStatus: true, bfmrReceived: true, bgPaidAt: true, overdueAt: true, trackingNumbers: true, orderDate: true,
        buyer: { select: { name: true } },
        returns: { select: { status: true, quantity: true } },
        commitmentLinks: { select: { quantity: true } },
        bfmrLinks: { select: { quantity: true } },
      },
    });
    const asInput = (o: (typeof rows)[number]) => ({ ...o, overdueAt: o.overdueAt ? o.overdueAt.toISOString() : null });
    // Delivery facts only matter for the pending ones (received / delivered / in transit).
    const pending = rows.filter(o => paymentStatus(asInput(o)) === 'pending');
    const delivery = await loadDeliveryVsReceived(userId ?? null, pending).catch(() => new Map());
    const now = new Date();
    const orders: OwedOrder[] = rows.map(o => {
      const d = deliveryDisplay(delivery.get(o.id), null, now);
      return { ...asInput(o), delivery: d ? { deliveredOk: d.deliveredOk, receivedOk: d.receivedOk } : null };
    });
    return Response.json(owedByGroup(orders));
  } catch (e) {
    reportRouteFailure('app/api/analytics/owed/route.ts', e);
    return Response.json({ error: String(e) }, { status: 500 });
  }
}
