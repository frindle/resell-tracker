import { prisma } from './db.ts';

/** After an order's card changed: a sentence when cash back rows linked to it came from another card's bank account (nothing is moved), else null. */
export async function cashbackOnOtherCardNote(userId: number | null, orderId: number, cardId: number | null): Promise<string | null> {
  if (userId == null || cardId == null) return null;
  const links = await prisma.bankMatch.findMany({ where: { userId, kind: 'cashback', refId: orderId }, select: { txnId: true, amountCents: true } });
  if (!links.length) return null;
  const txns = await prisma.bankTransaction.findMany({ where: { userId, id: { in: links.map(l => l.txnId) } }, select: { id: true, bankAccountId: true } });
  const accts = await prisma.bankAccount.findMany({ where: { userId, id: { in: txns.map(t => t.bankAccountId) } }, select: { id: true, creditCardId: true } });
  const cardOfAcct = new Map(accts.map(a => [a.id, a.creditCardId]));
  const cardOfTxn = new Map(txns.map(t => [t.id, cardOfAcct.get(t.bankAccountId) ?? null]));
  const cents = links.filter(l => { const c = cardOfTxn.get(l.txnId); return c != null && c !== cardId; }).reduce((n, l) => n + l.amountCents, 0);
  return cents > 0 ? `$${(cents / 100).toFixed(2)} of cash back linked to this order came from another card; the link was not changed.` : null;
}
