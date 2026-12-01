// Database side of the Amazon "Your Payments" links (matcher: lib/amazonPaymentMatch.ts). Runs inside the bank matching
// pass (service.ts runMatchingInner), which only sees rows that are still open, so a manual link is never touched.
import { prisma } from '../../db';
import { matchAmazonCharges } from '../../amazonPaymentMatch.ts';
import type { MatchTxn, MatchAccount, CardLastFours } from '../match.ts';

export type AmazonPick = { txnId: number; orderId: number; amountCents: number };

/**
 * Bank rows that are certainly the charge of one Amazon order, from the stored Your Payments rows.
 * txns: the open rows to consider (the caller drops rows a rule or another auto-link already took).
 * coveredOrders: orders whose charges are all linked already; they get nothing more.
 */
export async function amazonPaymentPicks(
  userId: number, txns: readonly MatchTxn[], accounts: readonly MatchAccount[], lastFours: CardLastFours, coveredOrders: ReadonlySet<number>,
): Promise<AmazonPick[]> {
  if (!txns.length) return [];
  const charges = await prisma.amazonCharge.findMany({ where: { userId, status: 'charged' } });
  if (!charges.length) return [];
  const orderRows = await prisma.order.findMany({
    where: { userId, platform: 'Amazon', cancelled: false, orderNumber: { in: [...new Set(charges.map(c => c.orderNumber))] } },
    select: { id: true, orderNumber: true },
  });
  const orderOf = new Map(orderRows.map(o => [o.orderNumber, o.id]));
  const usable = charges.filter(c => { const id = orderOf.get(c.orderNumber); return id != null && !coveredOrders.has(id); });
  const acctById = new Map(accounts.map(a => [a.id, a]));
  const last4sOf = (accountId: number): string[] => {
    const a = acctById.get(accountId);
    if (!a) return [];
    return [...new Set([...(a.last4 ? [a.last4] : []), ...(a.creditCardId != null ? [...(lastFours.get(a.creditCardId) ?? [])] : [])])];
  };
  const bank = txns.map(t => ({ id: t.id, postedDate: t.postedDate, amountCents: t.amountCents, last4s: last4sOf(t.accountId) }));
  const byId = new Map(usable.map(c => [c.id, c]));
  return matchAmazonCharges(usable, bank).map(l => ({
    txnId: l.txnId, orderId: orderOf.get(byId.get(l.chargeId)!.orderNumber)!, amountCents: byId.get(l.chargeId)!.amountCents,
  }));
}
