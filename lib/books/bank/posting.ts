// DB glue for bank-row postings (source `bank:`) and for the reconcile grid and lock gate.
// Everything posts through applyDesired, so a second run changes nothing, an undone link reverses its entry,
// and a link in a locked month is redated by postEntry (redateForLocks).
import { prisma, getSetting } from '../../db';
import { orderDay } from '../../formatOrderDate.ts';
import { PrismaStore } from '../prismaStore.ts';
import type { BooksStore } from '../types.ts';
import { applyDesired, type ReconcileResult } from '../reconcile.ts';
import { desiredBankEntries, accountRef, type BankAcctForBooks } from '../bankPostings.ts';
import { reconcileMonth, recOk, type RecResult, type RecPurchase, type RecTransferLeg, type RecCancelled } from '../bankReconcile.ts';
import { CANCEL_REFUND_KINDS, returnOrderIds } from './cancelRefundLoad.ts';
import { lastDayOfMonth } from '../dates.ts';
import { cents } from '../money.ts';
import { checkDueForMonth } from './closed.ts';
import { labeller } from './accountLabel.ts';
import { listOpenShortfalls, type OpenShortfall } from './payouts.ts';

export async function bankPostingEnabled(userId: number): Promise<boolean> {
  return (await getSetting(userId, 'accounting.bankPosting'))?.value === 'true';
}

/** `store` and `skipAccounts` (bank accounts whose rows are left out) are for the 2026 view; the live books pass neither. */
export async function reconcileBankRows(userId: number, goLive: string, now: Date, opts: { store?: BooksStore; skipAccounts?: ReadonlySet<number> } = {}): Promise<ReconcileResult> {
  const links = await prisma.bankMatch.findMany({ where: { userId } });
  const txnIds = [...new Set(links.map(l => l.txnId))];
  const partnerIds = links.filter(l => l.kind === 'transfer').map(l => l.refId);
  const [rows, bankAccounts, orders, ledgers] = await Promise.all([
    prisma.bankTransaction.findMany({ where: { userId, id: { in: [...new Set([...txnIds, ...partnerIds])] } } }),
    prisma.bankAccount.findMany({ where: { userId }, select: { id: true, creditCardId: true, ledgerAccountId: true } }),
    prisma.order.findMany({ where: { userId, id: { in: [...new Set(links.filter(l => l.kind === 'order_charge' || l.kind === 'order_cancel_refund').map(l => l.refId))] } }, select: { id: true, orderDate: true } }),
    prisma.ledgerAccount.findMany({ where: { userId, type: 'asset' }, select: { id: true, business: true } }),
  ]);
  // A bank account's business is its mapped ledger account's business (set on the Accounts table).
  const bizOf = new Map(ledgers.map(l => [l.id, l.business]));
  const accounts: BankAcctForBooks[] = bankAccounts.map(a => ({ ...a, business: a.ledgerAccountId != null ? bizOf.get(a.ledgerAccountId) ?? null : null }));
  const commissionIds = [...new Set(links.filter(l => l.kind === 'commission').map(l => l.refId))];
  const commissions = commissionIds.length ? await prisma.orderCommission.findMany({ where: { userId, id: { in: commissionIds } }, select: { id: true, date: true } }) : [];
  const desired = desiredBankEntries({
    rows: rows.filter(r => !opts.skipAccounts?.has(r.bankAccountId)).map(r => ({ id: r.id, accountId: r.bankAccountId, postedDate: r.postedDate, amountCents: r.amountCents, pending: r.pending, description: r.description })),
    links: links.map(l => ({ txnId: l.txnId, kind: l.kind, refId: l.refId, amountCents: l.amountCents, note: l.note })),
    accounts,
    orderDays: new Map(orders.map(o => [o.id, orderDay(o.orderDate)])),
    goLive,
    commissionDays: new Map(commissions.map(c => [c.id, c.date])),
  });
  return applyDesired(opts.store ?? new PrismaStore(), userId, desired, { prefix: 'bank:' }, now);
}

/** order id -> sum of its `order_charge` link amounts (cents). */
export async function orderChargeTotals(userId: number): Promise<Map<number, number>> {
  const rows = await prisma.bankMatch.groupBy({ by: ['refId'], where: { userId, kind: 'order_charge' }, _sum: { amountCents: true } });
  return new Map(rows.map(r => [r.refId, r._sum.amountCents ?? 0]));
}

// ---- reconcile grid ----

export type RecAccount = RecResult & { accountName: string; kind: string; openRows: number };

export async function reconcileGrid(userId: number, month: string, goLive: string): Promise<RecAccount[]> {
  const monthEnd = lastDayOfMonth(month);
  const [accts, posting, cards] = await Promise.all([
    prisma.bankAccount.findMany({ where: { userId }, include: { balances: true } }),
    bankPostingEnabled(userId),
    prisma.creditCard.findMany({ where: { userId }, select: { id: true, name: true, last4: true } }),
  ]);
  const label = labeller(cards);
  // A closed account has nothing to reconcile in the months after it closed.
  const mapped = accts.filter(a => accountRef(a as BankAcctForBooks) != null && checkDueForMonth(a.closedOn, month));
  const out: RecAccount[] = [];
  for (const a of mapped) {
    const rows = await prisma.bankTransaction.findMany({ where: { userId, bankAccountId: a.id } });
    let ledgerId = a.ledgerAccountId;
    if (a.creditCardId != null) {
      const la = await prisma.ledgerAccount.findFirst({ where: { userId, systemKey: `card:${a.creditCardId}` }, select: { id: true } });
      ledgerId = la?.id ?? null;
    }
    const agg = ledgerId == null ? null : await prisma.journalLine.aggregate({ _sum: { amountCents: true }, where: { accountId: ledgerId, entry: { userId, date: { lte: monthEnd } } } });
    const booksCents = agg?._sum.amountCents ?? 0;

    const links = await prisma.bankMatch.findMany({ where: { userId, txnId: { in: rows.map(r => r.id) } } });
    const rowById = new Map(rows.map(r => [r.id, r]));
    let purchases: RecPurchase[] = [];
    if (a.creditCardId != null) {
      const orders = await prisma.order.findMany({ where: { userId, cardId: a.creditCardId, cancelled: false } });
      purchases = orders.map(o => ({ orderId: o.id, day: orderDay(o.orderDate), purchaseCents: cents((o.cost ?? 0) + (o.shippingCost ?? 0) + (o.insuranceCost ?? 0)), charges: [] as RecPurchase['charges'] }))
        .filter(p => p.day >= goLive);
      const byOrder = new Map(purchases.map(p => [p.orderId, p]));
      for (const l of links) {
        if (l.kind !== 'order_charge') continue;
        const p = byOrder.get(l.refId); const r = rowById.get(l.txnId);
        if (p && r) p.charges.push({ postedDate: r.postedDate, cents: l.amountCents });
      }
    }
    const cancelled: RecCancelled[] = [];
    if (a.creditCardId != null) {
      // Refunds count from every account on the same card (the matcher links them that way), and as any credit link to the order:
      // order_cancel_refund, darkbloom_cost_refund, or an old order_refund (its refId is a return of the order).
      const sibs = accts.filter(x => x.creditCardId === a.creditCardId).map(x => x.id);
      const sibRows = new Map((await prisma.bankTransaction.findMany({ where: { userId, bankAccountId: { in: sibs } }, select: { id: true, postedDate: true } })).map(r => [r.id, r]));
      const credits = await prisma.bankMatch.findMany({ where: { userId, txnId: { in: [...sibRows.keys()] }, kind: { in: [...CANCEL_REFUND_KINDS, 'order_refund'] } } });
      const retOrder = await returnOrderIds(userId, [...new Set(links.filter(l => l.kind === 'order_charge').map(l => l.refId))]);
      const refundsOf = credits.map(l => ({ orderId: l.kind === 'order_refund' ? retOrder.get(l.refId) : l.refId, postedDate: sibRows.get(l.txnId)?.postedDate, cents: l.amountCents }));
      const ids = [...new Set([...links.filter(l => l.kind === 'order_charge').map(l => l.refId), ...refundsOf.flatMap(r => r.orderId != null ? [r.orderId] : [])])];
      const orders = ids.length ? await prisma.order.findMany({ where: { userId, id: { in: ids }, cancelled: true }, select: { id: true, orderDate: true } }) : [];
      for (const o of orders) {
        const charges = links.filter(l => l.kind === 'order_charge' && l.refId === o.id).flatMap(l => { const r = rowById.get(l.txnId); return r ? [{ postedDate: r.postedDate, cents: l.amountCents }] : []; });
        const refunds = refundsOf.filter(r => r.orderId === o.id && r.postedDate != null).map(r => ({ postedDate: r.postedDate!, cents: r.cents }));
        cancelled.push({ orderId: o.id, day: orderDay(o.orderDate), charges, refunds });
      }
    }
    const transfers: RecTransferLeg[] = [];
    if (posting) {
      for (const l of links) {
        if (l.kind !== 'transfer') continue;
        const mine = rowById.get(l.txnId);
        const other = await prisma.bankTransaction.findFirst({ where: { id: l.refId, userId }, select: { postedDate: true } });
        if (mine && other) transfers.push({ txnId: mine.id, postedDate: mine.postedDate, amountCents: mine.amountCents, partnerPostedDate: other.postedDate });
      }
    }
    const rec = reconcileMonth({
      accountId: a.id, month, monthEnd, goLive,
      statements: a.balances.map(b => ({ date: b.date, balanceCents: b.balanceCents, source: b.source })),
      rows: rows.map(r => ({ id: r.id, postedDate: r.postedDate, amountCents: r.amountCents, pending: r.pending, matchStatus: r.matchStatus, description: r.description })),
      booksCents, purchases, transfers, cancelled,
    });
    const openRows = rec.items.filter(i => i.kind === 'open_row').length;
    out.push({ ...rec, accountName: label(a), kind: a.kind, openRows });
  }
  return out;
}

export type LockGate = { month: string; ok: boolean; problems: { accountId: number; accountName: string; status: string; unexplainedCents: number | null; openRows: number }[]; shortfalls: OpenShortfall[]; skipped?: string };

/**
 * Every mapped account must tie (or be fully explained) with no open rows in the month. No deposit dated in the month may have an unclassified shortfall.
 * With bank posting off the books hold no transfers or card payments, so no account could tie: the gate is skipped.
 */
export async function lockGate(userId: number, month: string, goLive: string): Promise<LockGate> {
  if (!(await bankPostingEnabled(userId))) return { month, ok: true, problems: [], shortfalls: [], skipped: 'bank posting is off' };
  const grid = await reconcileGrid(userId, month, goLive);
  const problems = grid
    .filter(r => !recOk(r.status) || r.openRows > 0)
    .map(r => ({ accountId: r.accountId, accountName: r.accountName, status: r.status, unexplainedCents: r.unexplainedCents, openRows: r.openRows }));
  const shortfalls = await listOpenShortfalls(userId, month);
  return { month, ok: problems.length === 0 && shortfalls.length === 0, problems, shortfalls };
}

export type LockResult = { ok: true; forced: boolean } | { ok: false; gate: LockGate };

/**
 * Lock a month. A month that passes the gate locks normally. One that does not is refused with the gate unless `force`
 * is true and `reason` is non-empty; then it locks and an audit row ('lock_anyway') records the reason and what was open.
 */
export async function lockMonth(userId: number, month: string, goLive: string, opts: { force?: boolean; reason?: string } = {}): Promise<LockResult> {
  // The opening entry is dated the day before go-live; a lock there would push a re-saved opening into go-live's month.
  if (month < goLive.slice(0, 7)) return { ok: false, gate: { month, ok: false, problems: [], shortfalls: [], skipped: 'months before go-live stay open (the opening entry lives there)' } };
  const gate = await lockGate(userId, month, goLive);
  const why = (opts.reason ?? '').trim();
  const upsert = prisma.periodLock.upsert({ where: { userId_month: { userId, month } }, create: { userId, month }, update: {} });
  if (gate.ok) {
    await prisma.$transaction([upsert, prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'lock', entity: 'PeriodLock', entityId: month } })]);
    return { ok: true, forced: false };
  }
  if (opts.force !== true || !why) return { ok: false, gate };
  await prisma.$transaction([
    upsert,
    prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'lock_anyway', entity: 'PeriodLock', entityId: month, after: JSON.stringify({ reason: why, problems: gate.problems, shortfalls: gate.shortfalls }) } }),
  ]);
  return { ok: true, forced: true };
}
