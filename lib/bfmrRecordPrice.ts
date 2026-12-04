// Puts what BFMR paid on its paid orders (rule: lib/bfmrRecordRaise.ts). Writes past the lock: the lock keeps syncs from
// overwriting a confirmed payment, and BFMR's payment email, or failing that the amount_paid on the order's reservations, is
// BFMR's own record of that payment. Run after an email is recorded, at the end of each BFMR sync, and after an order's sale
// price is rebuilt from its links, so neither undoes it.
import { prisma } from '@/lib/db';
import { bfmrOwnsPayout } from '@/lib/groupPayoutOwnership';
import { emailCentsByOrder, recordRaise, paidCentsByOrder } from '@/lib/bfmrRecordRaise';
import { loadBfmrPaidRes } from '@/lib/bfmrPaidRes';
import { bfmrBatches, type BfmrPaidRes } from '@/lib/groupPaymentDay';

// SQLite caps the bound values in one statement, and a user with years of BFMR orders has thousands of ids.
const CHUNK = 500;
export function chunks<T>(xs: T[], n = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));
  return out;
}

/**
 * What BFMR's reservations say it paid per order (bfmrBatches' paidByOrder: amount_paid only, reservations fully linked), for the
 * scope's orders. Reservations are read per user, and for an order-id scope only those linked to the named orders.
 */
async function reservationCentsByOrder(scope: { userId: number } | { orderIds: number[] }): Promise<Map<number, number>> {
  if ('userId' in scope) return bfmrBatches(await loadBfmrPaidRes(scope.userId)).paidByOrder;
  const ids = [...new Set(scope.orderIds)];
  const users = new Set((await Promise.all(chunks(ids).map(c => prisma.order.findMany({ where: { id: { in: c } }, select: { userId: true } })))).flat()
    .map(o => o.userId).filter((u): u is number => u != null));
  const out = new Map<number, number>();
  for (const userId of users) {
    const byId = new Map<number, BfmrPaidRes>();
    for (const c of chunks(ids)) for (const r of await loadBfmrPaidRes(userId, { orderIds: c })) byId.set(r.id, r);
    for (const [o, cents] of bfmrBatches([...byId.values()]).paidByOrder) out.set(o, cents);
  }
  return out;
}

/** Raise paid BFMR orders to what BFMR paid; returns how many changed. Scope: one user's orders, or the given orders. */
export async function applyBfmrRecordPrices(scope: { userId: number } | { orderIds: number[] }): Promise<number> {
  if ('orderIds' in scope && scope.orderIds.length === 0) return 0;
  const payment = { group: 'bfmr', ...('userId' in scope ? { userId: scope.userId } : {}) };
  const select = { orderId: true, amountCents: true, payment: { select: { externalRef: true, paidDate: true } } } as const;
  const rows = 'orderIds' in scope
    ? (await Promise.all(chunks([...new Set(scope.orderIds)]).map(ids => prisma.groupPaymentOrder.findMany({ where: { orderId: { in: ids }, payment }, select })))).flat()
    : await prisma.groupPaymentOrder.findMany({ where: { payment }, select });
  const email = emailCentsByOrder(rows.map(r => ({ orderId: r.orderId, amountCents: r.amountCents, externalRef: r.payment.externalRef, paidDate: r.payment.paidDate })));
  const inScope = 'orderIds' in scope ? new Set(scope.orderIds) : null;
  const paid = paidCentsByOrder(email, await reservationCentsByOrder(scope), inScope);
  if (paid.size === 0) return 0;
  // Paid in full: the paid amount is the sale price (a split order with a leg unpaid has paid < sale price, and salePriceSynced
  // alone does not say so). No return: a return nets the price below BFMR's gross, and the payment must not undo that.
  const orders = (await Promise.all(chunks([...paid.keys()]).map(ids => prisma.order.findMany({
    where: { id: { in: ids }, cancelled: false, salePriceSynced: true, bgPaidAmount: { not: null }, returns: { none: { status: { not: 'cancelled' } } } },
    select: { id: true, salePrice: true, bgPaidAmount: true, buyer: { select: { name: true } } },
  })))).flat();
  let changed = 0;
  for (const o of orders) {
    if (!bfmrOwnsPayout(o.buyer?.name) || o.salePrice == null || Math.round(o.salePrice * 100) !== Math.round((o.bgPaidAmount ?? 0) * 100)) continue;
    const to = recordRaise(Math.round((o.bgPaidAmount ?? 0) * 100), paid.get(o.id));
    if (to == null) continue;
    await prisma.order.update({ where: { id: o.id }, data: { salePrice: to / 100, bgPaidAmount: to / 100 } });
    changed++;
  }
  return changed;
}
