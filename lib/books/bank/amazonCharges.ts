// Database side of the Amazon "Your Payments" links (matcher: lib/amazonPaymentMatch.ts). Runs inside the bank matching
// pass (service.ts runMatchingInner), which only sees rows that are still open, so a manual link is never touched.
import { prisma } from '../../db';
import { matchAmazonCharges, unusedCharges } from '../../amazonPaymentMatch.ts';
import { orderCovered, costIsChargeTotal, type MatchTxn, type MatchAccount, type CardLastFours } from '../match.ts';
import { accountLast4s, type Tie } from '../cardTies.ts';

export type AmazonPick = { txnId: number; orderId: number; amountCents: number };

/**
 * Bank rows that are certainly the charge of one Amazon order, from the stored Your Payments rows.
 * txns: the open rows to consider (the caller drops rows a rule or another auto-link already took).
 * coveredOrders: orders whose charges are all linked already; they get nothing more. An order paid in full by its links
 * gets nothing more either, whatever its card (the caller's set holds only orders that have a card).
 */
export async function amazonPaymentPicks(
  userId: number, txns: readonly MatchTxn[], accounts: readonly MatchAccount[], lastFours: CardLastFours, coveredOrders: ReadonlySet<number>, ties: readonly Tie[] = [],
): Promise<AmazonPick[]> {
  if (!txns.length) return [];
  const charges = await prisma.amazonCharge.findMany({ where: { userId, status: 'charged' } });
  if (!charges.length) return [];
  const orderRows = await prisma.order.findMany({
    where: { userId, platform: 'Amazon', cancelled: false, orderNumber: { in: [...new Set(charges.map(c => c.orderNumber))] } },
    select: { id: true, orderNumber: true, platform: true, sourceUrl: true, cardId: true, cost: true, shippingCost: true, insuranceCost: true, taxAmount: true, subtotalAmount: true },
  });
  const orderOf = new Map(orderRows.map(o => [o.orderNumber, o.id]));
  const numberOf = new Map(orderRows.map(o => [o.id, o.orderNumber]));
  const links = await prisma.bankMatch.findMany({
    where: { userId, kind: 'order_charge', refId: { in: orderRows.map(o => o.id) } },
    select: { refId: true, amountCents: true },
  });
  const linked = new Map<number, number>();
  for (const l of links) linked.set(l.refId, (linked.get(l.refId) ?? 0) + l.amountCents);
  const paidInFull = (o: (typeof orderRows)[number]) => orderCovered({
    id: o.id, platform: o.platform, orderNumber: o.orderNumber, orderDate: '', cardId: o.cardId, cost: o.cost, shippingCost: o.shippingCost,
    insuranceCost: o.insuranceCost, taxAmount: o.taxAmount, subtotalAmount: o.subtotalAmount, cancelled: false,
    costIsTotal: costIsChargeTotal(o.platform, o.sourceUrl), linkedCents: linked.get(o.id) ?? 0,
  });
  // The "unique both ways" check must see EVERY stored charge (digital D01, untracked and cancelled orders too): a bank row
  // that two charges fit is ambiguous even when one of them is not an order we can link. Only afterwards are the links
  // narrowed to open tracked orders.
  const openIds = new Set(orderRows.filter(o => !coveredOrders.has(o.id) && !paidInFull(o)).map(o => o.id));
  if (!openIds.size) return [];
  // Charges whose bank row is already linked are used up (lib/amazonPaymentMatch.ts unusedCharges).
  const usable = unusedCharges(charges, links.map(l => ({ orderNumber: numberOf.get(l.refId)!, amountCents: l.amountCents })));
  const acctById = new Map(accounts.map(a => [a.id, a]));
  const last4sOf = (accountId: number): string[] => {
    const a = acctById.get(accountId);
    if (!a) return [];
    return accountLast4s(a, lastFours, ties); // its own and its card's, plus those of cards tied to it (lib/books/cardTies.ts)
  };
  const bank = txns.map(t => ({ id: t.id, postedDate: t.postedDate, amountCents: t.amountCents, description: t.description, last4s: last4sOf(t.accountId) }));
  const byId = new Map(usable.map(c => [c.id, c]));
  return matchAmazonCharges(usable, bank)
    .filter(l => { const id = orderOf.get(l.orderNumber); return id != null && openIds.has(id); })
    .map(l => ({ txnId: l.txnId, orderId: orderOf.get(l.orderNumber)!, amountCents: byId.get(l.chargeId)!.amountCents }));
}
