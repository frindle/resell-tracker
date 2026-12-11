// Commissions owed on orders: create, edit, delete (unpaid only), list. Everything is scoped by userId and runs inside the
// per-user books lock, the same lock the bank link action takes, so a link and an edit cannot interleave.
// Not gated on the books being on: the commission counts against the order's profit either way. The ledger entry is posted
// (and the bank row re-posted) only when accounting is enabled.
import { prisma } from '../db';
import { exclusive } from './exclusive.ts';
import { booksEnabled, reconcileInner } from './service.ts';
import { laDay, DAY_RE } from './dates.ts';
import { HttpError } from './bank/service.ts';
import { checkCommission, checkCommissionPatch, unpaidOnlyRefusal, payeeYearTotals, COMMISSION_KIND } from './commission.ts';

async function settle(userId: number) {
  if (await booksEnabled(userId)) await reconcileInner(userId, new Date());
}

async function isPaid(userId: number, id: number): Promise<boolean> {
  return (await prisma.bankMatch.count({ where: { userId, kind: COMMISSION_KIND, refId: id } })) > 0;
}

async function owned(userId: number, id: number) {
  const c = await prisma.orderCommission.findFirst({ where: { id, userId } });
  if (!c) throw new HttpError(404, 'commission not found');
  return c;
}

export async function createCommission(userId: number, body: { orderId?: unknown; amountCents?: unknown; payee?: unknown; date?: unknown }) {
  const chk = checkCommission(body);
  if (!chk.ok) throw new HttpError(400, chk.error);
  if (typeof body.orderId !== 'number' || !Number.isInteger(body.orderId) || body.orderId <= 0) throw new HttpError(400, 'orderId must be an order id');
  if (body.date !== undefined && (typeof body.date !== 'string' || !DAY_RE.test(body.date))) throw new HttpError(400, 'date must be YYYY-MM-DD');
  const orderId = body.orderId;
  const date = (body.date as string | undefined) ?? laDay(new Date());
  return exclusive(userId, async () => {
    const order = await prisma.order.findFirst({ where: { id: orderId, userId }, select: { id: true } });
    if (!order) throw new HttpError(404, 'order not found');
    const row = await prisma.orderCommission.create({ data: { userId, orderId, amountCents: chk.amountCents, payee: chk.payee, date } });
    await prisma.auditLog.create({ data: { userId, actor: `user:${userId}`, action: 'create', entity: 'OrderCommission', entityId: String(row.id), after: JSON.stringify(row) } });
    await settle(userId);
    return row;
  });
}

export async function updateCommission(userId: number, id: number, body: { amountCents?: unknown; payee?: unknown }) {
  const chk = checkCommissionPatch(body);
  if (!chk.ok) throw new HttpError(400, chk.error);
  return exclusive(userId, async () => {
    const before = await owned(userId, id);
    const why = unpaidOnlyRefusal(await isPaid(userId, id), 'edit');
    if (why) throw new HttpError(why.status, why.error);
    const row = await prisma.orderCommission.update({ where: { id: before.id }, data: { ...(chk.amountCents !== undefined ? { amountCents: chk.amountCents } : {}), ...(chk.payee !== undefined ? { payee: chk.payee } : {}) } });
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
  return { owed: shown.filter(c => !c.paid), paid: shown.filter(c => c.paid), year, payees: payeeYearTotals(list, year) };
}

/** Unpaid commissions of exactly `amountCents`: what a bank debit of that amount could pay. */
export async function payableFor(userId: number, amountCents: number) {
  const { owed } = await listCommissions(userId);
  return owed.filter(c => c.amountCents === amountCents);
}
