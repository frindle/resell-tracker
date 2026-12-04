// Puts BFMR's payment email amounts on its paid orders (rule: lib/bfmrRecordRaise.ts). Writes past the lock: the lock keeps
// syncs from overwriting a confirmed payment, and the email is BFMR's own record of that payment. Run after an email is
// recorded, at the end of each BFMR sync, and after an order's sale price is rebuilt from its links, so neither undoes it.
import { prisma } from '@/lib/db';
import { bfmrOwnsPayout } from '@/lib/groupPayoutOwnership';
import { emailCentsByOrder, recordRaise } from '@/lib/bfmrRecordRaise';

// SQLite caps the bound values in one statement, and a user with years of BFMR orders has thousands of ids.
const CHUNK = 500;
export function chunks<T>(xs: T[], n = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/** Raise paid BFMR orders to their email amount; returns how many changed. Scope: one user's orders, or the given orders. */
export async function applyBfmrRecordPrices(scope: { userId: number } | { orderIds: number[] }): Promise<number> {
  if ('orderIds' in scope && scope.orderIds.length === 0) return 0;
  const payment = { group: 'bfmr', ...('userId' in scope ? { userId: scope.userId } : {}) };
  const select = { orderId: true, amountCents: true, payment: { select: { externalRef: true, paidDate: true } } } as const;
  const rows = 'orderIds' in scope
    ? (await Promise.all(chunks([...new Set(scope.orderIds)]).map(ids => prisma.groupPaymentOrder.findMany({ where: { orderId: { in: ids }, payment }, select })))).flat()
    : await prisma.groupPaymentOrder.findMany({ where: { payment }, select });
  const email = emailCentsByOrder(rows.map(r => ({ orderId: r.orderId, amountCents: r.amountCents, externalRef: r.payment.externalRef, paidDate: r.payment.paidDate })));
  if (email.size === 0) return 0;
  // Paid in full: the paid amount is the sale price (a split order with a leg unpaid has paid < sale price, and salePriceSynced
  // alone does not say so). No return: a return nets the price below the email's gross, and the email must not undo that.
  const orders = (await Promise.all(chunks([...email.keys()]).map(ids => prisma.order.findMany({
    where: { id: { in: ids }, cancelled: false, salePriceSynced: true, bgPaidAmount: { not: null }, returns: { none: { status: { not: 'cancelled' } } } },
    select: { id: true, salePrice: true, bgPaidAmount: true, buyer: { select: { name: true } } },
  })))).flat();
  let changed = 0;
  for (const o of orders) {
    if (!bfmrOwnsPayout(o.buyer?.name) || o.salePrice == null || Math.round(o.salePrice * 100) !== Math.round((o.bgPaidAmount ?? 0) * 100)) continue;
    const to = recordRaise(Math.round((o.bgPaidAmount ?? 0) * 100), email.get(o.id));
    if (to == null) continue;
    await prisma.order.update({ where: { id: o.id }, data: { salePrice: to / 100, bgPaidAmount: to / 100 } });
    changed++;
  }
  return changed;
}
