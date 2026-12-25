// DB glue for cardPayments.ts: loads what the pure suggester needs.
import { prisma } from '../../db';
import { suggestCardPayments, cardSideOfPayments, type CpRow, type CardPaymentPick, type CpLearned, type CpLinked } from './cardPayments.ts';

/**
 * Every link of a bank debit (any account, amount below 0) made by hand (matchedBy "user") or by one of the owner's rules
 * ("rule:<id>"), of every kind, with where it went: a transfer to its other row's account (and that row's text), a card payment
 * to its card account (refId), anything else (Personal, a cost, an order, ignored...) to no account. Auto links ("auto:...") and
 * ingest duplicates ("dedupe") never count, nor a row ignored as a duplicate of another (it went nowhere of its own). The one
 * source of what the owner taught: transferAutoPicks, cardPaymentPicks and suggestCardPayments all read it.
 */
export type DebitLink = { debitId: number; debitAccountId: number; debitDesc: string; kind: string; toAccountId: number | null; creditDesc: string; byHand: boolean };
export async function loadDebitLinks(userId: number): Promise<DebitLink[]> {
  const links = await prisma.bankMatch.findMany({
    where: { userId, OR: [{ matchedBy: 'user' }, { matchedBy: { startsWith: 'rule:' } }], txn: { amountCents: { lt: 0 } } },
    select: { kind: true, refId: true, matchedBy: true, note: true, txn: { select: { id: true, bankAccountId: true, description: true } } },
    orderBy: { id: 'asc' },
  });
  const partnerIds = [...new Set(links.filter(l => l.kind === 'transfer').map(l => l.refId))];
  const partners = new Map((partnerIds.length ? await prisma.bankTransaction.findMany({ where: { userId, id: { in: partnerIds } }, select: { id: true, bankAccountId: true, description: true } }) : []).map(r => [r.id, r]));
  const out: DebitLink[] = [];
  for (const l of links) {
    if (l.kind === 'ignore' && (l.note ?? '').startsWith('duplicate')) continue;
    let toAccountId: number | null = null, creditDesc = '';
    if (l.kind === 'transfer') {
      const c = partners.get(l.refId);
      if (!c) continue;
      toAccountId = c.bankAccountId; creditDesc = c.description;
    } else if (l.kind === 'card_payment') toAccountId = l.refId;
    out.push({ debitId: l.txn.id, debitAccountId: l.txn.bankAccountId, debitDesc: l.txn.description, kind: l.kind, toAccountId, creditDesc, byHand: l.matchedBy === 'user' });
  }
  return out;
}

/**
 * `cardLastFours`: every number of each card by card id (a debit naming another card's is never that card's payment).
 * `links`: loadDebitLinks(userId), when the caller has it already.
 */
export async function loadCardPaymentPicks(userId: number, candidates: CpRow[], cardLastFours?: Map<number, Set<string>>, links?: DebitLink[]): Promise<Map<number, CardPaymentPick>> {
  if (!candidates.length) return new Map();
  const [accts, cards] = await Promise.all([
    prisma.bankAccount.findMany({ where: { userId }, select: { id: true, name: true, creditCardId: true, last4: true } }),
    prisma.creditCard.findMany({ where: { userId }, select: { id: true, name: true } }),
  ]);
  const cardAccts = accts.filter(a => a.creditCardId != null);
  if (!cardAccts.length) return new Map();
  const cardName = new Map(cards.map(c => [c.id, c.name]));
  const cardRows = await prisma.bankTransaction.findMany({ where: { userId, bankAccountId: { in: cardAccts.map(a => a.id) } }, select: { id: true, bankAccountId: true, postedDate: true, amountCents: true, pending: true, matchStatus: true } });
  const personal = new Set((await prisma.bankMatch.findMany({ where: { userId, kind: 'personal', refId: 0, txn: { bankAccountId: { in: cardAccts.map(a => a.id) }, amountCents: { gt: 0 } } }, select: { txnId: true } })).map(l => l.txnId));
  // What the owner taught: every hand or rule link of a debit, of any kind, wherever it went (see suggestCardPayments).
  const learned: CpLearned[] = (links ?? await loadDebitLinks(userId)).map(l => ({ description: l.debitDesc, cardAccountId: l.toAccountId, accountId: l.debitAccountId, byHand: l.byHand, id: l.debitId, kind: l.kind }));
  return suggestCardPayments({
    rows: candidates,
    accounts: accts.map(a => ({ id: a.id, creditCardId: a.creditCardId, last4: a.last4, names: [a.name, a.creditCardId != null ? cardName.get(a.creditCardId) ?? '' : ''] })),
    cardRows: cardRows.map(r => ({ accountId: r.bankAccountId, postedDate: r.postedDate, amountCents: r.amountCents, open: (r.matchStatus === 'unmatched' || r.matchStatus === 'suggested'), ...(personal.has(r.id) && { personalTxnId: r.id }) })),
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
