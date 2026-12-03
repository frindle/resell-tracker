// Puts BFMR's payment email amounts on its paid orders (rule: lib/bfmrRecordRaise.ts). Writes past the lock: the lock keeps
// syncs from overwriting a confirmed payment, and the email is BFMR's own record of that payment. Run after an email is
// recorded, at the end of each BFMR sync, and after an order's sale price is rebuilt from its links, so neither undoes it.
import { prisma } from '@/lib/db';
import { bfmrOwnsPayout } from '@/lib/groupPayoutOwnership';
import { emailCentsByOrder, recordRaise } from '@/lib/bfmrRecordRaise';

/** Raise paid BFMR orders to their email amount; returns how many changed. Scope: one user's orders, or the given orders. */
export async function applyBfmrRecordPrices(scope: { userId: number } | { orderIds: number[] }): Promise<number> {
  if ('orderIds' in scope && scope.orderIds.length === 0) return 0;
  const rows = await prisma.groupPaymentOrder.findMany({
    where: {
      ...('orderIds' in scope ? { orderId: { in: scope.orderIds } } : {}),
      payment: { group: 'bfmr', ...('userId' in scope ? { userId: scope.userId } : {}) },
    },
    select: { orderId: true, amountCents: true, payment: { select: { externalRef: true } } },
  });
  const email = emailCentsByOrder(rows.map(r => ({ orderId: r.orderId, amountCents: r.amountCents, externalRef: r.payment.externalRef })));
  if (email.size === 0) return 0;
  // paid in full: the sync marks that salePriceSynced (a part-paid split order is not), with the paid amount set
  const orders = await prisma.order.findMany({
    where: { id: { in: [...email.keys()] }, cancelled: false, salePriceSynced: true, bgPaidAmount: { not: null } },
    select: { id: true, bgPaidAmount: true, buyer: { select: { name: true } } },
  });
  let changed = 0;
  for (const o of orders) {
    if (!bfmrOwnsPayout(o.buyer?.name)) continue;
    const to = recordRaise(Math.round((o.bgPaidAmount ?? 0) * 100), email.get(o.id));
    if (to == null) continue;
    await prisma.order.update({ where: { id: o.id }, data: { salePrice: to / 100, bgPaidAmount: to / 100 } });
    changed++;
  }
  return changed;
}
