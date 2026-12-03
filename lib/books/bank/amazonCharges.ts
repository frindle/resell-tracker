// Database side of the Amazon "Your Payments" links (matcher: lib/amazonPaymentMatch.ts). Runs inside the bank matching
// pass (service.ts runMatchingInner), which only sees rows that are still open, so a manual link is never touched.
import { prisma } from '../../db';
import { matchAmazonCharges, unusedCharges } from '../../amazonPaymentMatch.ts';
import type { MatchTxn, MatchAccount, CardLastFours } from '../match.ts';
import { accountLast4s, type Tie } from '../cardTies.ts';

export type AmazonPick = { txnId: number; orderId: number; amountCents: number };

/**
 * Bank rows that are certainly the charge of one Amazon order, from the stored Your Payments rows.
 * txns: the open rows to consider (the caller drops rows a rule or another auto-link already took).
 * coveredOrders: orders whose charges are all linked already; they get nothing more.
 */
export async function amazonPaymentPicks(
  userId: number, txns: readonly MatchTxn[], accounts: readonly MatchAccount[], lastFours: CardLastFours, coveredOrders: ReadonlySet<number>, ties: readonly Tie[] = [],
): Promise<AmazonPick[]> {
  if (!txns.length) return [];
  const charges = await prisma.amazonCharge.findMany({ where: { userId, status: 'charged' } });
  if (!charges.length) return [];
  const orderRows = await prisma.order.findMany({
    where: { userId, platform: 'Amazon', cancelled: false, orderNumber: { in: [...new Set(charges.map(c => c.orderNumber))] } },
    select: { id: true, orderNumber: true },
  });
  const orderOf = new Map(orderRows.map(o => [o.orderNumber, o.id]));
  const open = charges.filter(c => { const id = orderOf.get(c.orderNumber); return id != null && !coveredOrders.has(id); });
  if (!open.length) return [];
  // Charges whose bank row is already linked are used up (lib/amazonPaymentMatch.ts unusedCharges).
  const numberOf = new Map(orderRows.map(o => [o.id, o.orderNumber]));
  const links = await prisma.bankMatch.findMany({
    where: { userId, kind: 'order_charge', refId: { in: [...new Set(open.map(c => orderOf.get(c.orderNumber)!))] } },
    select: { refId: true, amountCents: true },
  });
  const usable = unusedCharges(open, links.map(l => ({ orderNumber: numberOf.get(l.refId)!, amountCents: l.amountCents })));
  const acctById = new Map(accounts.map(a => [a.id, a]));
  const last4sOf = (accountId: number): string[] => {
    const a = acctById.get(accountId);
    if (!a) return [];
    return accountLast4s(a, lastFours, ties); // its own and its card's, plus those of cards tied to it (lib/books/cardTies.ts)
  };
  const bank = txns.map(t => ({ id: t.id, postedDate: t.postedDate, amountCents: t.amountCents, description: t.description, last4s: last4sOf(t.accountId) }));
  const byId = new Map(usable.map(c => [c.id, c]));
  return matchAmazonCharges(usable, bank).map(l => ({
    txnId: l.txnId, orderId: orderOf.get(byId.get(l.chargeId)!.orderNumber)!, amountCents: byId.get(l.chargeId)!.amountCents,
  }));
}
