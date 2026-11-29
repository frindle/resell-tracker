// An order's bank history: every bank row linked to the order (its charges, a personal or Darkbloom link of a blocked
// order, the sale's payout, cashback, a return's refund) and the open rows that suggest it. Shown on the order page.
import { prisma } from '../../db';
import { labeller } from './accountLabel.ts';
import { LINK_LABEL, ORDER_LINK_KINDS, historyTotals, orderIdsOf, type HistoryRow, type OrderBankHistory, type SuggestedRow } from './orderLinks.ts';

// Who made a match: a rule, an auto match or the user.
const byText = (m: string) => (m.startsWith('rule:') ? `rule #${m.slice(5)}` : m.startsWith('auto:') ? 'auto' : null);

/** The bank rows linked to an order (oldest first) and the open rows that suggest it. Rows of other users never show. */
export async function loadOrderBankHistory(userId: number, orderId: number): Promise<OrderBankHistory> {
  const returnIds = (await prisma.orderReturn.findMany({ where: { orderId, order: { userId } }, select: { id: true } })).map(r => r.id);
  const account = { select: { name: true, last4: true, creditCardId: true } };
  const [matches, open, cards] = await Promise.all([
    prisma.bankMatch.findMany({
      where: { userId, OR: [{ kind: { in: ORDER_LINK_KINDS }, refId: orderId }, ...(returnIds.length ? [{ kind: 'order_refund', refId: { in: returnIds } }] : [])] },
      include: { txn: { include: { account } } },
      orderBy: { id: 'asc' },
    }),
    // A text prefilter on the id, then the suggestion is read to be sure it names this order.
    prisma.bankTransaction.findMany({
      where: { userId, matchStatus: 'suggested', suggestion: { contains: String(orderId) } },
      include: { account }, orderBy: [{ postedDate: 'asc' }, { id: 'asc' }], take: 200,
    }),
    prisma.creditCard.findMany({ where: { userId }, select: { id: true, name: true, last4: true } }),
  ]);
  const label = labeller(cards);
  const byTxn = new Map<number, HistoryRow>();
  for (const m of matches) {
    const t = m.txn;
    let row = byTxn.get(t.id);
    if (!row) byTxn.set(t.id, row = { txnId: t.id, postedDate: t.postedDate, account: label(t.account), description: t.description, txnCents: t.amountCents, pending: t.pending, links: [] });
    row.links.push({ kind: m.kind, label: LINK_LABEL[m.kind] ?? m.kind, cents: m.amountCents, note: m.note, by: byText(m.matchedBy), returnId: m.kind === 'order_refund' ? m.refId : null });
  }
  const linked = [...byTxn.values()].sort((a, b) => a.postedDate.localeCompare(b.postedDate) || a.txnId - b.txnId);
  const suggested: SuggestedRow[] = [];
  for (const t of open) {
    let sg: { kind?: string } | null = null;
    try { sg = t.suggestion ? JSON.parse(t.suggestion) : null; } catch { sg = null; }
    if (!sg || !orderIdsOf(sg, []).includes(orderId)) continue;
    suggested.push({ txnId: t.id, postedDate: t.postedDate, account: label(t.account), description: t.description, txnCents: t.amountCents, pending: t.pending, kind: String(sg.kind ?? '') });
  }
  return { linked, suggested, totals: historyTotals(linked) };
}
