// Server glue: the cancelled orders that carry linked charges, for the matcher, the reconcile grid and the Shortfalls list. Reads only.
import { prisma } from '../../db';
import { orderDay } from '../../formatOrderDate.ts';
import { merchantKey, type MatchCancelled } from '../match.ts';

export type CancelledLoaded = MatchCancelled & { orderNumber: string | null; platform: string; orderDay: string };

const CHARGE_KINDS = ['order_charge', 'darkbloom_cost'];
const REFUND_KINDS = ['order_cancel_refund', 'darkbloom_cost_refund'];

export async function loadCancelledCharges(userId: number): Promise<CancelledLoaded[]> {
  const orders = await prisma.order.findMany({ where: { userId, cancelled: true }, select: { id: true, orderNumber: true, platform: true, orderDate: true } });
  if (!orders.length) return [];
  const links = await prisma.bankMatch.findMany({
    where: { userId, refId: { in: orders.map(o => o.id) }, kind: { in: [...CHARGE_KINDS, ...REFUND_KINDS] } },
    select: { kind: true, refId: true, amountCents: true, txn: { select: { bankAccountId: true, postedDate: true, description: true, account: { select: { creditCardId: true } } } } },
  });
  const out: CancelledLoaded[] = [];
  for (const o of orders) {
    const mine = links.filter(l => l.refId === o.id);
    const charges = mine.filter(l => CHARGE_KINDS.includes(l.kind));
    if (!charges.length) continue;
    out.push({
      orderId: o.id, orderNumber: o.orderNumber, platform: o.platform, orderDay: orderDay(o.orderDate),
      darkbloom: charges.some(l => l.kind === 'darkbloom_cost'),
      charges: charges.map(l => ({ accountId: l.txn.bankAccountId, creditCardId: l.txn.account.creditCardId, postedDate: l.txn.postedDate, cents: l.amountCents, merchant: merchantKey(l.txn.description) })),
      refundedCents: mine.filter(l => REFUND_KINDS.includes(l.kind)).reduce((x, l) => x + l.amountCents, 0),
    });
  }
  return out;
}
