// DB glue for cardPayments.ts: loads what the pure suggester needs.
import { prisma } from '../../db';
import { suggestCardPayments, cardSideOfPayments, type CpRow, type CardPaymentPick, type CpLearned, type CpLinked } from './cardPayments.ts';

/** `cardLastFours`: every number of each card by card id (a debit naming another card's is never that card's payment). */
export async function loadCardPaymentPicks(userId: number, candidates: CpRow[], cardLastFours?: Map<number, Set<string>>): Promise<Map<number, CardPaymentPick>> {
  if (!candidates.length) return new Map();
  const [accts, cards] = await Promise.all([
    prisma.bankAccount.findMany({ where: { userId }, select: { id: true, name: true, creditCardId: true, last4: true } }),
    prisma.creditCard.findMany({ where: { userId }, select: { id: true, name: true } }),
  ]);
  const cardAccts = accts.filter(a => a.creditCardId != null);
  if (!cardAccts.length) return new Map();
  const cardName = new Map(cards.map(c => [c.id, c.name]));
  const cardRows = await prisma.bankTransaction.findMany({ where: { userId, bankAccountId: { in: cardAccts.map(a => a.id) } }, select: { bankAccountId: true, postedDate: true, amountCents: true, pending: true, matchStatus: true } });
  // What the user taught: a debit linked by hand (or by a rule) as a transfer to a credit on a card account. Only hand links
  // teach an auto-accept (learnedRules).
  const taught = await prisma.bankMatch.findMany({ where: { userId, kind: 'transfer', OR: [{ matchedBy: 'user' }, { matchedBy: { startsWith: 'rule:' } }] }, select: { txnId: true, refId: true, matchedBy: true } });
  const ids = [...new Set(taught.flatMap(l => [l.txnId, l.refId]))];
  const rows = ids.length ? await prisma.bankTransaction.findMany({ where: { userId, id: { in: ids } }, select: { id: true, amountCents: true, description: true, bankAccountId: true } }) : [];
  const byId = new Map(rows.map(r => [r.id, r]));
  const cardIds = new Set(cardAccts.map(a => a.id));
  const learned: CpLearned[] = [];
  for (const l of taught) {
    const d = byId.get(l.txnId), c = byId.get(l.refId);
    if (d && c && d.amountCents < 0 && c.amountCents > 0 && cardIds.has(c.bankAccountId) && !cardIds.has(d.bankAccountId)) learned.push({ description: d.description, cardAccountId: c.bankAccountId, accountId: d.bankAccountId, byHand: l.matchedBy === 'user', id: d.id });
  }
  return suggestCardPayments({
    rows: candidates,
    accounts: accts.map(a => ({ id: a.id, creditCardId: a.creditCardId, last4: a.last4, names: [a.name, a.creditCardId != null ? cardName.get(a.creditCardId) ?? '' : ''] })),
    cardRows: cardRows.map(r => ({ accountId: r.bankAccountId, postedDate: r.postedDate, amountCents: r.amountCents, open: (r.matchStatus === 'unmatched' || r.matchStatus === 'suggested') })),
    learned,
    cardLastFours,
  });
}

/** Open credits on a card account that look like the card side of a debit already linked as a card payment: credit id -> that debit's id. */
export async function loadCardSideFlags(userId: number, credits: CpRow[]): Promise<Map<number, number>> {
  if (!credits.length) return new Map();
  const links = await prisma.bankMatch.findMany({ where: { userId, kind: 'card_payment' }, select: { txnId: true, refId: true } });
  if (!links.length) return new Map();
  const debits = await prisma.bankTransaction.findMany({ where: { userId, id: { in: links.map(l => l.txnId) } }, select: { id: true, postedDate: true, amountCents: true } });
  const byId = new Map(debits.map(d => [d.id, d]));
  const linked: CpLinked[] = [];
  for (const l of links) { const d = byId.get(l.txnId); if (d && d.amountCents < 0) linked.push({ id: d.id, cardAccountId: l.refId, postedDate: d.postedDate, amountCents: -d.amountCents }); }
  const accts = await prisma.bankAccount.findMany({ where: { userId }, select: { id: true, creditCardId: true } });
  return cardSideOfPayments(credits, linked, accts);
}
