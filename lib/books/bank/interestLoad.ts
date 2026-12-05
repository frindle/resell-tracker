// Loads what planInterest needs for one user: the accounts with their setting, mapping and history.
import { prisma } from '../../db.ts';
import { isMapped } from '../bankPostings.ts';
import { historyOf, interestSide, isInterestMode, looksLikeSavings, type InterestAccount } from './interest.ts';

export async function loadInterestAccounts(userId: number, accountIds?: number[]): Promise<Map<number, InterestAccount>> {
  const accts = await prisma.bankAccount.findMany({ where: { userId, ...(accountIds ? { id: { in: accountIds } } : {}) }, select: { id: true, name: true, kind: true, creditCardId: true, ledgerAccountId: true, interestMode: true } });
  const ledgerIds = [...new Set(accts.map(a => a.ledgerAccountId).filter((x): x is number => x != null))];
  const ledger = ledgerIds.length ? await prisma.ledgerAccount.findMany({ where: { userId, id: { in: ledgerIds } }, select: { id: true, name: true } }) : [];
  const ledgerName = new Map(ledger.map(l => [l.id, l.name]));
  // The newest classified interest row of each account.
  const rows = await prisma.bankTransaction.findMany({
    where: { userId, bankAccountId: { in: accts.map(a => a.id) }, matchStatus: 'matched', links: { some: { kind: { in: ['interest', 'cost', 'personal'] } } } },
    orderBy: [{ postedDate: 'desc' }, { id: 'desc' }],
    select: { bankAccountId: true, amountCents: true, description: true, links: { select: { kind: true } } },
  });
  const byId = new Map(accts.map(a => [a.id, a]));
  const history = new Map<number, 'business' | 'personal'>();
  for (const r of rows) {
    const a = byId.get(r.bankAccountId);
    if (!a || history.has(a.id)) continue;
    if (!interestSide(r.description, r.amountCents, { savings: looksLikeSavings(a.name), card: a.creditCardId != null })) continue;
    const h = historyOf(r.links.map(l => l.kind));
    if (h) history.set(a.id, h);
  }
  return new Map(accts.map(a => [a.id, {
    id: a.id, name: a.name, card: a.creditCardId != null, mapped: isMapped(a),
    personalLedger: /personal/i.test(ledgerName.get(a.ledgerAccountId ?? -1) ?? ''),
    stored: isInterestMode(a.interestMode) ? a.interestMode : null,
    history: history.get(a.id) ?? null,
  }]));
}
