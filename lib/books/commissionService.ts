// Commissions owed on orders: create, edit, delete (unpaid only), list. Everything is scoped by userId and runs inside the
// per-user books lock, the same lock the bank link action takes, so a link and an edit cannot interleave.
// Not gated on the books being on: the commission counts against the order's profit either way. The ledger entry is posted
// (and the bank row re-posted) only when accounting is enabled.
import { prisma } from '../db';
import { exclusive } from './exclusive.ts';
import { booksEnabled, getGoLive, reconcileInner } from './service.ts';
import { laDay } from './dates.ts';
import { formatOrderDateIso, isDateOnlyOrderDate } from '../formatOrderDate.ts';
import { HttpError } from './bank/service.ts';
import { checkCommission, checkCommissionPatch, unpaidOnlyRefusal, payeeYearTotals, COMMISSION_KIND } from './commission.ts';

async function settle(userId: number) {
  if (await booksEnabled(userId)) await reconcileInner(userId, new Date());
}

/** The day an order counts for (the same day the books and analytics date it by). */
export const orderDay = (d: Date): string => (isDateOnlyOrderDate(d) ? formatOrderDateIso(d) : laDay(d));

async function isPaid(userId: number, id: number): Promise<boolean> {
  return (await prisma.bankMatch.count({ where: { userId, kind: COMMISSION_KIND, refId: id } })) > 0;
}

async function owned(userId: number, id: number) {
  const c = await prisma.orderCommission.findFirst({ where: { id, userId } });
  if (!c) throw new HttpError(404, 'commission not found');
  return c;
}

/**
 * date: the day the commission was earned. It defaults to the order's own day (not today), so the books expense lands in the
 * order's month, like analytics. A retried POST creates a second commission: there is no idempotency key (two commissions of the
 * same amount on one order are legitimate); the owner deletes the extra one while it is unpaid.
 */
export async function createCommission(userId: number, body: { orderId?: unknown; amountCents?: unknown; payee?: unknown; date?: unknown }) {
  const chk = checkCommission(body);
  if (!chk.ok) throw new HttpError(400, chk.error);
  if (typeof body.orderId !== 'number' || !Number.isInteger(body.orderId) || body.orderId <= 0) throw new HttpError(400, 'orderId must be an order id');
  const orderId = body.orderId;
  return exclusive(userId, async () => {
    const order = await prisma.order.findFirst({ where: { id: orderId, userId }, select: { id: true, orderDate: true } });
    if (!order) throw new HttpError(404, 'order not found');
    const date = chk.date ?? orderDay(order.orderDate);
    const row = await prisma.orderCommission.create({ data: { userId, orderId, amountCents: chk.amountCents, payee: chk.payee, date } });
    await prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'create', entity: 'OrderCommission', entityId: String(row.id), after: JSON.stringify(row) } });
    await settle(userId);
    return row;
  });
}

export async function updateCommission(userId: number, id: number, body: { amountCents?: unknown; payee?: unknown; date?: unknown }) {
  const chk = checkCommissionPatch(body);
  if (!chk.ok) throw new HttpError(400, chk.error);
  return exclusive(userId, async () => {
    const before = await owned(userId, id);
    const why = unpaidOnlyRefusal(await isPaid(userId, id), 'edit');
    if (why) throw new HttpError(why.status, why.error);
    if (chk.date !== undefined && await booksEnabled(userId)) {
      // Moving across go-live would book or reverse the expense on a different day than the one it was posted for.
      const goLive = await getGoLive(userId);
      if ((before.date >= goLive) !== (chk.date >= goLive)) throw new HttpError(409, `go-live is ${goLive}; a commission cannot be moved across it (from ${before.date} to ${chk.date}); delete it and add a new one with the right date`);
    }
    const row = await prisma.orderCommission.update({ where: { id: before.id }, data: { ...(chk.amountCents !== undefined ? { amountCents: chk.amountCents } : {}), ...(chk.payee !== undefined ? { payee: chk.payee } : {}), ...(chk.date !== undefined ? { date: chk.date } : {}) } });
    await prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'update', entity: 'OrderCommission', entityId: String(id), before: JSON.stringify(before), after: JSON.stringify(row) } });
    await settle(userId);
    return row;
  });
}

export async function deleteCommission(userId: number, id: number) {
  return exclusive(userId, async () => {
    const before = await owned(userId, id);
    const why = unpaidOnlyRefusal(await isPaid(userId, id), 'delete');
    if (why) throw new HttpError(why.status, why.error);
    await prisma.orderCommission.delete({ where: { id: before.id } });
    await prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'delete', entity: 'OrderCommission', entityId: String(id), before: JSON.stringify(before) } });
    await settle(userId); // its entry is reversed
    return { ok: true as const };
  });
}

export type CommissionListRow = {
  id: number; orderId: number; amountCents: number; payee: string; date: string;
  paid: boolean; paidDate: string | null; paidTxnId: number | null;
  order: { platform: string; orderNumber: string | null; orderDate: string } | null;
};

/** Every commission of the user (or of one of their orders), newest first, with the bank row that paid it. */
export async function listCommissions(userId: number, opts: { orderId?: number; year?: number } = {}) {
  const rows = await prisma.orderCommission.findMany({ where: { userId }, orderBy: [{ date: 'desc' }, { id: 'desc' }], include: { order: { select: { platform: true, orderNumber: true, orderDate: true } } } });
  const links = rows.length ? await prisma.bankMatch.findMany({ where: { userId, kind: COMMISSION_KIND, refId: { in: rows.map(r => r.id) } }, include: { txn: { select: { id: true, postedDate: true } } } }) : [];
  const paidBy = new Map(links.map(l => [l.refId, l.txn]));
  const list: CommissionListRow[] = rows.map(r => ({
    id: r.id, orderId: r.orderId, amountCents: r.amountCents, payee: r.payee, date: r.date,
    paid: paidBy.has(r.id), paidDate: paidBy.get(r.id)?.postedDate ?? null, paidTxnId: paidBy.get(r.id)?.id ?? null,
    order: r.order ? { platform: r.order.platform, orderNumber: r.order.orderNumber, orderDate: r.order.orderDate.toISOString().slice(0, 10) } : null,
  }));
  const year = opts.year ?? Number(laDay(new Date()).slice(0, 4));
  const shown = opts.orderId != null ? list.filter(c => c.orderId === opts.orderId) : list;
  // Year totals always cover every commission of the user, not just the one order asked about.
  return { owed: shown.filter(c => !c.paid), paid: shown.filter(c => c.paid), year, payees: payeeYearTotals(list, year), goLive: await getGoLive(userId) };
}

/** Unpaid commissions of exactly `amountCents`: what a bank debit of that amount could pay. */
export async function payableFor(userId: number, amountCents: number) {
  const { owed } = await listCommissions(userId);
  return owed.filter(c => c.amountCents === amountCents);
}

/**
 * Delete order rows safely. Under the books lock: refuse (409) if any of the orders has a PAID commission (the cascade would wipe it
 * and its bank link would dangle), otherwise run `work` (which deletes) and reverse the unpaid commissions' postings at once, not on
 * the 5-second timer. `pick` returns the order ids about to go; `all` words the message for delete-all.
 */
export async function deleteOrdersGuarded<T>(userId: number | null, pick: () => Promise<number[]>, work: (ids: number[]) => Promise<T>, all = false): Promise<T> {
  if (userId == null) return work(await pick());
  return exclusive(userId, async () => {
    const ids = await pick();
    const mine = ids.length ? await prisma.orderCommission.findMany({ where: { userId, orderId: { in: ids } }, select: { id: true } }) : [];
    const paid = mine.length ? await prisma.bankMatch.count({ where: { userId, kind: COMMISSION_KIND, refId: { in: mine.map(m => m.id) } } }) : 0;
    if (paid > 0) {
      throw new HttpError(409, all
        ? `${paid} paid commission${paid === 1 ? '' : 's'} sit on these orders, so nothing was deleted; undo each commission's bank link first (Books > Bank), then delete`
        : 'this order has a paid commission; undo its bank link first (Books > Bank), then delete the order');
    }
    const out = await work(ids);
    if (mine.length) await settle(userId); // the cascade removed the unpaid commissions: reverse their entries now
    return out;
  });
}
