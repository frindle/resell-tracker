// DB glue for deposit shortfalls, payee aliases and the Darkbloom view (Books P3 step 3c). Prisma only: the lock gate
// imports this, so it must not pull in the books service.
import { prisma } from '../../db';
import { payeeToken, genericPayee } from '../match.ts';
import { openDepositShortfalls, openOrderShortfalls, type DepositShortfall, type PayoutLink } from '../payoutReview.ts';
import { cents } from '../money.ts';
import { depositGraceOver, endOfLaDay } from '../../depositGrace.ts';
import { lastDayOfMonth } from '../dates.ts';

/**
 * Remember which buyer an ACH / direct deposit payer name belongs to. Generic channels (Zelle, PayPal, checks...) are never
 * learned. A name accepted for a second buyer becomes shared (buyerId null) and stops narrowing until the user deletes it.
 */
export async function learnAlias(userId: number, description: string, buyerId: number | null | undefined) {
  const token = genericPayee(description) ? '' : payeeToken(description);
  if (!token || buyerId == null) return;
  const had = await prisma.payeeAlias.findUnique({ where: { userId_token: { userId, token } } });
  if (!had) await prisma.payeeAlias.create({ data: { userId, buyerId, token } });
  else if (had.buyerId !== null && had.buyerId !== buyerId) await prisma.payeeAlias.update({ where: { id: had.id }, data: { buyerId: null } });
}

/** The user ties a payer name to a buyer (or to none): unlike learnAlias it overrides what was learned. Returns the token, '' if none. */
export async function setAlias(userId: number, description: string, buyerId: number | null): Promise<string> {
  const token = genericPayee(description) ? '' : payeeToken(description);
  if (!token) return '';
  await prisma.payeeAlias.upsert({ where: { userId_token: { userId, token } }, create: { userId, buyerId, token }, update: { buyerId } });
  return token;
}

/** token -> buyer id for the names that narrow (shared names are left out). */
export async function loadAliases(userId: number): Promise<Map<string, number>> {
  return new Map((await prisma.payeeAlias.findMany({ where: { userId, buyerId: { not: null } } })).map(a => [a.token, a.buyerId!]));
}

/** The learned payer names for the Payers tab, with buyer names. */
export async function listAliases(userId: number) {
  const rows = await prisma.payeeAlias.findMany({ where: { userId }, orderBy: { token: 'asc' } });
  const ids = [...new Set(rows.map(r => r.buyerId).filter((b): b is number => b != null))];
  const names = new Map((await prisma.buyer.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })).map(b => [b.id, b.name]));
  return rows.map(r => ({ id: r.id, token: r.token, buyerId: r.buyerId, buyer: r.buyerId != null ? names.get(r.buyerId) ?? null : null, shared: r.buyerId == null, createdAt: r.createdAt }));
}

export type OpenShortfall = DepositShortfall & { postedDate: string; description: string; amountCents: number; matchedBy: string };

type LinkRow = { txnId: number; kind: string; refId: number; amountCents: number; note: string | null; matchedBy: string };

/**
 * The payout / shortfall links (one user's, or everyone's), what each linked order is owed by deposit (the group-paid figure,
 * else the sale price), and which orders are still inside the 2-business-day grace after the group paid (lib/depositGrace.ts):
 * nothing may call those short yet. The group's paid time is the latest of bgPaidAt and its stored payments' paid days.
 */
async function loadLinksAndOwed(now: Date, userId?: number): Promise<{ rows: LinkRow[]; links: PayoutLink[]; owed: Map<number, number>; pending: Set<number> }> {
  const rows = await prisma.bankMatch.findMany({ where: { ...(userId != null ? { userId } : {}), kind: { in: ['payout', 'payout_shortfall'] } } });
  const links = rows.map(l => ({ txnId: l.txnId, kind: l.kind, refId: l.refId, amountCents: l.amountCents, note: l.note }));
  const ids = [...new Set(links.map(l => l.refId))];
  const orders = ids.length ? await prisma.order.findMany({ where: { id: { in: ids } }, select: { id: true, salePrice: true, bgPaidAmount: true, bgPaidAt: true } }) : [];
  const paidRows = ids.length ? await prisma.groupPaymentOrder.findMany({ where: { orderId: { in: ids } }, select: { orderId: true, payment: { select: { paidDate: true } } } }) : [];
  const owed = new Map<number, number>(), pending = new Set<number>();
  const latest = new Map<number, number>(); // ms the group last paid the order
  const bump = (id: number, ms: number) => { if (Number.isFinite(ms) && ms > (latest.get(id) ?? 0)) latest.set(id, ms); };
  for (const r of paidRows) bump(r.orderId, endOfLaDay(r.payment.paidDate)); // an LA paid day alone: the clock starts when that day ends
  for (const o of orders) {
    const v = o.bgPaidAmount ?? o.salePrice;
    if (v != null) owed.set(o.id, cents(v));
    if (o.bgPaidAt) bump(o.id, o.bgPaidAt.getTime());
  }
  for (const [id, ms] of latest) if (!depositGraceOver(new Date(ms), now)) pending.add(id);
  return { rows, links, owed, pending };
}

/** order id -> cents still short across all its deposits (the digest's deposit_short). Orders inside the grace are left out. */
export async function loadOpenOrderShortfalls(userId?: number, now = new Date()): Promise<Map<number, number>> {
  const { links, owed, pending } = await loadLinksAndOwed(now, userId);
  const open = openOrderShortfalls(links, owed);
  for (const id of pending) open.delete(id);
  return open;
}

/** What one deposit is short per order, for classifying it: its own earlier choice is set aside so the amounts are the open ones. */
export async function loadDepositShortfall(userId: number, txnId: number): Promise<DepositShortfall | undefined> {
  const { links, owed } = await loadLinksAndOwed(new Date(), userId);
  const without = links.filter(l => !(l.kind === 'payout_shortfall' && l.txnId === txnId));
  return openDepositShortfalls(without, owed).find(d => d.txnId === txnId);
}

/** Deposits with an unclassified shortfall, optionally only those dated in `month` (YYYY-MM). */
export async function listOpenShortfalls(userId: number, month?: string): Promise<OpenShortfall[]> {
  const { rows: rowsAll, links, owed, pending } = await loadLinksAndOwed(new Date(), userId);
  const open = openDepositShortfalls(links, owed, { exclude: pending });
  if (open.length === 0) return [];
  const rows = await prisma.bankTransaction.findMany({
    where: { userId, id: { in: open.map(o => o.txnId) }, ...(month ? { postedDate: { gte: `${month}-01`, lte: lastDayOfMonth(month) } } : {}) },
  });
  const by = new Map(rows.map(r => [r.id, r]));
  const by2 = new Map(rowsAll.filter(l => l.kind === 'payout').map(l => [l.txnId, l.matchedBy]));
  return open.filter(o => by.has(o.txnId)).map(o => ({ ...o, postedDate: by.get(o.txnId)!.postedDate, description: by.get(o.txnId)!.description, amountCents: by.get(o.txnId)!.amountCents, matchedBy: by2.get(o.txnId) ?? 'user' }));
}

export type DarkbloomMonth = { month: string; earnedCents: number; receivedCents: number; pieces: number; owedCents: number };

/**
 * Darkbloom balance (1500) against payouts received, by month. Earned: what the tally and the opening put on 1500 (everything
 * but bank rows). Received: `darkbloom` links on posted rows. Owed: running earned less received, i.e. the 1500 balance.
 */
export async function darkbloomView(userId: number, goLive: string): Promise<{ months: DarkbloomMonth[]; balanceCents: number }> {
  const acct = await prisma.ledgerAccount.findFirst({ where: { userId, systemKey: 'darkbloom_balance' }, select: { id: true } });
  const earned = new Map<string, number>(), received = new Map<string, number>(), pieces = new Map<string, number>();
  if (acct) {
    const lines = await prisma.journalLine.findMany({ where: { accountId: acct.id, entry: { userId, NOT: { source: 'bank' } } }, select: { amountCents: true, entry: { select: { date: true } } } });
    for (const l of lines) { const m = l.entry.date.slice(0, 7); earned.set(m, (earned.get(m) ?? 0) + l.amountCents); }
  }
  const links = await prisma.bankMatch.findMany({ where: { userId, kind: 'darkbloom' }, include: { txn: { select: { postedDate: true, pending: true } } } });
  for (const l of links) {
    if (l.txn.pending || l.txn.postedDate < goLive) continue;
    const m = l.txn.postedDate.slice(0, 7);
    received.set(m, (received.get(m) ?? 0) + l.amountCents);
    pieces.set(m, (pieces.get(m) ?? 0) + 1);
  }
  const keys = [...new Set([...earned.keys(), ...received.keys()])].sort();
  let run = 0;
  const months = keys.map(month => {
    const e = earned.get(month) ?? 0, r = received.get(month) ?? 0;
    run += e - r;
    return { month, earnedCents: e, receivedCents: r, pieces: pieces.get(month) ?? 0, owedCents: run };
  });
  return { months, balanceCents: run };
}
