// Loads what the audit needs and runs it. Reads only: nothing here writes a link (dismissing is its own route).
import { prisma } from '../../db';
import { formatOrderDateIso, isDateOnlyOrderDate } from '../../formatOrderDate.ts';
import { laDay } from '../dates.ts';
import { cents } from '../money.ts';
import { costIsChargeTotal, type CardLastFours } from '../match.ts';
import { getGoLive, todayLA } from '../service.ts';
import { withTies } from '../cardTies.ts';
import { loadTies } from '../cardTiesLoad.ts';
import { loadGroupFindings } from './groupChecksLoad.ts';
import { GROUP_KIND } from '../../groupChecks.ts';
import { applyDismissals, auditCounts, auditLinks, type AuditCounts, type AuditInput, type Finding } from './audit.ts';

const orderDayOf = (d: Date) => (isDateOnlyOrderDate(d) ? formatOrderDateIso(d) : laDay(d));

export async function loadAuditInput(userId: number): Promise<AuditInput> {
  const [txns, links, accounts, orders, returns, cards, goLive, commissions] = await Promise.all([
    prisma.bankTransaction.findMany({ where: { userId }, select: { id: true, bankAccountId: true, postedDate: true, amountCents: true, description: true, matchStatus: true, pending: true } }),
    prisma.bankMatch.findMany({ where: { userId }, select: { txnId: true, kind: true, refId: true, amountCents: true, matchedBy: true } }),
    prisma.bankAccount.findMany({ where: { userId }, select: { id: true, name: true, last4: true, creditCardId: true, ledgerAccountId: true, hidden: true } }),
    prisma.order.findMany({
      where: { userId },
      include: { bfmrLinks: { select: { quantity: true } }, commitmentLinks: { select: { quantity: true } }, bigSkyLinks: { select: { quantity: true } } },
    }),
    prisma.orderReturn.findMany({ where: { order: { userId } }, select: { id: true, orderId: true, status: true, refundAmount: true, refundedAt: true } }),
    prisma.creditCard.findMany({ where: { userId }, select: { id: true, last4: true, lastFours: { select: { last4: true } } } }),
    getGoLive(userId),
    prisma.orderCommission.findMany({ where: { userId }, select: { id: true } }),
  ]);
  const cardLastFours: CardLastFours = new Map(cards.map(c => [c.id, new Set([...(c.last4 ? [c.last4] : []), ...c.lastFours.map(l => l.last4)])]));
  const ties = await loadTies(userId);
  const firsts = new Map<number, string>();
  for (const t of txns) { const f = firsts.get(t.bankAccountId); if (!f || t.postedDate < f) firsts.set(t.bankAccountId, t.postedDate); }
  const feedStart = new Map<number, string | null>();
  for (const [cardId, fours] of cardLastFours) {
    for (const a of accounts) {
      if (a.creditCardId !== cardId && !(a.last4 != null && fours.has(a.last4))) continue;
      const s = firsts.get(a.id) ?? null, cur = feedStart.get(cardId);
      feedStart.set(cardId, cur === undefined ? s : s === null ? cur : cur === null || s < cur ? s : cur);
    }
  }
  return {
    txns: txns.map(t => ({ id: t.id, accountId: t.bankAccountId, postedDate: t.postedDate, amountCents: t.amountCents, description: t.description, matchStatus: t.matchStatus, pending: t.pending })),
    links, accounts, commissionIds: new Set(commissions.map(c => c.id)), cardLastFours: withTies(cardLastFours, ties), feedStart, goLive, today: todayLA(),
    orders: orders.map(o => ({
      id: o.id, platform: o.platform, orderNumber: o.orderNumber, orderDate: formatOrderDateIso(o.orderDate), day: orderDayOf(o.orderDate), cardId: o.cardId,
      cost: o.cost, shippingCost: o.shippingCost, insuranceCost: o.insuranceCost, taxAmount: o.taxAmount, subtotalAmount: o.subtotalAmount,
      cancelled: o.cancelled, ignoredByRule: o.ignoredByRule, costIsTotal: costIsChargeTotal(o.platform, o.sourceUrl), item: o.itemDescription,
      units: [...o.bfmrLinks, ...o.commitmentLinks, ...o.bigSkyLinks].reduce((s, l) => s + l.quantity, 0),
    })),
    returns: returns.map(r => ({ id: r.id, orderId: r.orderId, status: r.status, refundCents: r.refundAmount == null ? 0 : cents(r.refundAmount), refundedDay: r.refundedAt ? laDay(r.refundedAt) : null })),
  };
}

export async function dismissedMap(userId: number): Promise<Map<string, string>> {
  const rows = await prisma.bankAuditDismissal.findMany({ where: { userId } });
  return new Map(rows.map(r => [r.key, r.fingerprint]));
}

/** Every open finding, with the dismissed ones left out. */
export async function openFindings(userId: number): Promise<{ input: AuditInput; all: Finding[]; findings: Finding[] }> {
  const input = await loadAuditInput(userId);
  // The group cross-checks (lib/groupChecks.ts) read what the group syncs stored; a failure there never hides the bank findings.
  const all = [...auditLinks(input), ...(await loadGroupFindings(userId).catch(e => { console.warn('[group-checks] failed:', String(e).slice(0, 160)); return []; }))];
  return { input, all, findings: applyDismissals(all, await dismissedMap(userId)) };
}

/** The bank audit's counts (the digest line): the group cross-checks are their own findings, not link problems. */
export async function auditCountsFor(userId: number): Promise<AuditCounts> {
  return auditCounts((await openFindings(userId)).findings.filter(f => f.kind !== GROUP_KIND));
}

/** Remember that the finding with `key` was reviewed, as it stands now. false when no such finding is open. */
export async function dismissFinding(userId: number, key: string): Promise<boolean> {
  const { all } = await openFindings(userId);
  const f = all.find(x => x.key === key);
  if (!f) return false;
  await prisma.bankAuditDismissal.upsert({ where: { userId_key: { userId, key } }, create: { userId, key, fingerprint: f.fingerprint }, update: { fingerprint: f.fingerprint } });
  return true;
}
