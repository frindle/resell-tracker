// An order's bank history: every bank row linked to the order (its charges, a personal or Darkbloom link of a blocked
// order, the sale's payout, cashback, a return's refund) and the open rows that suggest it. Shown on the order page.
import { prisma } from '../../db';
import { addDays, laDay } from '../dates.ts';
import { labeller } from './accountLabel.ts';
import { LINK_LABEL, ORDER_LINK_KINDS, historyTotals, orderIdsOf, type HistoryRow, type OrderBankHistory, type SuggestedRow } from './orderLinks.ts';

// Charges offered for linking by hand: how many days around the order, and how many.
const NEAR = { before: 3, after: 60, take: 10 };

// Who made a match: a rule, an auto match or the user.
const byText = (m: string) => (m.startsWith('rule:') ? `rule #${m.slice(5)}` : m.startsWith('auto:') ? 'auto' : null);

/** The bank rows linked to an order (oldest first) and the open rows that suggest it. Rows of other users never show. */
export async function loadOrderBankHistory(userId: number, orderId: number): Promise<OrderBankHistory> {
  const returnIds = (await prisma.orderReturn.findMany({ where: { orderId, order: { userId } }, select: { id: true } })).map(r => r.id);
  const account = { select: { name: true, last4: true, creditCardId: true } };
  const order = await prisma.order.findFirst({ where: { id: orderId, userId }, select: { orderDate: true, cost: true, cancelled: true } });
  const day = order && laDay(order.orderDate);
  const [matches, open, cards, near] = await Promise.all([
    prisma.bankMatch.findMany({
      where: { userId, OR: [{ kind: { in: ORDER_LINK_KINDS }, refId: orderId }, ...(returnIds.length ? [{ kind: 'order_refund', refId: { in: returnIds } }] : [])] },
      include: { txn: { include: { account, _count: { select: { links: true } } } } },
      orderBy: { id: 'asc' },
    }),
    // A text prefilter on the id, then the suggestion is read to be sure it names this order.
    prisma.bankTransaction.findMany({
      where: { userId, matchStatus: 'suggested', suggestion: { contains: String(orderId) } },
      include: { account }, orderBy: [{ postedDate: 'asc' }, { id: 'asc' }], take: 200,
    }),
    prisma.creditCard.findMany({ where: { userId }, select: { id: true, name: true, last4: true } }),
    order && day && !order.cancelled ? prisma.bankTransaction.findMany({
      where: { userId, matchStatus: { in: ['unmatched', 'suggested'] }, pending: false, amountCents: { lt: 0 }, postedDate: { gte: addDays(day, -NEAR.before), lte: addDays(day, NEAR.after) }, account: { hidden: false } },
      include: { account },
    }) : [],
  ]);
  const label = labeller(cards);
  const byTxn = new Map<number, HistoryRow>();
  for (const m of matches) {
    const t = m.txn;
    let row = byTxn.get(t.id);
    if (!row) byTxn.set(t.id, row = { txnId: t.id, postedDate: t.postedDate, account: label(t.account), description: t.description, txnCents: t.amountCents, pending: t.pending, links: [], undoable: t._count.links === 1 && m.kind === 'order_charge' });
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
  const costCents = Math.round((order?.cost ?? 0) * 100), off = (t: { amountCents: number }) => Math.abs(-t.amountCents - costCents);
  const named = new Set(suggested.map(r => r.txnId));
  const candidates = near.filter(t => !named.has(t.id)).sort((a, b) => off(a) - off(b) || a.postedDate.localeCompare(b.postedDate) || a.id - b.id).slice(0, NEAR.take)
    .map(t => ({ txnId: t.id, postedDate: t.postedDate, account: label(t.account), description: t.description, txnCents: t.amountCents, pending: t.pending }));
  return { linked, suggested, candidates, totals: historyTotals(linked) };
}
