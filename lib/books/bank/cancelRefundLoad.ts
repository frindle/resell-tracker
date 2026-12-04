// Server glue: the cancelled orders that carry linked charges, for the matcher, the reconcile grid and the Shortfalls list. Reads only.
import { prisma } from '../../db';
import { orderDay } from '../../formatOrderDate.ts';
import { merchantKey, type MatchCancelled } from '../match.ts';

export type CancelledLoaded = MatchCancelled & { orderNumber: string | null; platform: string; orderDay: string };

const CHARGE_KINDS = ['order_charge', 'darkbloom_cost'];
/** Credit links whose refId is the order itself. A credit linked as `order_refund` (before cancel refunds existed) points at a return of the order. */
export const CANCEL_REFUND_KINDS = ['order_cancel_refund', 'darkbloom_cost_refund'];
const REFUND_KINDS = CANCEL_REFUND_KINDS;

/** Return id -> order id, for the order_refund links of these orders. */
export async function returnOrderIds(userId: number, orderIds: number[]): Promise<Map<number, number>> {
  if (!orderIds.length) return new Map();
  const rets = await prisma.orderReturn.findMany({ where: { orderId: { in: orderIds }, order: { userId } }, select: { id: true, orderId: true } });
  return new Map(rets.map(r => [r.id, r.orderId]));
}

export async function loadCancelledCharges(userId: number): Promise<CancelledLoaded[]> {
  const orders = await prisma.order.findMany({ where: { userId, cancelled: true }, select: { id: true, orderNumber: true, platform: true, orderDate: true } });
  if (!orders.length) return [];
  const retOrder = await returnOrderIds(userId, orders.map(o => o.id));
  const links = (await prisma.bankMatch.findMany({
    where: { userId, OR: [{ refId: { in: orders.map(o => o.id) }, kind: { in: [...CHARGE_KINDS, ...REFUND_KINDS] } }, ...(retOrder.size ? [{ refId: { in: [...retOrder.keys()] }, kind: 'order_refund' }] : [])] },
    select: { kind: true, refId: true, amountCents: true, txn: { select: { bankAccountId: true, postedDate: true, description: true, account: { select: { creditCardId: true } } } } },
  })).map(l => l.kind === 'order_refund' ? { ...l, refId: retOrder.get(l.refId)! } : l);
  const out: CancelledLoaded[] = [];
  for (const o of orders) {
    const mine = links.filter(l => l.refId === o.id);
    const charges = mine.filter(l => CHARGE_KINDS.includes(l.kind));
    if (!charges.length) continue;
    out.push({
      orderId: o.id, orderNumber: o.orderNumber, platform: o.platform, orderDay: orderDay(o.orderDate),
      darkbloom: charges.some(l => l.kind === 'darkbloom_cost'),
      charges: charges.map(l => ({ accountId: l.txn.bankAccountId, creditCardId: l.txn.account.creditCardId, postedDate: l.txn.postedDate, cents: l.amountCents, merchant: merchantKey(l.txn.description) })),
      refundedCents: mine.filter(l => REFUND_KINDS.includes(l.kind) || l.kind === 'order_refund').reduce((x, l) => x + l.amountCents, 0),
    });
  }
  return out;
}
