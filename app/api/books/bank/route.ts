import { withBooks } from '@/lib/books/api';
import { connectionStatus } from '@/lib/books/bank/service';
import { prisma } from '@/lib/db';
import { bankPickerCards } from '@/lib/cardPickers';
import { labeller } from '@/lib/books/bank/accountLabel';
import { effectiveInterest } from '@/lib/books/bank/interest';
import { loadInterestAccounts } from '@/lib/books/bank/interestLoad';
import { closedLast, leftoverCents, leftoverMessage, isPostClose } from '@/lib/books/bank/closed';

/** Connection status, accounts (with links) and the cards / ledger accounts they can link to. No secrets. */
export async function GET() {
  return withBooks(async userId => {
    const [status, accounts, cards, ledger, counts] = await Promise.all([
      connectionStatus(userId),
      prisma.bankAccount.findMany({ where: { userId }, orderBy: { name: 'asc' } }),
      bankPickerCards(userId),
      prisma.ledgerAccount.findMany({ where: { userId, active: true, type: { in: ['asset', 'liability'] } }, select: { id: true, code: true, name: true, type: true, business: true }, orderBy: { code: 'asc' } }),
      prisma.bankTransaction.groupBy({ by: ['bankAccountId', 'matchStatus'], where: { userId }, _count: true }),
    ]);
    // A card or ledger account whose bank account is closed is marked closed in the pickers (it still resolves for old links).
    const closedBy = (key: 'creditCardId' | 'ledgerAccountId', id: number) => accounts.find(a => a[key] === id && a.closedOn)?.closedOn ?? null;
    const closedAccts = accounts.filter(a => a.closedOn);
    const closedRows = closedAccts.length ? await prisma.bankTransaction.findMany({ where: { userId, bankAccountId: { in: closedAccts.map(a => a.id) } }, select: { bankAccountId: true, postedDate: true, amountCents: true, pending: true } }) : [];
    const closedInfo = (a: (typeof accounts)[number]) => {
      const rows = closedRows.filter(r => r.bankAccountId === a.id);
      const left = leftoverCents(a.balanceCents, a.balanceDate, rows, a.closedOn);
      return { leftoverCents: left, leftoverMessage: leftoverMessage(left), postCloseRows: rows.filter(r => isPostClose(a.closedOn, r.postedDate)).length, lastPostedDate: rows.filter(r => !r.pending).map(r => r.postedDate).sort().pop() ?? null };
    };
    const interest = await loadInterestAccounts(userId);
    const label = labeller(cards);
    const named = accounts.map(a => ({ a, label: label(a) })).sort((x, y) => x.label.localeCompare(y.label));
    return Response.json({
      ...status,
      accounts: closedLast(named.map(n => ({ ...n.a, label: n.label }))).map(a => ({
        id: a.id, name: a.label, bankName: a.name, orgName: a.orgName, kind: a.kind, last4: a.last4, currency: a.currency, provider: a.provider,
        creditCardId: a.creditCardId, ledgerAccountId: a.ledgerAccountId, business: (() => { const l = a.ledgerAccountId != null ? ledger.find(x => x.id === a.ledgerAccountId) : undefined; return l && l.type === 'asset' ? l.business : null; })(), // only an asset account has a business
        balanceCents: a.balanceCents, balanceDate: a.balanceDate, hidden: a.hidden, personal: a.personal, closedOn: a.closedOn, interestMode: a.interestMode, interestEffective: effectiveInterest(interest.get(a.id)!), ...(a.closedOn ? closedInfo(a) : {}),
        counts: Object.fromEntries(counts.filter(c => c.bankAccountId === a.id).map(c => [c.matchStatus, c._count])),
      })),
      cards: closedLast(cards.map(c => ({ ...c, closedOn: closedBy('creditCardId', c.id) }))),
      ledger: closedLast(ledger.map(l => ({ ...l, closedOn: closedBy('ledgerAccountId', l.id) }))),
    });
  });
}
